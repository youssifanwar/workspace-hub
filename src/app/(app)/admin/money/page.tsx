import { Fragment } from "react";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { sql } from "drizzle-orm";

import { db } from "@/db";
import { getCurrentUser, isOwner } from "@/lib/auth";
import { getExpectedDrawerCash } from "@/lib/drawer-cash";
import { getLang } from "@/lib/i18n";
import { makeFmt } from "@/lib/i18n-shared";
import { activeTimeZone, loadTimezone } from "@/lib/timezone";
import { PageBar, Panel, StatStrip } from "../../_components/ui";

export const dynamic = "force-dynamic";

/**
 * SHOP-WIDE MONEY HISTORY (owner only)
 *
 * Every money movement in the space on one day: sessions, direct café sales,
 * packages, manual income, balance top-ups and adjustments, expenses and bank
 * movements, with who took each one and in which shift. The owner uses it to
 * go back to any date and see exactly what happened.
 *
 * Same gate as the owner page: login "Youssif" (OWNER_USERNAME) only, and it
 * returns 404 for everybody else. Nothing is sent to the browser before the
 * check.
 */

type Row = {
  at: string;
  source: string;
  detail: string | null;
  method: string | null;
  amount: number;
  staff: string | null;
  shift_id: number | null;
  booking_id: number | null;
  credit_used: number;
  on_account: number;
  kind: "in" | "out" | "account";
  /** For a session row: what the booking actually was. Null on other rows. */
  booking_kind: "desk" | "room" | "day_pass" | "package" | null;
  /** Where it happened (desk or room name), for session rows. */
  place: string | null;
  /** Booked minutes for a session row, so it can be matched to the accounts. */
  duration_minutes: number | null;
  /** The rest of what the booking was paid with, session rows only. */
  checked_in_at: string | null;
  checked_out_at: string | null;
  seat_charge: number | null;
  orders_total: number | null;
  discount_amount: number | null;
  paid_amount: number | null;
  change_amount: number | null;
  package_hours: number | null;
  opened_by: string | null;
  items: Array<{ at: string; name: string; qty: number; unit: number; src: string }>;
  tickets: Array<{ at: string; no: string; status: string; src: string }>;
};

const round2 = (n: number) => Math.round(n * 100) / 100;

function num(v: unknown): number {
  const n = typeof v === "number" ? v : Number.parseFloat(String(v ?? "0"));
  return Number.isFinite(n) ? n : 0;
}

// A closed booking is not always "a customer session": it can be a desk
// session, a meeting room, a day pass or hours taken from a package. The owner
// reconciles the drawer against this table, so the row has to say which.
const SESSION_KIND_LABEL: Record<string, string> = {
  desk: "جلسة مساحة",
  room: "قاعة اجتماعات",
  day_pass: "داي باس",
  package: "جلسة من باقة",
};

const SOURCE_LABEL: Record<string, string> = {
  session: "جلسة عميل",
  fnb: "بيع كافيه",
  package: "باقة",
  manual: "إيراد يدوي",
  expense: "مصروف",
  deposit: "شحن رصيد",
  refund: "استرجاع رصيد",
  adjustment: "تعديل رصيد",
  bank_deposit: "تحويل للبنك",
  bank_withdraw: "سحب من البنك",
};

