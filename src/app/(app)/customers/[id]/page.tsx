import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { desc, eq, sql } from "drizzle-orm";

import { db } from "@/db";
import {
  bookingItems,
  bookings,
  customerBalanceTransactions,
  customerSubscriptions,
  customerMeetingRoomPackages,
  customers,
  desks,
  meetingRoomReservations,
  users,
} from "@/db/schema";
import {
  formatHoursLabel,
  pickLocalizedName,
} from "@/lib/hours-label";
import { canManage, getCurrentUser, isOwner } from "@/lib/auth";
import { getSetting } from "@/lib/settings";
import { PageBar, Panel, StatStrip } from "../../_components/ui";
import CustomerEditButton from "../CustomerEditButton";
import CustomerBalanceButton from "../CustomerBalanceButton";
import CustomerPackagesButton from "../CustomerPackagesButton";
import RenewSubscriptionButton from "../RenewSubscriptionButton";
import { getLang } from "@/lib/i18n";
import { makeFmt } from "@/lib/i18n-shared";
import { activeTimeZone, loadTimezone } from "@/lib/timezone";

export const dynamic = "force-dynamic";

const TX_LABEL: Record<string, string> = {
  deposit: "شحن رصيد",
  topup: "شحن رصيد",
  payment: "دفع من الرصيد",
  spend: "خصم",
  charge: "خصم",
  refund: "استرجاع",
  adjustment: "تعديل يدوي",
  adjust: "تعديل يدوي",
  on_account: "على الحساب (مديونية)",
};

const RES_LABEL: Record<string, string> = {
  confirmed: "مؤكد",
  active: "شغال",
  completed: "خلص",
  cancelled: "ملغي",
  no_show: "ما حضرش",
  pending: "في الانتظار",
};

const STATUS_LABEL: Record<string, string> = {
  active: "شغالة",
  expired: "منتهية",
  exhausted: "خلصت",
  cancelled: "ملغية",
};

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Ledger notes are written in English by the money routes; show them in Arabic. */
function prettyNote(note: string | null, en: boolean): string {
  if (!note) return "";
  let out = note;
  out = out.replace(/Meeting room session #(\d+)/g, en ? "Meeting room session #$1" : "جلسة غرفة اجتماعات #$1");
  out = out.replace(/Session #(\d+) \(part paid from balance\)/g, en ? "Session #$1 (part from balance)" : "جلسة #$1 (جزء من الرصيد)");
  out = out.replace(/Session #(\d+) \(paid from balance\)/g, en ? "Session #$1 (paid from balance)" : "جلسة #$1 (مدفوعة من الرصيد)");
  out = out.replace(/Session #(\d+) \(pay later\)/g, en ? "Session #$1 (pay later)" : "جلسة #$1 (على الحساب)");
  out = out.replace(/Session #(\d+)/g, en ? "Session #$1" : "جلسة #$1");
  out = out.replace(/Membership: (.+)$/g, en ? "Membership: $1" : "اشتراك شهري: $1");
  out = out.replace(/Voided package/g, en ? "Voided package" : "باقة ملغية");
  return out;
}

export default async function CustomerProfilePage({ params }: { params: Promise<{ id: string }> }) {
  const f = makeFmt(await getLang());
  const tx = f.t;
  const user = await getCurrentUser();
  await loadTimezone();
  if (!user) redirect("/login");

  const { id } = await params;
  const customerId = Number(id);
  if (!Number.isSafeInteger(customerId) || customerId <= 0) notFound();

  const [customer] = await db.select().from(customers).where(eq(customers.id, customerId)).limit(1);
  if (!customer) notFound();

  const tz = activeTimeZone();

  const [ledgerRows, visits, fnbItems, bookingItemRows, reservations, subs, meetingPkgs] = await Promise.all([
    // Full balance ledger: every movement ever recorded for this customer.
    db
      .select({
        id: customerBalanceTransactions.id,
        type: customerBalanceTransactions.type,
        amount: customerBalanceTransactions.amount,
        balanceAfter: customerBalanceTransactions.balanceAfter,
        paymentMethod: customerBalanceTransactions.paymentMethod,
        bookingId: customerBalanceTransactions.bookingId,
        note: customerBalanceTransactions.note,
        createdAt: customerBalanceTransactions.createdAt,
        staffName: users.fullName,
      })
      .from(customerBalanceTransactions)
      .leftJoin(users, eq(users.id, customerBalanceTransactions.userId))
      .where(eq(customerBalanceTransactions.customerId, customerId))
      .orderBy(desc(customerBalanceTransactions.createdAt), desc(customerBalanceTransactions.id)),

    // Every session this customer ever had.
    db
      .select({
        id: bookings.id,
        status: bookings.status,
        checkedInAt: bookings.checkedInAt,
        checkedOutAt: bookings.checkedOutAt,
        seatCharge: bookings.seatCharge,
        ordersTotal: bookings.ordersTotal,
        discount: bookings.discount,
        total: bookings.total,
        paidAmount: bookings.paidAmount,
        paymentMethod: bookings.paymentMethod,
        billingMode: bookings.billingMode,
        billingNote: bookings.billingNote,
        deskName: desks.name,
      })
      .from(bookings)
      .leftJoin(desks, eq(desks.id, bookings.deskId))
      .where(eq(bookings.customerId, customerId))
      .orderBy(desc(bookings.checkedInAt)),

    // Everything the customer ordered from the café, grouped by item.
    db
      .select({
        name: bookingItems.nameSnapshot,
        qty: sql<number>`coalesce(sum(${bookingItems.quantity}), 0)::int`,
        amount: sql<string>`coalesce(sum(${bookingItems.quantity} * ${bookingItems.unitPrice}), 0)`,
      })
      .from(bookingItems)
      .innerJoin(bookings, eq(bookings.id, bookingItems.bookingId))
      .where(eq(bookings.customerId, customerId))
      .groupBy(bookingItems.nameSnapshot)
      .orderBy(desc(sql`coalesce(sum(${bookingItems.quantity} * ${bookingItems.unitPrice}), 0)`)),

    // Every line of every session, so the debt can be itemised per product.
    db
      .select({
        bookingId: bookingItems.bookingId,
        id: bookingItems.id,
        name: bookingItems.nameSnapshot,
        qty: bookingItems.quantity,
        unitPrice: bookingItems.unitPrice,
      })
      .from(bookingItems)
      .innerJoin(bookings, eq(bookings.id, bookingItems.bookingId))
      .where(eq(bookings.customerId, customerId))
      .orderBy(bookingItems.bookingId, bookingItems.id),

    db
      .select({
        id: meetingRoomReservations.id,
        bookingId: meetingRoomReservations.bookingId,
        durationHours: meetingRoomReservations.durationHours,
        packagePurchaseId: meetingRoomReservations.packagePurchaseId,
        packageHoursUsed: meetingRoomReservations.packageHoursUsed,
        startAt: meetingRoomReservations.startAt,
        endAt: meetingRoomReservations.endAt,
        total: meetingRoomReservations.totalAmount,
        status: meetingRoomReservations.status,
        attendeeCount: meetingRoomReservations.attendeeCount,
        roomName: desks.name,
      })
      .from(meetingRoomReservations)
      .innerJoin(desks, eq(desks.id, meetingRoomReservations.deskId))
      .where(eq(meetingRoomReservations.customerId, customerId))
      .orderBy(desc(meetingRoomReservations.startAt)),

    db
      .select()
      .from(customerSubscriptions)
      .where(eq(customerSubscriptions.customerId, customerId))
      .orderBy(desc(customerSubscriptions.purchasedAt)),

    db
      // On older installations the monthly room-subscription columns may be absent.
      // Read optional JSON keys without suppressing unrelated database errors.
      .select({
        id: customerMeetingRoomPackages.id,
        packageNameSnapshot: customerMeetingRoomPackages.packageNameSnapshot,
        priceSnapshot: customerMeetingRoomPackages.priceSnapshot,
        totalHoursSnapshot: customerMeetingRoomPackages.totalHoursSnapshot,
        status: customerMeetingRoomPackages.status,
        isSubscription: sql<boolean>`coalesce((to_jsonb(${customerMeetingRoomPackages}) ->> 'is_subscription')::boolean, false)`,
        hoursPerDay: sql<string | null>`to_jsonb(${customerMeetingRoomPackages}) ->> 'hours_per_day'`,
        subscriptionStartsOn: sql<string | null>`to_jsonb(${customerMeetingRoomPackages}) ->> 'subscription_starts_on'`,
        subscriptionEndsOn: sql<string | null>`to_jsonb(${customerMeetingRoomPackages}) ->> 'subscription_ends_on'`,
      })
      .from(customerMeetingRoomPackages)
      .where(eq(customerMeetingRoomPackages.customerId, customerId))
      .orderBy(desc(customerMeetingRoomPackages.purchasedAt)),
  ]);

  const currency = await getSetting("currency");
  const manage = canManage(user.role);

  const balance = Number(customer.balance);
  const credit = balance > 0 ? balance : 0;
  const debt = balance < 0 ? -balance : 0;

  const ledger = ledgerRows.map((row) => ({
    ...row,
    amount: Number(row.amount),
    balanceAfter: Number(row.balanceAfter),
  }));

  // Ledger total vs the stored balance: anything recorded before the ledger
  // existed shows up as an opening balance so the statement always adds up.
  const ledgerSum = round2(ledger.reduce((sum, row) => sum + row.amount, 0));
  const openingBalance = round2(balance - ledgerSum);

  const totalToppedUp = round2(
    ledger.filter((row) => row.amount > 0 && (row.type === "deposit" || row.type === "refund" || row.type === "topup")).reduce((sum, row) => sum + row.amount, 0),
  );
  const totalPaidFromBalance = round2(
    ledger.filter((row) => row.amount < 0 && (row.type === "payment" || row.type === "spend" || row.type === "charge")).reduce((sum, row) => sum + -row.amount, 0),
  );

  // How much of each session was covered by the customer's balance.
  const creditByBooking = new Map<number, number>();
  for (const row of ledger) {
    if (!row.bookingId || row.amount >= 0) continue;
    if (row.type === "on_account") continue;
    if (row.type !== "payment" && row.type !== "spend" && row.type !== "charge") continue;
    creditByBooking.set(row.bookingId, round2((creditByBooking.get(row.bookingId) ?? 0) + -row.amount));
  }

  const bookingById = new Map(visits.map((v) => [v.id, v]));

  // A meeting room session is a customer booking too, so its debt line should
  // read as the room and the hours booked, not as a plain session.
  // Hours already drawn from each meeting-room package or subscription.
  const packageHoursUsedById = new Map<number, number>();
  for (const reservation of reservations) {
    if (!reservation.packagePurchaseId) continue;
    if (reservation.status === "cancelled") continue;
    const used = Number(reservation.packageHoursUsed ?? 0);
    packageHoursUsedById.set(
      reservation.packagePurchaseId,
      round2((packageHoursUsedById.get(reservation.packagePurchaseId) ?? 0) + used),
    );
  }

  const roomByBooking = new Map<
    number,
    { roomName: string; hours: number }
  >();
  for (const reservation of reservations) {
    if (!reservation.bookingId) continue;
    roomByBooking.set(reservation.bookingId, {
      roomName: reservation.roomName,
      hours: Number(reservation.durationHours ?? 0),
    });
  }

  // ---------------------------------------------------------------------
  // DEBT, ITEMISED
  //
  // Any ledger movement that left the account below zero is money the
  // customer still owes. It is split back onto the actual lines of the
  // session that created it: the seat charge plus every drink/food line, so
  // the page shows "Pepsi x1, Latte x2, session 1 hour" instead of one
  // category total. When part of a session was settled, the settled amount
  // is spread over its lines in proportion and the last line absorbs the
  // rounding, so the unpaid column always adds up to the debt exactly.
  // ---------------------------------------------------------------------
  type DebtLine = {
    key: string;
    date: Date | null;
    bookingId: number | null;
    label: string;
    qty: number | null;
    amount: number;
    unpaid: number;
  };

  const itemsByBooking = new Map<number, Array<{ id: number; name: string; qty: number; unitPrice: number }>>();
  for (const item of bookingItemRows) {
    const list = itemsByBooking.get(item.bookingId) ?? [];
    list.push({
      id: item.id,
      name: item.name,
      qty: Number(item.qty ?? 0),
      unitPrice: Number(item.unitPrice ?? 0),
    });
    itemsByBooking.set(item.bookingId, list);
  }

  const debtByBooking = new Map<number, number>();
  const debtRowsWithoutBooking: typeof ledger = [];
  for (const row of ledger) {
    if (row.amount >= 0) continue;
    const owed = round2(Math.min(-row.amount, Math.max(0, -row.balanceAfter)));
    if (owed <= 0) continue;
    if (row.bookingId) {
      debtByBooking.set(row.bookingId, round2((debtByBooking.get(row.bookingId) ?? 0) + owed));
    } else {
      debtRowsWithoutBooking.push(row);
    }
  }

  const debtLines: DebtLine[] = [];

  for (const [bookingId, owed] of debtByBooking) {
    const booking = bookingById.get(bookingId);
    const items = itemsByBooking.get(bookingId) ?? [];
    const seat = Math.max(0, round2(Number(booking?.seatCharge ?? 0) - Number(booking?.discount ?? 0)));

    const lines: Array<{ key: string; label: string; qty: number | null; amount: number }> = [];
    if (seat > 0) {
      lines.push({
        key: `b${bookingId}-seat`,
        label: roomByBooking.has(bookingId)
          ? [
              f.en ? "Meeting room" : "قاعة الاجتماعات",
              pickLocalizedName(
                roomByBooking.get(bookingId)?.roomName,
                f.en,
              ),
              formatHoursLabel(
                roomByBooking.get(bookingId)?.hours ?? 0,
                f.en,
              ),
            ]
              .filter(Boolean)
              .join(" · ")
          : `${tx("جلسة")}${
              booking?.deskName
                ? ` · ${pickLocalizedName(booking.deskName, f.en)}`
                : ""
            }`,
        qty: null,
        amount: seat,
      });
    }
    for (const item of items) {
      const amount = round2(item.qty * item.unitPrice);
      if (amount <= 0) continue;
      lines.push({
        key: `b${bookingId}-i${item.id}`,
        label: item.name,
        qty: item.qty,
        amount,
      });
    }

    const lineTotal = round2(lines.reduce((sum, line) => sum + line.amount, 0));
    const unpaid = Math.min(owed, lineTotal > 0 ? lineTotal : owed);

    if (lineTotal <= 0 || unpaid >= lineTotal) {
      // Nothing was settled against this session: every line is unpaid.
      if (lines.length === 0) {
        debtLines.push({
          key: `b${bookingId}`,
          date: booking?.checkedInAt ?? null,
          bookingId,
          label: `${tx("جلسة")} #${bookingId}`,
          qty: null,
          amount: unpaid,
          unpaid,
        });
      } else {
        for (const line of lines) {
          debtLines.push({
            key: line.key,
            date: booking?.checkedInAt ?? null,
            bookingId,
            label: line.label,
            qty: line.qty,
            amount: line.amount,
            unpaid: line.amount,
          });
        }
      }
      continue;
    }

    // Part of the session was settled: spread it over the lines in
    // proportion and give the last line the rounding remainder.
    let allocated = 0;
    lines.forEach((line, index) => {
      const isLast = index === lines.length - 1;
      const share = isLast
        ? round2(unpaid - allocated)
        : round2((line.amount * unpaid) / lineTotal);
      allocated = round2(allocated + share);
      debtLines.push({
        key: line.key,
        date: booking?.checkedInAt ?? null,
        bookingId,
        label: line.label,
        qty: line.qty,
        amount: line.amount,
        unpaid: Math.max(0, Math.min(line.amount, share)),
      });
    });
  }

  for (const row of debtRowsWithoutBooking) {
    const owed = round2(Math.min(-row.amount, Math.max(0, -row.balanceAfter)));
    if (owed <= 0) continue;
    debtLines.push({
      key: `t${row.id}`,
      date: row.createdAt,
      bookingId: null,
      label: prettyNote(row.note, f.en) || tx("باقات واشتراكات"),
      qty: null,
      amount: owed,
      unpaid: owed,
    });
  }

  debtLines.sort((a, b) => {
    const at = a.date ? new Date(a.date).getTime() : 0;
    const bt = b.date ? new Date(b.date).getTime() : 0;
    return bt - at;
  });

  // Keep the itemised lines honest against the stored balance.
  const debtLinesTotal = round2(debtLines.reduce((sum, line) => sum + line.unpaid, 0));
  const debtBreakdownGap = round2(debt - debtLinesTotal);
  if (Math.abs(debtBreakdownGap) >= 0.01 && debtLines.length > 0) {
    debtLines[debtLines.length - 1].unpaid = round2(debtLines[debtLines.length - 1].unpaid + debtBreakdownGap);
  }

  const debtFromSessions = round2(
    debtLines.filter((line) => line.qty === null).reduce((sum, line) => sum + line.unpaid, 0),
  );
  const debtFromFnb = round2(
    debtLines.filter((line) => line.qty !== null).reduce((sum, line) => sum + line.unpaid, 0),
  );
  const debtFromOther = 0;

  const closedVisits = visits.filter((v) => v.status === "closed");
  const visitCount = visits.length;
  const sessionsTotal = round2(closedVisits.reduce((sum, v) => sum + Number(v.seatCharge ?? 0), 0));
  const fnbOrdersTotal = round2(closedVisits.reduce((sum, v) => sum + Number(v.ordersTotal ?? 0), 0));
  const spentTotal = round2(closedVisits.reduce((sum, v) => sum + Number(v.total ?? 0), 0));
  const paidInCashOrCard = round2(
    closedVisits.reduce(
      (sum, v) => sum + Math.max(0, Number(v.total ?? 0) - (creditByBooking.get(v.id) ?? 0) - (debtByBooking.get(v.id) ?? 0)),
      0,
    ),
  );
  const fnbItemCount = fnbItems.reduce((sum, item) => sum + Number(item.qty ?? 0), 0);
  const fnbItemsTotal = round2(fnbItems.reduce((sum, item) => sum + Number(item.amount ?? 0), 0));
  const meetingRoomTotal = round2(
    reservations.filter((r) => r.status !== "cancelled").reduce((sum, r) => sum + Number(r.total ?? 0), 0),
  );
  const packagesTotal = round2(
    subs.filter((s) => s.status !== "cancelled").reduce((sum, s) => sum + Number(s.priceSnapshot ?? 0), 0) +
      meetingPkgs.filter((p) => p.status !== "cancelled").reduce((sum, p) => sum + Number(p.priceSnapshot ?? 0), 0),
  );

  return (
    <div>
      <PageBar
        crumb={<Link href="/customers" style={{ color: "inherit", textDecoration: "none" }}>{f.en ? "←" : "→"} {tx("رجوع لقائمة العملاء")}</Link>}
        title={customer.name}
        description={`${tx("عميل من")} ${f.date(customer.createdAt, tz)}${visits[0]?.checkedInAt ? ` · ${tx("آخر زيارة")} ${f.date(visits[0].checkedInAt, tz)}` : ""}`}
      />

      <div className="v2-split rev">
        <aside className="v2-sticky" style={{ display: "flex", flexDirection: "column", gap: 20 }}>
          <Panel>
            <div className="v2-profile">
              <div className="v2-profile-avatar">{customer.name.charAt(0)}</div>
              <b>{customer.name}</b>
              <span dir="ltr">{customer.phone}</span>
              {customer.email ? <span dir="ltr">{customer.email}</span> : null}
            </div>
            {customer.notes ? <div className="v2-note">📝 {customer.notes}</div> : null}
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 16 }}>
              {isOwner(user) && (
                <Link href={`/customers/${customer.id}/history`} className="btn btn-ghost">
                  {f.en ? "Customer history" : "سجل العميل"}
                </Link>
              )}
              <CustomerEditButton currency={currency} customer={{ id: customer.id, name: customer.name, phone: customer.phone, email: customer.email, notes: customer.notes }} />
            </div>
          </Panel>

          <div className="v2-wallet" style={debt > 0 ? { background: "linear-gradient(135deg,#991b1b,#dc2626)" } : undefined}>
            <span className="v2-wallet-label">
              {debt > 0 ? (f.en ? "Outstanding debt (owes us)" : "مديونية على العميل") : credit > 0 ? (f.en ? "Credit with the space" : "رصيد ليه عند المكان") : (f.en ? "Account settled" : "الحساب مسدد")}
            </span>
            <span className="v2-wallet-value" style={debt > 0 ? { color: "#fecaca" } : undefined}>{f.money(debt > 0 ? debt : credit)}</span>
            {debt > 0 && (debtFromSessions + debtFromFnb + debtFromOther) > 0 ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 4, marginTop: 10, fontSize: 12, color: "#fee2e2" }}>
                <span>{tx("جلسات")}: {f.money(debtFromSessions)}</span>
                <span>{tx("مشروبات وأكل")}: {f.money(debtFromFnb)}</span>
                {debtFromOther > 0 ? <span>{tx("باقات واشتراكات")}: {f.money(debtFromOther)}</span> : null}
              </div>
            ) : null}
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 14 }}>
              <CustomerBalanceButton customerId={customer.id} customerName={customer.name} balance={balance} currency={currency} canAdjust={manage} />
              <CustomerPackagesButton customerId={customer.id} customerName={customer.name} customerPhone={customer.phone} currency={currency} balance={balance} canVoid={manage} />
            </div>
          </div>

          <Panel title={tx("ملخص الفلوس")}>
            <div className="v2-list">
              <div className="v2-list-row">
                <div><b>{tx("إجمالي الشحن")}</b><small>{tx("الفلوس اللي دفعها مقدماً")}</small></div>
                <b>{f.money(totalToppedUp)}</b>
              </div>
              <div className="v2-list-row">
                <div><b>{tx("مدفوع من الرصيد")}</b><small>{tx("اتخصم من الشحن")}</small></div>
                <b>{f.money(totalPaidFromBalance)}</b>
              </div>
              <div className="v2-list-row">
                <div><b>{tx("مدفوع كاش/فيزا")}</b><small>{tx("بره الرصيد")}</small></div>
                <b>{f.money(paidInCashOrCard)}</b>
              </div>
              <div className="v2-list-row">
                <div><b>{tx("إجمالي اللي اتحسب عليه")}</b><small>{tx("جلسات + كافيه")}</small></div>
                <b>{f.money(spentTotal)}</b>
              </div>
            </div>
          </Panel>
        </aside>

        <div style={{ display: "flex", flexDirection: "column", gap: 20, minWidth: 0 }}>
          <StatStrip
            items={[
              { label: tx("الزيارات"), value: `${visitCount} ${tx("زيارة")}`, hint: `${f.money(sessionsTotal)} ${tx("جلسات")}`, tone: "brand" },
              { label: tx("مشروبات وأكل"), value: f.money(fnbOrdersTotal), hint: `${fnbItemCount} ${tx("صنف")}`, tone: "amber" },
              { label: tx("غرف الاجتماعات"), value: f.money(meetingRoomTotal), hint: `${reservations.length} ${tx("حجز")}`, tone: "slate" },
              { label: tx("الباقات"), value: f.money(packagesTotal), hint: `${subs.length + meetingPkgs.length} ${tx("باقة")}`, tone: "green" },
            ]}
          />

          {debtLines.length > 0 && (
            <Panel title={tx("المديونية بالتفصيل")} meta={tx("كل صنف عليه فلوس وكل جلسة، والمتحصل والمتبقي")} flush>
              <div className="x-table-wrap">
                <table className="v2-tbl">
                  <thead>
                    <tr>
                      <th>{tx("التاريخ")}</th>
                      <th>{tx("الصنف")}</th>
                      <th className="num">{tx("الكمية")}</th>
                      <th className="num">{tx("المبلغ")}</th>
                      <th className="num">{tx("غير مدفوع")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {debtLines.map((line) => {
                      const settled = round2(line.amount - line.unpaid);
                      const status = line.unpaid <= 0 ? "paid" : settled > 0 ? "partial" : "unpaid";
                      return (
                        <tr key={line.key}>
                          <td className="muted" style={{ whiteSpace: "nowrap" }}>{line.date ? f.date(line.date, tz) : "—"}</td>
                          <td>
                            {line.bookingId ? (
                              <Link href={`/bookings/${line.bookingId}`} style={{ color: "inherit" }}>
                                {line.label}
                              </Link>
                            ) : (
                              line.label
                            )}
                            <div style={{ marginTop: 4 }}>
                              <span className={`v2-tag ${status === "paid" ? "green" : status === "partial" ? "amber" : "red"}`}>
                                {status === "paid" ? tx("مدفوع") : status === "partial" ? tx("مدفوع جزء منه") : tx("غير مدفوع")}
                              </span>
                            </div>
                          </td>
                          <td className="num">{line.qty !== null ? f.number(line.qty) : "—"}</td>
                          <td className="num">{f.money(line.amount)}</td>
                          <td className="num" dir="ltr" style={{ color: line.unpaid > 0 ? "#b91c1c" : "#047857", fontWeight: 700 }}>
                            {line.unpaid > 0 ? f.money(line.unpaid) : "—"}
                          </td>
                        </tr>
                      );
                    })}
                    <tr>
                      <td><b>{tx("الإجمالي")}</b></td>
                      <td />
                      <td />
                      <td className="num"><b>{f.money(round2(debtLines.reduce((sum, line) => sum + line.amount, 0)))}</b></td>
                      <td className="num" dir="ltr"><b>{f.money(debt)}</b></td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </Panel>
          )}

          <Panel title={tx("كشف حساب العميل")} meta={tx("كل حركة على حساب العميل بالتفصيل")} flush>
            {ledger.length === 0 && Math.abs(openingBalance) < 0.01 ? <div className="v2-empty">{tx("مفيش حركات على الحساب.")}</div> : (
              <div className="x-table-wrap">
                <table className="v2-tbl">
                  <thead>
                    <tr>
                      <th>{tx("التاريخ")}</th>
                      <th>{tx("العملية")}</th>
                      <th>{tx("التفاصيل")}</th>
                      <th>{tx("الطريقة")}</th>
                      <th className="num">{tx("المبلغ")}</th>
                      <th className="num">{tx("الرصيد بعدها")}</th>
                      <th>{tx("الموظف")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ledger.map((row) => {
                      const isIn = row.amount >= 0;
                      const booking = row.bookingId ? bookingById.get(row.bookingId) : undefined;
                      return (
                        <tr key={row.id}>
                          <td className="muted">{f.dateTime(row.createdAt, tz)}</td>
                          <td>
                            <span className={`v2-tag ${row.type === "on_account" ? "amber" : isIn ? "green" : "slate"}`}>{tx(TX_LABEL[row.type] ?? row.type)}</span>
                          </td>
                          <td className="muted">
                            {row.bookingId ? (
                              <Link href={`/bookings/${row.bookingId}`} style={{ color: "inherit" }}>
                                {tx("جلسة")} #{row.bookingId}
                                {booking?.deskName
                                  ? ` · ${pickLocalizedName(booking.deskName, f.en)}`
                                  : ""}
                              </Link>
                            ) : null}
                            {row.note ? <div style={{ fontSize: 11, opacity: 0.8 }}>{prettyNote(row.note, f.en)}</div> : null}
                          </td>
                          <td className="muted">{row.paymentMethod ? f.pay(row.paymentMethod) : "—"}</td>
                          <td className="num" dir="ltr" style={{ color: isIn ? "#047857" : "#b91c1c" }}>
                            {isIn ? "+" : "−"}{f.number(Math.abs(row.amount))}
                          </td>
                          <td className="num" dir="ltr">{f.number(row.balanceAfter)}</td>
                          <td className="muted">{row.staffName ?? "—"}</td>
                        </tr>
                      );
                    })}
                    {Math.abs(openingBalance) >= 0.01 ? (
                      <tr>
                        <td className="muted">—</td>
                        <td><span className="v2-tag slate">{tx("رصيد افتتاحي")}</span></td>
                        <td className="muted">{tx("قبل ما الحركات تتسجل في الكشف")}</td>
                        <td className="muted">—</td>
                        <td className="num" dir="ltr">{openingBalance >= 0 ? "+" : "−"}{f.number(Math.abs(openingBalance))}</td>
                        <td className="num" dir="ltr">{f.number(openingBalance)}</td>
                        <td className="muted">—</td>
                      </tr>
                    ) : null}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>

          <div className="v2-two">
            <Panel title={tx("المشروبات والأكل اللي طلبه")} flush>
              {fnbItems.length === 0 ? <div className="v2-empty">{tx("لسه مطلبش حاجة من الكافيه.")}</div> : (
                <table className="v2-tbl">
                  <thead><tr><th>{tx("الصنف")}</th><th className="num">{tx("الكمية")}</th><th className="num">{tx("الإجمالي")}</th></tr></thead>
                  <tbody>
                    {fnbItems.map((item) => (
                      <tr key={item.name}>
                        <td>{item.name}</td>
                        <td className="num">{f.number(Number(item.qty ?? 0))}</td>
                        <td className="num">{f.money(Number(item.amount ?? 0))}</td>
                      </tr>
                    ))}
                    <tr>
                      <td><b>{tx("الإجمالي")}</b></td>
                      <td className="num"><b>{f.number(fnbItemCount)}</b></td>
                      <td className="num"><b>{f.money(fnbItemsTotal)}</b></td>
                    </tr>
                  </tbody>
                </table>
              )}
            </Panel>

            <Panel title={tx("الباقات")} flush>
              {subs.length === 0 && meetingPkgs.length === 0 ? <div className="v2-empty">{tx("مفيش باقات.")}</div> : (
                <div className="v2-list">
                  {subs.map((p) => (
                    <div key={`s${p.id}`} className="v2-list-row">
                      <div><b>{p.packageNameSnapshot}</b><small>{Number(p.totalHoursSnapshot)} {tx("ساعة")} · {tx("ينتهي")} {f.date(p.expiresAt, tz)}</small></div>
                      <span className={`v2-tag ${p.status === "active" ? "green" : "slate"}`}>{tx(STATUS_LABEL[p.status] ?? p.status)}</span>
                    </div>
                  ))}
                  {meetingPkgs.map((p) => {
                    const usedHours = packageHoursUsedById.get(p.id) ?? 0;
                    const totalHours = Number(p.totalHoursSnapshot);
                    const leftHours = Math.max(0, round2(totalHours - usedHours));

                    return (
                      <div key={`m${p.id}`} className="v2-list-row">
                        <div>
                          <b>{pickLocalizedName(p.packageNameSnapshot, f.en)}</b>
                          {p.isSubscription ? (
                            <small>
                              {f.en ? "Monthly subscription" : "اشتراك شهري"} ·{" "}
                              {p.subscriptionStartsOn ?? "—"} →{" "}
                              {p.subscriptionEndsOn ?? "—"} ·{" "}
                              {formatHoursLabel(Number(p.hoursPerDay ?? 0), f.en)}{" "}
                              {f.en ? "per day" : "كل يوم"} ·{" "}
                              {f.en
                                ? `${usedHours} of ${totalHours} hours used, ${leftHours} left`
                                : `${usedHours} من ${totalHours} ساعة مستخدمة، فاضل ${leftHours}`}{" "}
                              · {f.money(Number(p.priceSnapshot))}
                            </small>
                          ) : (
                            <small>
                              {tx("باقة غرف اجتماعات")} ·{" "}
                              {f.money(Number(p.priceSnapshot))}
                            </small>
                          )}
                        </div>
                        {p.isSubscription && manage ? (
                          <div className="flex items-center gap-2">
                            <span className={`v2-tag ${p.status === "active" ? "green" : "slate"}`}>
                              {tx(STATUS_LABEL[p.status] ?? p.status)}
                            </span>
                            <RenewSubscriptionButton
                              purchaseId={p.id}
                              name={pickLocalizedName(p.packageNameSnapshot, f.en)}
                            />
                          </div>
                        ) : (
                          <span className={`v2-tag ${p.status === "active" ? "green" : "slate"}`}>
                            {tx(STATUS_LABEL[p.status] ?? p.status)}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </Panel>
          </div>

          <Panel title={tx("سجل الزيارات والدفع")} flush>
            {visits.length === 0 ? <div className="v2-empty">{tx("لسه مفيش زيارات.")}</div> : (
              <div className="x-table-wrap">
                <table className="v2-tbl">
                  <thead>
                    <tr>
                      <th>{tx("التاريخ")}</th>
                      <th>{tx("المكان")}</th>
                      <th>{tx("المدة")}</th>
                      <th className="num">{tx("جلسة")}</th>
                      <th className="num">{tx("كافيه")}</th>
                      <th className="num">{tx("خصم")}</th>
                      <th className="num">{tx("من الرصيد")}</th>
                      <th>{tx("الدفع")}</th>
                      <th className="num">{tx("الإجمالي")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visits.map((v) => {
                      const fromBalance = creditByBooking.get(v.id) ?? 0;
                      return (
                        <tr key={v.id}>
                          <td className="muted">{v.checkedInAt ? f.date(v.checkedInAt, tz) : "—"}</td>
                          <td>
                            {v.deskName
                              ? pickLocalizedName(v.deskName, f.en)
                              : tx("مساحة مفتوحة")}
                          </td>
                          <td>{v.checkedInAt ? f.duration(v.checkedInAt, v.checkedOutAt) : "—"}</td>
                          <td className="num">{f.money(Number(v.seatCharge ?? 0))}</td>
                          <td className="num">{f.money(Number(v.ordersTotal ?? 0))}</td>
                          <td className="num">{Number(v.discount ?? 0) > 0 ? f.money(Number(v.discount)) : "—"}</td>
                          <td className="num">
                            {fromBalance > 0 ? f.money(fromBalance) : "—"}
                            {(debtByBooking.get(v.id) ?? 0) > 0 ? (
                              <div style={{ fontSize: 11, color: "#b45309" }}>{tx("على الحساب")}: {f.money(debtByBooking.get(v.id) ?? 0)}</div>
                            ) : null}
                          </td>
                          <td className="muted">{v.status === "active" ? tx("نشطة") : f.pay(v.paymentMethod)}</td>
                          <td className="num">{v.status === "active" ? <span className="v2-tag green">{tx("نشطة")}</span> : f.money(Number(v.total ?? 0))}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>

          <Panel title={tx("حجوزات غرف الاجتماعات")} flush>
            {reservations.length === 0 ? <div className="v2-empty">{tx("مفيش حجوزات غرف.")}</div> : (
              <div className="v2-list">
                {reservations.map((r) => (
                  <div key={r.id} className="v2-list-row">
                    <div><b>{r.roomName}</b><small>{f.dateTime(r.startAt, tz)} · {Number(r.attendeeCount ?? 0)} {tx("أفراد")}</small></div>
                    <b>{f.money(Number(r.total))}</b>
                    <span className={`v2-tag ${r.status === "confirmed" || r.status === "active" ? "green" : "slate"}`}>{tx(RES_LABEL[r.status] ?? r.status)}</span>
                  </div>
                ))}
              </div>
            )}
          </Panel>
        </div>
      </div>
    </div>
  );
}