export default async function MoneyHistoryPage({
  searchParams,
}: {
  searchParams: Promise<{ day?: string }>;
}) {
  const user = await getCurrentUser();
  await loadTimezone();
  if (!user) redirect("/login");
  // Owner-only, exactly like the admin page: anyone else gets a 404.
  if (!isOwner(user)) notFound();

  const f = makeFmt(await getLang());
  const tx = f.t;
  const tz = activeTimeZone();

  const { day: dayParam } = await searchParams;
  const day = /^\d{4}-\d{2}-\d{2}$/.test(dayParam ?? "") ? (dayParam as string) : null;

  // The selected day (default: today in the workspace timezone).
  const todayRow = (
    await db.execute(sql`select (now() at time zone ${tz})::date::text as d`)
  ).rows?.[0] as { d: string } | undefined;
  const selected = day ?? todayRow?.d ?? "";

  const [movesRes, daysRes, shiftRes] = await Promise.all([
    db.execute(sql`
      select t.*,
             case
               when t.source = 'session' then
                 case
                   when exists (select 1 from meeting_room_reservations r where r.booking_id = t.booking_id)
                     or coalesce(dk.type::text, '') = 'meeting_room' then 'room'
                   when bk.subscription_id is not null or coalesce(bk.subscription_hours_used, 0) > 0 then 'package'
                   when coalesce(bk.billing_note, '') ilike '%Day Pass%' then 'day_pass'
                   else 'desk'
                 end
             end as booking_kind,
             dk.name as place,
             case
               when bk.checked_in_at is not null and bk.checked_out_at is not null
                 then round(extract(epoch from (bk.checked_out_at - bk.checked_in_at)) / 60)::int
             end as duration_minutes,
             case when t.source = 'session' then bk.checked_in_at end as checked_in_at,
             case when t.source = 'session' then bk.checked_out_at end as checked_out_at,
             case when t.source = 'session' then bk.seat_charge::numeric end as seat_charge,
             case when t.source = 'session' then bk.orders_total::numeric end as orders_total,
             case when t.source = 'session' then bk.discount::numeric end as discount_amount,
             case when t.source = 'session' then bk.paid_amount::numeric end as paid_amount,
             case when t.source = 'session' then bk.change_amount::numeric end as change_amount,
             case when t.source = 'session' then bk.subscription_hours_used end as package_hours,
             case when t.source = 'session' then ou.full_name end as opened_by,
             case when t.source = 'session' then (
               select coalesce(json_agg(json_build_object(
                        'at', i.created_at, 'name', i.name_snapshot, 'qty', i.quantity,
                        'unit', i.unit_price, 'src', i.source::text) order by i.created_at), '[]'::json)
                 from booking_items i where i.booking_id = bk.id
             ) end as items,
             case when t.source = 'session' then (
               select coalesce(json_agg(json_build_object(
                        'at', tk.created_at, 'no', tk.ticket_number,
                        'status', tk.status::text, 'src', tk.source::text) order by tk.created_at), '[]'::json)
                 from order_tickets tk where tk.booking_id = bk.id
             ) end as tickets
      from (
        select
          b.checked_out_at as at,
          'session' as source,
          c.name as detail,
          b.payment_method::text as method,
          b.total::numeric as amount,
          u.full_name as staff,
          b.shift_id,
          b.id as booking_id,
          coalesce((
            select -sum(t.amount) from customer_balance_transactions t
            where t.booking_id = b.id and t.type = 'payment'
          ), 0) as credit_used,
          coalesce((
            select -sum(t.amount) from customer_balance_transactions t
            where t.booking_id = b.id and t.type = 'on_account'
          ), 0) as on_account
        from bookings b
          join customers c on c.id = b.customer_id
          left join users u on u.id = b.user_id
        where b.status = 'closed'
          and b.checked_out_at is not null
          and (b.checked_out_at at time zone ${tz})::date = ${selected}::date

        union all

        select s.created_at, 'fnb', coalesce(s.note, ''), s.payment_method::text, s.total,
               u.full_name, s.shift_id, null, 0, 0
        from fnb_sales s left join users u on u.id = s.user_id
        where (s.created_at at time zone ${tz})::date = ${selected}::date

        union all

        select p.purchased_at, 'package', p.package_name_snapshot, p.payment_method::text,
               p.price_snapshot, u.full_name, p.shift_id, null, 0, 0
        from customer_subscriptions p left join users u on u.id = p.created_by_user_id
        where p.status <> 'cancelled'
          and (p.purchased_at at time zone ${tz})::date = ${selected}::date

        union all

        select p.purchased_at, 'package', p.package_name_snapshot, p.payment_method::text,
               p.price_snapshot, u.full_name, p.shift_id, null, 0, 0
        from customer_meeting_room_packages p left join users u on u.id = p.created_by_user_id
        where p.status <> 'cancelled'
          and (p.purchased_at at time zone ${tz})::date = ${selected}::date

        union all

        select m.created_at, 'manual',
               coalesce(m.category, '') || coalesce(' · ' || m.note, ''),
               m.payment_method::text, m.amount, u.full_name, m.shift_id, null, 0, 0
        from manual_incomes m left join users u on u.id = m.user_id
        where (m.created_at at time zone ${tz})::date = ${selected}::date

        union all

        select t.created_at, t.type::text,
               coalesce(c.name, '') || coalesce(' · ' || t.note, ''),
               t.payment_method::text, t.amount, u.full_name, t.shift_id, t.booking_id, 0, 0
        from customer_balance_transactions t
          left join customers c on c.id = t.customer_id
          left join users u on u.id = t.user_id
        where t.type not in ('payment', 'on_account')
          and (t.created_at at time zone ${tz})::date = ${selected}::date

        union all

        select e.created_at, 'expense',
               coalesce(e.category, '') || coalesce(' · ' || e.note, ''),
               e.payment_method::text, e.amount, u.full_name, e.shift_id, null, 0, 0
        from expenses e left join users u on u.id = e.user_id
        where (e.created_at at time zone ${tz})::date = ${selected}::date

        union all

        select bt.created_at, 'bank_' || bt.type::text, coalesce(bt.note, ''),
               null, bt.amount, u.full_name, bt.shift_id, null, 0, 0
        from bank_transactions bt left join users u on u.id = bt.user_id
        where (bt.created_at at time zone ${tz})::date = ${selected}::date
      ) t
      left join bookings bk on bk.id = t.booking_id
      left join desks dk on dk.id = bk.desk_id
      left join users ou on ou.id = bk.user_id
      where t.at is not null
      order by t.at desc
      limit 500
    `),

    // Last 14 days at a glance, so he can jump to any recent date.
    db.execute(sql`
      select day, sum(sessions) as sessions, sum(other_in) as other_in, sum(expenses) as expenses
      from (
        select (b.checked_out_at at time zone ${tz})::date as day,
               b.total::numeric - coalesce((
                 select -sum(t.amount) from customer_balance_transactions t
                 where t.booking_id = b.id and t.type = 'on_account'
               ), 0) as sessions,
               0::numeric as other_in, 0::numeric as expenses
        from bookings b
        where b.status = 'closed' and b.checked_out_at is not null
          and (b.checked_out_at at time zone ${tz})::date >= (now() at time zone ${tz})::date - 13
        union all
        select (s.created_at at time zone ${tz})::date, 0, s.total, 0
        from fnb_sales s
        where (s.created_at at time zone ${tz})::date >= (now() at time zone ${tz})::date - 13
        union all
        select (m.created_at at time zone ${tz})::date, 0, m.amount, 0
        from manual_incomes m
        where (m.created_at at time zone ${tz})::date >= (now() at time zone ${tz})::date - 13
        union all
        select (p.purchased_at at time zone ${tz})::date, 0, p.price_snapshot, 0
        from customer_subscriptions p
        where p.status <> 'cancelled' and (p.purchased_at at time zone ${tz})::date >= (now() at time zone ${tz})::date - 13
        union all
        select (p.purchased_at at time zone ${tz})::date, 0, p.price_snapshot, 0
        from customer_meeting_room_packages p
        where p.status <> 'cancelled' and (p.purchased_at at time zone ${tz})::date >= (now() at time zone ${tz})::date - 13
        union all
        select (e.created_at at time zone ${tz})::date, 0, 0, e.amount
        from expenses e
        where (e.created_at at time zone ${tz})::date >= (now() at time zone ${tz})::date - 13
      ) x
      group by day
      order by day desc
    `),

    db.execute(sql`
      select s.id, s.opened_at, s.closed_at, s.opening_cash, s.closing_cash, u.full_name as staff
      from shifts s left join users u on u.id = s.user_id
      where (s.opened_at at time zone ${tz})::date = ${selected}::date
         or (s.closed_at at time zone ${tz})::date = ${selected}::date
      order by s.opened_at
    `),
  ]);

  const rows: Row[] = ((movesRes.rows ?? []) as Array<Record<string, unknown>>).map((r) => {
    const source = String(r.source);
    // Bank rows read in the bank's direction: money moving into the bank is a
    // plus, money coming back out is a minus. The drawer figure above never
    // looks at these rows.
    const kind: Row["kind"] =
      source === "expense" || source === "bank_withdraw"
        ? "out"
        : source === "deposit" || source === "refund" || source === "adjustment"
          ? "account"
          : "in";
    return {
      at: new Date(String(r.at)).toISOString(),
      source,
      detail: (r.detail as string | null) ?? null,
      method: (r.method as string | null) ?? null,
      amount: num(r.amount),
      staff: (r.staff as string | null) ?? null,
      shift_id: r.shift_id == null ? null : Number(r.shift_id),
      booking_id: r.booking_id == null ? null : Number(r.booking_id),
      credit_used: num(r.credit_used),
      on_account: num(r.on_account),
      kind,
      booking_kind: (r.booking_kind as Row["booking_kind"]) ?? null,
      place: (r.place as string | null) ?? null,
      duration_minutes: r.duration_minutes == null ? null : Number(r.duration_minutes),
      checked_in_at: r.checked_in_at ? new Date(String(r.checked_in_at)).toISOString() : null,
      checked_out_at: r.checked_out_at ? new Date(String(r.checked_out_at)).toISOString() : null,
      seat_charge: r.seat_charge == null ? null : num(r.seat_charge),
      orders_total: r.orders_total == null ? null : num(r.orders_total),
      discount_amount: r.discount_amount == null ? null : num(r.discount_amount),
      paid_amount: r.paid_amount == null ? null : num(r.paid_amount),
      change_amount: r.change_amount == null ? null : num(r.change_amount),
      package_hours: r.package_hours == null ? null : num(r.package_hours),
      opened_by: (r.opened_by as string | null) ?? null,
      items: Array.isArray(r.items) ? (r.items as Row["items"]) : [],
      tickets: Array.isArray(r.tickets) ? (r.tickets as Row["tickets"]) : [],
    };
  });

  // ---- the day, split by where the money actually went -------------------
  let revenue = 0;
  let cash = 0;
  let card = 0;
  let fromBalance = 0;
  let onAccount = 0;
  let topUps = 0;
  let expensesOut = 0;
  let bankIn = 0;
  let bankOut = 0;
  let adjustments = 0;

  for (const row of rows) {
    const received = round2(row.amount - row.on_account);

    if (row.source === "session") {
      revenue += received;
      fromBalance += row.credit_used;
      onAccount += row.on_account;
      const cashPart = round2(received - row.credit_used);
      if (row.method === "cash") cash += cashPart;
      else if (row.method === "visa" || row.method === "instapay") card += cashPart;
      else fromBalance += cashPart;
      continue;
    }

    if (row.source === "fnb" || row.source === "package" || row.source === "manual") {
      revenue += row.amount;
      if (row.method === "cash") cash += row.amount;
      else if (row.method === "visa" || row.method === "instapay") card += row.amount;
      else fromBalance += row.amount;
      continue;
    }

    if (row.source === "expense") {
      expensesOut += row.amount;
      continue;
    }
    if (row.source === "bank_deposit") {
      bankOut += row.amount;
      continue;
    }
    if (row.source === "bank_withdraw") {
      bankIn += row.amount;
      continue;
    }
    if (row.source === "deposit") {
      // Stored value, not revenue: kept out of the cash/card revenue buckets
      // and added once in the drawer formula below.
      topUps += row.amount;
      continue;
    }
    if (row.source === "refund" || row.source === "adjustment") {
      adjustments += row.amount;
    }
  }

  const net = round2(revenue - expensesOut);

  const dayRows = ((daysRes.rows ?? []) as Array<Record<string, unknown>>).map((r) => ({
    day: String(r.day).slice(0, 10),
    revenue: round2(num(r.sessions) + num(r.other_in)),
    expenses: round2(num(r.expenses)),
  }));

  const shifts = (shiftRes.rows ?? []) as Array<Record<string, unknown>>;

  // The physical drawer, from the same bank-free helper the shift page and the
  // expenses page use. There is one drawer, so the day's position is the latest
  // shift's: opening cash + cash takings + cash top-ups - cash expenses. Bank
  // deposits and withdrawals are their own ledger and never enter this figure.
  const latestShift = shifts.length > 0 ? shifts[shifts.length - 1] : null;
  const drawerCash = latestShift
    ? await getExpectedDrawerCash(
        db,
        Number(latestShift.id),
        num(latestShift.opening_cash),
      )
    : round2(cash + topUps - expensesOut);
  const drawerShift =
    latestShift === null
      ? null
      : `#${Number(latestShift.id)} · ${String(latestShift.staff ?? "—")}`;

  const shiftsByDay = new Map<number, string>();
  for (const s of shifts) {
    const id = Number(s.id);
    shiftsByDay.set(id, `#${id} · ${s.staff ?? "—"}`);
  }

  const timeOf = (iso: string) => f.time(new Date(iso), tz);

  // How long the booking actually ran, so a session row can be matched against
  // the accounts without opening every session.
  const durationText = (minutes: number) => {
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    if (f.en) return h > 0 ? `${h}h ${m}m` : `${m}m`;
    return h > 0 ? `${h} س ${m} د` : `${m} د`;
  };

  // "محمد سيد · مكتب 1 · 3 س 35 د" on a session row; the stored detail otherwise.
  const detailText = (row: Row) => {
    if (row.source !== "session") return row.detail || "—";
    const parts = [
      row.detail,
      row.place,
      row.duration_minutes == null ? null : durationText(row.duration_minutes),
    ].filter((part): part is string => Boolean(part && part.trim()));
    return parts.length > 0 ? parts.join(" · ") : "—";
  };

  // Bilingual labels for the breakdown, so the row reads the same in both
  // languages without waiting on the shared dictionary.
  const t2 = (ar: string, en: string) => (f.en ? en : ar);
  const chip = (label: string, value: string, tone?: "discount") => (
    <span
      key={`${label}-${value}`}
      style={{
        display: "inline-flex",
        gap: 6,
        alignItems: "baseline",
        background: tone === "discount" ? "#f9e7ca" : "#f4eee8",
        color: tone === "discount" ? "#633b05" : "#4f382c",
        borderRadius: 6,
        padding: "2px 8px",
        fontSize: 12,
        whiteSpace: "nowrap",
      }}
    >
      <span style={{ opacity: 0.75 }}>{label}</span>
      <strong>{value}</strong>
    </span>
  );
  const orderStatus = (status: string) =>
    f.en
      ? ({ pending: "waiting", printed: "printed", served: "served", cancelled: "cancelled" } as Record<string, string>)[status] ?? status
      : ({ pending: "في الانتظار", printed: "اتطبع", served: "اتقدم", cancelled: "ملغي" } as Record<string, string>)[status] ?? status;

  /**
   * Everything that made up a session's money, in one block, so the owner can
   * reconcile the row without opening the session: when it ran and for how
   * long, the seat charge, the cafe items with the time each was ordered, the
   * discount, what was paid and the change, package hours, and who opened it.
   */
  const sessionBreakdown = (row: Row) => (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 6, paddingBottom: 10, maxWidth: 900 }}>
      {row.checked_in_at ? chip(t2("من", "In"), timeOf(row.checked_in_at)) : null}
      {row.checked_out_at ? chip(t2("لـ", "Out"), timeOf(row.checked_out_at)) : null}
      {row.duration_minutes != null ? chip(t2("المدة", "Duration"), durationText(row.duration_minutes)) : null}
      {row.seat_charge != null && row.seat_charge > 0 ? chip(t2("جلوس", "Seat"), f.money(row.seat_charge)) : null}
      {row.orders_total != null && row.orders_total > 0 ? chip(t2("كافيه", "Café"), f.money(row.orders_total)) : null}
      {row.discount_amount != null && row.discount_amount > 0 ? chip(t2("خصم", "Discount"), f.money(row.discount_amount), "discount") : null}
      {chip(t2("الإجمالي", "Total"), f.money(row.amount))}
      {row.paid_amount != null ? chip(t2("مدفوع", "Paid"), f.money(row.paid_amount)) : null}
      {row.change_amount != null && row.change_amount > 0 ? chip(t2("الباقي", "Change"), f.money(row.change_amount)) : null}
      {row.package_hours != null && row.package_hours > 0
        ? chip(t2("من الباقة", "From package"), `${f.number(row.package_hours)} ${t2("ساعة", "h")}`)
        : null}
      {row.opened_by ? chip(t2("فتحها", "Opened by"), row.opened_by) : null}
      {row.items.length > 0 ? (
        <div style={{ width: "100%", fontSize: 12, color: "#4f382c", marginTop: 2 }}>
          <span style={{ opacity: 0.7 }}>{t2("الكافيه:", "Café items:")}</span>{" "}
          {row.items.map((item, i) => (
            <span key={`${item.at}-${i}`}>
              {i > 0 ? " · " : ""}
              {timeOf(item.at)} {item.name} ×{item.qty} ({f.number(Number(item.unit))})
              {item.src === "qr" ? ` ${t2("من الـ QR", "via QR")}` : ""}
            </span>
          ))}
        </div>
      ) : null}
      {row.tickets.length > 0 ? (
        <div style={{ width: "100%", fontSize: 12, color: "#4f382c" }}>
          <span style={{ opacity: 0.7 }}>{t2("طلبات:", "Orders:")}</span>{" "}
          {row.tickets.map((ticket, i) => (
            <span key={`${ticket.at}-${i}`}>
              {i > 0 ? " · " : ""}#{ticket.no} {timeOf(ticket.at)} ({orderStatus(ticket.status)})
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );

  return (
    <div>
      <PageBar
        crumb={<Link href="/admin" style={{ color: "inherit", textDecoration: "none" }}>{f.en ? "←" : "→"} {tx("لوحة المالك")}</Link>}
        title={tx("سجل حركات المكان")}
        description={`${tx("كل حركة فلوس في المكان يوم")} ${f.date(new Date(`${selected}T12:00:00`), tz)}`}
      />

      <form method="get" style={{ display: "flex", gap: 8, alignItems: "end", marginBottom: 20, flexWrap: "wrap" }}>
        <div>
          <label className="label" htmlFor="day">{tx("اختار اليوم")}</label>
          <input id="day" name="day" type="date" className="input" defaultValue={selected} />
        </div>
        <button type="submit" className="btn btn-primary">{tx("اعرض اليوم")}</button>
        <Link href={`/admin/money?day=${todayRow?.d ?? selected}`} className="btn btn-ghost">{tx("النهارده")}</Link>
      </form>

      <div className="money-stats">
      <StatStrip
        items={[
          { label: tx("إيراد اليوم"), value: f.money(revenue), hint: `${tx("بعد خصم")} ${f.money(onAccount)} ${tx("على الحساب")}`, tone: "green" },
          { label: tx("كاش"), value: f.money(cash), hint: `${tx("مع")} ${f.money(topUps)} ${tx("شحن رصيد")}`, tone: "brand" },
          { label: tx("فيزا وإنستاباي"), value: f.money(card), tone: "slate" },
          { label: tx("من رصيد العملاء"), value: f.money(fromBalance), tone: "amber" },
          { label: tx("على الحساب"), value: f.money(onAccount), hint: tx("مديونية جديدة"), tone: "red" },
          { label: tx("صافي اليوم"), value: f.money(net), hint: `${tx("مصروفات")} ${f.money(expensesOut)}`, tone: "slate" },
        ]}
      />
      </div>

      <style>{`
      .money-moves .meta-staff, .money-moves .meta-method, .money-moves .meta-amount, .money-moves .meta-time { display: none; }
      @media (max-width: 1600px) {
      .money-moves .col-staff, .money-moves .col-shift, .money-moves .col-method { display: none; }
      .money-moves .meta-staff, .money-moves .meta-method { display: block; }
      .money-moves th, .money-moves td { padding-left: 7px; padding-right: 7px; }
      .money-moves td { white-space: normal; word-break: break-word; }
      }
      @media (max-width: 1200px) {
      .money-moves th, .money-moves td { padding-left: 5px; padding-right: 5px; }
      .money-moves td { font-size: 13px; }
      .money-moves .col-amount, .money-moves .col-time { display: none; }
      .money-moves .meta-amount, .money-moves .meta-time { display: block; }
      .money-moves { table-layout: fixed; }
      }
      @media (max-width: 1600px) {
      .money-stats .v2-stat { padding: 14px 12px; }
      .money-stats .v2-stat-value { font-size: 21px; white-space: nowrap; }
      .money-stats .v2-stat-label { font-size: 11.5px; }
      }
      `}</style>

      <div className="v2-two" style={{ marginTop: 20 }}>
        <Panel title={tx("حركات اليوم")} meta={`${rows.length} ${tx("حركة")}`} flush>
          {rows.length === 0 ? (
            <div className="v2-empty">{tx("مفيش حركات في اليوم ده.")}</div>
          ) : (
            <div className="x-table-wrap">
              {/* On a laptop the table is wider than its panel, which pushed the
                  amount and the staff name out of sight. Below 1600px the staff
                  and shift columns fold under the description, and below 1200px
                  the method does too, so الوقت / الحركة / البيان / المبلغ always fit. */}
              <table className="v2-tbl money-moves">
                <thead>
                  <tr>
                    <th className="col-time">{tx("الوقت")}</th>
                    <th>{tx("الحركة")}</th>
                    <th>{tx("البيان")}</th>
                    <th className="col-method">{tx("الطريقة")}</th>
                    <th className="num col-amount">{tx("المبلغ")}</th>
                    <th className="col-staff">{tx("الموظف")}</th>
                    <th className="col-shift">{tx("الشيفت")}</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row, index) => (
                    <Fragment key={`${row.source}-${row.at}-${index}`}>
                    <tr>
                      <td className="muted col-time" style={{ whiteSpace: "nowrap" }}>{timeOf(row.at)}</td>
                      <td>
                        <span className={`v2-tag ${row.kind === "out" ? "red" : row.kind === "account" ? "amber" : "green"}`}>
                          {row.source === "session" && row.booking_kind
                            ? tx(SESSION_KIND_LABEL[row.booking_kind])
                            : tx(SOURCE_LABEL[row.source] ?? row.source)}
                        </span>
                      </td>
                      <td className="muted">
                        {row.booking_id ? (
                          <Link href={`/bookings/${row.booking_id}`} style={{ color: "inherit" }}>
                            {detailText(row) === "—" ? `${tx("جلسة")} #${row.booking_id}` : detailText(row)}
                          </Link>
                        ) : (
                          detailText(row)
                        )}
                        {row.on_account > 0 ? (
                          <div style={{ fontSize: 11, color: "#b45309" }}>
                            {tx("منها")} {f.money(row.on_account)} {tx("على الحساب")}
                          </div>
                        ) : null}
                        {row.credit_used > 0 ? (
                          <div style={{ fontSize: 11, color: "#047857" }}>
                            {tx("منها")} {f.money(row.credit_used)} {tx("من الرصيد")}
                          </div>
                        ) : null}
                        <div className="meta-time" style={{ fontSize: 11, color: "#64748b" }}>
                          {timeOf(row.at)}
                        </div>
                        <div className="meta-staff" style={{ fontSize: 11, color: "#64748b", marginTop: 2 }}>
                          {row.staff ?? "—"}
                          {row.shift_id ? ` · #${row.shift_id}` : ""}
                        </div>
                        <div className="meta-method" style={{ fontSize: 11, color: "#64748b" }}>
                          {row.method ? f.pay(row.method) : "—"}
                        </div>
                        <div
                          className="meta-amount"
                          dir="ltr"
                          style={{
                            fontSize: 13,
                            fontWeight: 700,
                            marginTop: 2,
                            textAlign: "right",
                            color: row.kind === "out" ? "#b91c1c" : "#111827",
                          }}
                        >
                          {row.kind === "out" ? "−" : row.kind === "account" ? "" : "+"}
                          {f.number(row.amount)}
                        </div>
                      </td>
                      <td className="muted col-method">{row.method ? f.pay(row.method) : "—"}</td>
                      <td className="num col-amount" dir="ltr" style={{ color: row.kind === "out" ? "#b91c1c" : "#111827", fontWeight: 700 }}>
                        {row.kind === "out" ? "−" : row.kind === "account" ? "" : "+"}
                        {f.number(row.amount)}
                      </td>
                      <td className="muted col-staff">{row.staff ?? "—"}</td>
                      <td className="muted col-shift">{row.shift_id ? shiftsByDay.get(row.shift_id) ?? `#${row.shift_id}` : "—"}</td>
                    </tr>
                    {row.source === "session" ? (
                      <tr>
                        <td colSpan={7} style={{ paddingTop: 0, background: "#fdfaf7" }}>
                          {sessionBreakdown(row)}
                        </td>
                      </tr>
                    ) : null}
                    </Fragment>
                  ))}
                </tbody>
              </table>
              <p style={{ fontSize: 12, color: "#6a5b53", margin: "10px 4px 0", lineHeight: 1.6 }}>
                {t2(
                  "تحت كل جلسة كل اللي دخل في حسابها: وقت الدخول والخروج، المدة، الجلوس، أصناف الكافيه بوقت كل صنف، الخصم، المدفوع والباقي، وساعات الباقة. السيستم بيسجل مين فتح الجلسة، لكن مين قفلها واخد الفلوس مش متسجل.",
                  "Under each session is everything that made up its money: in and out time, duration, seat charge, each cafe item with the time it was ordered, the discount, what was paid and the change, and package hours. The system records who opened the session; who closed it and took the money is not recorded.",
                )}
              </p>
            </div>
          )}
        </Panel>

        <div style={{ display: "flex", flexDirection: "column", gap: 20, minWidth: 0 }}>
          <Panel title={tx("ملخص اليوم")}>
            <div className="v2-list">
              <div className="v2-list-row"><div><b>{tx("إيراد الجلسات والكافيه والباقات")}</b></div><b>{f.money(revenue)}</b></div>
              <div className="v2-list-row"><div><b>{tx("شحن أرصدة")}</b><small>{tx("فلوس دخلت كرصيد")}</small></div><b>{f.money(topUps)}</b></div>
              <div className="v2-list-row"><div><b>{tx("مصروفات")}</b></div><b>{f.money(expensesOut)}</b></div>
              <div className="v2-list-row"><div><b>{tx("تحويل للبنك")}</b></div><b>{f.money(bankOut)}</b></div>
              <div className="v2-list-row"><div><b>{tx("سحب من البنك")}</b></div><b>{f.money(bankIn)}</b></div>
              <div className="v2-list-row"><div><b>{tx("تعديلات واسترجاعات")}</b></div><b>{f.money(adjustments)}</b></div>
              <div className="v2-list-row"><div><b>{tx("الكاش اللي المفروض في الدرج")}</b><small>{drawerShift ? `${tx("آخر شيفت")} ${drawerShift} · ${tx("كاش الافتتاح + كاش − مصروفات")}` : tx("كاش − مصروفات")}</small></div><b>{f.money(drawerCash)}</b></div>
            </div>
          </Panel>

          <Panel title={tx("آخر 14 يوم")} meta={tx("دوس على أي يوم")} flush>
            {dayRows.length === 0 ? <div className="v2-empty">{tx("مفيش بيانات.")}</div> : (
              <div className="v2-list">
                {dayRows.map((d) => (
                  <Link
                    key={d.day}
                    href={`/admin/money?day=${d.day}`}
                    className="v2-list-row"
                    style={{ textDecoration: "none", color: "inherit", background: d.day === selected ? "rgba(0,0,0,0.04)" : undefined }}
                  >
                    <div>
                      <b>{f.date(new Date(`${d.day}T12:00:00`), tz)}</b>
                      <small>{tx("مصروفات")} {f.money(d.expenses)}</small>
                    </div>
                    <b>{f.money(d.revenue)}</b>
                  </Link>
                ))}
              </div>
            )}
          </Panel>

          {shifts.length > 0 && (
            <Panel title={tx("شيفتات اليوم")} flush>
              <div className="v2-list">
                {shifts.map((s) => (
                  <div key={String(s.id)} className="v2-list-row">
                    <div>
                      <b>#{String(s.id)} · {String(s.staff ?? "—")}</b>
                      <small>
                        {tx("فتح")} {f.time(new Date(String(s.opened_at)), tz)}
                        {s.closed_at ? ` · ${tx("قفل")} ${f.time(new Date(String(s.closed_at)), tz)}` : ` · ${tx("مفتوح")}`}
                      </small>
                    </div>
                    <b>{f.money(num(s.closing_cash ?? s.opening_cash))}</b>
                  </div>
                ))}
              </div>
            </Panel>
          )}
        </div>
      </div>
    </div>
  );
}
