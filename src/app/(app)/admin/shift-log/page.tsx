import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { sql } from "drizzle-orm";

import { db } from "@/db";
import { getCurrentUser, isOwner } from "@/lib/auth";
import { getLang } from "@/lib/i18n";
import { makeFmt } from "@/lib/i18n-shared";
import { activeTimeZone, loadTimezone } from "@/lib/timezone";
import {
  getShiftLog,
  getShiftLogDiscounts,
  getShiftLogSummary,
  resolveDay,
  LOG_CATEGORIES,
  LOG_PAGE_SIZE,
  type LogCategory,
} from "@/lib/shift-log";
import { PageBar, Panel, StatStrip } from "../../_components/ui";
import styles from "./shift-log.module.css";

export const dynamic = "force-dynamic";

/**
 * SHIFT LOG (owner only)
 *
 * Everything that happened during a shift or a day in one place: who, when,
 * how much, and every discount with its numbers. Read-only: this page never
 * writes, and no money rule, checkout, shift, booking or hotspot path is
 * touched by it.
 *
 * Same gate as the owner page: the single owner login only, 404 for everybody
 * else, checked before anything is rendered.
 */

type Labels = Record<string, [ar: string, en: string]>;

const categories: Record<LogCategory, [string, string]> = {
  all: ["الكل", "Everything"],
  discounts: ["الخصومات", "Discounts"],
  shifts: ["الشيفتات", "Shifts"],
  sessions: ["الجلسات", "Sessions"],
  money: ["الفلوس", "Money"],
  orders: ["طلبات الكافيه", "Café orders"],
  packages: ["الباقات", "Packages"],
  rooms: ["غرف الاجتماعات", "Meeting rooms"],
  stock: ["المخزون", "Stock"],
  people: ["العملاء والحسابات", "Customers & accounts"],
};

const actions: Labels = {
  session_check_in: ["دخول جلسة", "Session check-in"],
  session_checkout: ["إقفال جلسة وتحصيل", "Session checkout"],
  session_ended: ["إنهاء جلسة بدون تحصيل", "Session ended without payment"],
  item_added: ["صنف على جلسة", "Item added to a session"],
  item_updated: ["تعديل كمية صنف على جلسة", "Item quantity changed on a session"],
  item_removed: ["شيل صنف من جلسة", "Item removed from a session"],
  order_created: ["طلب كافيه جديد", "New café order"],
  order_ticket_cancelled: ["إلغاء طلب", "Order cancelled"],
  fnb_sale: ["بيع كافيه مباشر", "Direct café sale"],
  manual_income: ["إيراد يدوي", "Manual income"],
  expense: ["مصروف", "Expense"],
  bank_movement: ["حركة بنك", "Bank movement"],
  balance_movement: ["حركة على حساب عميل", "Customer account movement"],
  desk_package_sold: ["بيع باقة مساحة", "Desk package sold"],
  room_package_sold: ["بيع باقة غرف", "Room package sold"],
  room_subscription_sold: ["بيع اشتراك غرف", "Room subscription sold"],
  package_hours_movement: ["حركة ساعات باقة", "Package hours movement"],
  room_reserved: ["حجز غرفة", "Room reservation"],
  shift_opened: ["فتح شيفت", "Shift opened"],
  shift_closed: ["إقفال شيفت", "Shift closed"],
  shift_handover: ["تسليم شيفت", "Shift handover"],
  booking_checkin_time_edited: ["تعديل وقت دخول جلسة", "Session check-in time edited"],
  product_stock_updated: ["تعديل مخزون", "Stock changed"],
  package_voided: ["إلغاء باقة", "Package voided"],
  package_created: ["إضافة باقة للأسعار", "Package added to pricing"],
  package_updated: ["تعديل باقة في الأسعار", "Package pricing edited"],
  package_deleted: ["حذف باقة من الأسعار", "Package removed from pricing"],
  package_deactivated: ["إيقاف باقة", "Package deactivated"],
  user_created: ["إضافة مستخدم", "User added"],
  user_updated: ["تعديل مستخدم", "User edited"],
  account_updated: ["تعديل بيانات حساب", "Account edited"],
  customer_created: ["تسجيل عميل", "Customer registered"],
  customer_updated: ["تعديل بيانات عميل", "Customer details edited"],
  shift_auto_opened: ["فتح شيفت تلقائي للمالك", "Shift opened automatically for the owner"],
  meeting_room_reservation_created: ["حجز غرفة", "Room reservation created"],
  meeting_room_reservation_checked_in: ["دخول حجز غرفة", "Room reservation checked in"],
  meeting_room_reservation_cancelled: ["إلغاء حجز غرفة", "Room reservation cancelled"],
  meeting_room_session_adjusted: ["تعديل جلسة غرفة", "Room session adjusted"],
  meeting_room_session_checked_out: ["إقفال جلسة غرفة", "Room session checked out"],
  meeting_room_walk_in_started: ["بدء جلسة غرفة بدون حجز", "Walk-in room session started"],
};

type Kind = "money" | "percent" | "date" | "text" | "user" | "bool" | "hours" | "minutes";
const fields: Record<string, [string, string, Kind?]> = {
  customer: ["العميل", "Customer"],
  location: ["المكان", "Location"],
  booking_kind: ["نوع الحجز", "Booking type"],
  duration_minutes: ["المدة", "Duration", "minutes"],
  seat_money: ["سعر الجلوس", "Seat charge", "money"],
  orders_money: ["طلبات الكافيه", "Café orders", "money"],
  discount_money: ["الخصم", "Discount", "money"],
  total_money: ["الإجمالي", "Total", "money"],
  paid_money: ["المدفوع", "Paid", "money"],
  change_money: ["الباقي", "Change", "money"],
  subtotal_money: ["قبل الخصم", "Before discount", "money"],
  method: ["طريقة الدفع", "Payment method"],
  package_hours: ["ساعات من الباقة", "Package hours", "hours"],
  opened_by: ["فتح الجلسة", "Session opened by"],
  status: ["الحالة المسجلة", "Recorded status"],
  item: ["الصنف", "Item"],
  quantity: ["الكمية", "Quantity"],
  unit_money: ["سعر الوحدة", "Unit price", "money"],
  source: ["المصدر", "Source"],
  note: ["ملاحظة", "Note"],
  ticket: ["رقم الطلب", "Order number"],
  category: ["التصنيف", "Category"],
  type: ["النوع", "Type"],
  balance_money: ["الرصيد بعدها", "Balance after", "money"],
  package: ["الباقة", "Package"],
  hours: ["ساعات الباقة", "Package hours", "hours"],
  price_money: ["السعر المسجل", "Recorded price", "money"],
  percent: ["نسبة الخصم المحفوظة", "Saved discount rate", "percent"],
  hours_change: ["تغيّر الساعات", "Hours change", "hours"],
  room: ["الغرفة", "Room"],
  starts_at: ["من", "Starts", "date"],
  ends_at: ["لحد", "Ends", "date"],
  people: ["عدد الأشخاص", "Attendees"],
  room_total_money: ["إجمالي الحجز", "Reservation total", "money"],
  room_discount_money: ["خصم الحجز", "Reservation discount", "money"],
  opening_cash: ["كاش افتتاحي", "Opening cash", "money"],
  openingCash: ["كاش افتتاحي", "Opening cash", "money"],
  closingCash: ["كاش الإقفال", "Closing cash", "money"],
  expectedCash: ["المتوقع في الدرج", "Expected cash", "money"],
  cashSales: ["مبيعات كاش", "Cash sales", "money"],
  expenses: ["مصروفات الشيفت", "Shift expenses", "money"],
  bankDeposits: ["إيداع بنك", "Bank deposits", "money"],
  bankWithdrawals: ["سحب من البنك", "Bank withdrawals", "money"],
  difference: ["فرق الكاش", "Cash difference", "money"],
  fromUserId: ["من", "From", "user"],
  toUserId: ["إلى", "To", "user"],
  newShiftId: ["الشيفت الجديد", "New shift"],
  productName: ["الصنف", "Product"],
  previousStock: ["المخزون قبل", "Stock before"],
  newStock: ["المخزون بعد", "Stock after"],
  reason: ["السبب", "Reason"],
  previous: ["قبل التعديل", "Previous", "date"],
  next: ["بعد التعديل", "Revised", "date"],
  shiftId: ["الشيفت", "Shift"],
  manualDiscountAmount: ["خصم يدوي", "Manual discount", "money"],
  packageDiscountAmount: ["خصم الباقة", "Package discount", "money"],
  totalDiscountAmount: ["إجمالي الخصم", "Total discount", "money"],
  grandTotal: ["الإجمالي", "Grand total", "money"],
  roomAmount: ["قيمة الغرفة", "Room charge", "money"],
  overtimeAmount: ["وقت إضافي", "Overtime", "money"],
  fnbAmount: ["كافيه", "Café", "money"],
  paidAmount: ["المدفوع", "Paid", "money"],
  changeAmount: ["الباقي", "Change", "money"],
  debtAmount: ["على الحساب", "On account", "money"],
  amount: ["القيمة", "Amount", "money"],
  onAccount: ["على الحساب", "On account", "bool"],
  itemCount: ["عدد الأصناف", "Items"],
  previousAttendeeCount: ["الأشخاص قبل", "Attendees before"],
  newAttendeeCount: ["الأشخاص بعد", "Attendees after"],
  previousDurationHours: ["الساعات قبل", "Hours before", "hours"],
  newDurationHours: ["الساعات بعد", "Hours after", "hours"],
  previousEndAt: ["النهاية قبل", "End before", "date"],
  newEndAt: ["النهاية بعد", "End after", "date"],
  hourlyRate: ["سعر الساعة", "Hourly rate", "money"],
  subtotalAmount: ["قبل الخصم", "Before discount", "money"],
  discountAmount: ["الخصم", "Discount", "money"],
  roomTotal: ["إجمالي الغرفة", "Room total", "money"],
  fnbTotal: ["إجمالي الكافيه", "Café total", "money"],
  packageHoursChange: ["تغيّر ساعات الباقة", "Package hours change", "hours"],
  packageRemainingHours: ["ساعات متبقية", "Remaining hours", "hours"],
  hours_per_day: ["ساعات يومياً", "Hours per day", "hours"],
  from_day: ["من يوم", "Starts on"],
  until_day: ["لحد يوم", "Ends on"],
  action: ["الإجراء", "Action"],
  refund: ["مسار الاسترداد", "Refund route"],
  role: ["الصلاحية", "Role"],
  username: ["اسم الدخول", "Username"],
  name: ["الاسم", "Name"],
  phone: ["الموبايل", "Phone"],
  active: ["مفعّل", "Active", "bool"],
  createdWithPackage: ["مع باقة", "With a package", "bool"],
  customerId: ["العميل", "Customer"],
  roomId: ["الغرفة", "Room"],
  deskId: ["المكان", "Desk"],
  bookingId: ["الجلسة", "Session"],
  productId: ["كود الصنف", "Product id"],
  ticketId: ["الطلب", "Order"],
  ticketNumber: ["رقم الطلب", "Order number"],
  targetUserId: ["المستخدم", "User"],
  targetUsername: ["اسم الدخول", "Username"],
  startAt: ["من", "Starts", "date"],
  endAt: ["لحد", "Ends", "date"],
  attendeeCount: ["عدد الأشخاص", "Attendees"],
  accessCode: ["كود الدخول", "Access code"],
  wasActive: ["كانت شغالة", "Was active", "bool"],
  sessionWasClosed: ["الجلسة كانت مقفولة", "Session was closed", "bool"],
  googleEventId: ["معرّف جوجل", "Google event id"],
  changes: ["التغييرات", "Changes"],
  before: ["قبل", "Before"],
  after: ["بعد", "After"],
  removedItems: ["الأصناف المشالة", "Removed items"],
  from: ["من", "From"],
  to: ["إلى", "To"],
  notes: ["ملاحظات", "Notes"],
};

const values: Labels = {
  deposit: ["إيداع بنك", "Bank deposit"],
  withdraw: ["سحب من البنك", "Bank withdrawal"],
  topup: ["شحن رصيد", "Top-up"],
  payment: ["دفع من الرصيد", "Paid from balance"],
  spend: ["دفع من الرصيد", "Paid from balance"],
  charge: ["خصم من الرصيد", "Balance charge"],
  adjustment: ["تعديل يدوي", "Manual adjustment"],
  adjust: ["تعديل يدوي", "Manual adjustment"],
  refund: ["استرداد", "Refund"],
  staff: ["الموظف", "Staff"],
  qr: ["طلب QR", "QR order"],
  desk: ["جلسة مساحة", "Desk session"],
  room: ["قاعة اجتماعات", "Meeting room"],
  day_pass: ["داي باس", "Day pass"],
  package: ["جلسة من باقة", "Package session"],
  purchase: ["شراء", "Purchase"],
  usage: ["استخدام", "Usage"],
  reversal: ["عكس حركة", "Reversal"],
  active: ["نشطة", "Active"],
  closed: ["مقفولة", "Closed"],
  cancelled: ["ملغية", "Cancelled"],
  expired: ["منتهية", "Expired"],
  exhausted: ["الساعات خلصت", "Hours exhausted"],
  pending: ["في الانتظار", "Pending"],
  printed: ["متطبع", "Printed"],
  served: ["اتقدم", "Served"],
  confirmed: ["مؤكد", "Confirmed"],
  no_show: ["لم يحضر", "No show"],
  cash: ["كاش", "Cash"],
  visa: ["فيزا", "Card"],
  instapay: ["إنستاباي", "InstaPay"],
  balance: ["رصيد", "Balance"],
  admin: ["مالك", "Owner"],
  manager: ["مدير", "Manager"],
  employee: ["موظف", "Employee"],
};

function one(v: string | string[] | undefined): string | null {
  if (Array.isArray(v)) return v[0] ?? null;
  return v ?? null;
}

export default async function ShiftLogPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await getCurrentUser();
  await loadTimezone();
  if (!user) redirect("/login");
  if (!isOwner(user)) notFound();

  const f = makeFmt(await getLang());
  const tx = f.t;
  type Label = [string, string] | [string, string, Kind?];
  const l = ([ar, en]: Label) => (f.en ? en : ar);
  const tz = activeTimeZone();

  const sp = await searchParams;
  const dayParam = one(sp.day);
  const day = dayParam && /^\d{4}-\d{2}-\d{2}$/.test(dayParam) ? dayParam : null;
  const shiftParam = one(sp.shift);
  const shiftId = shiftParam && /^\d+$/.test(shiftParam) ? Number(shiftParam) : null;
  const staffParam = one(sp.staff);
  const staffId = staffParam && /^\d+$/.test(staffParam) ? Number(staffParam) : null;
  const category: LogCategory = LOG_CATEGORIES.find((key) => key === one(sp.type)) ?? "all";
  const pageParam = one(sp.page);
  const requestedPage = pageParam ? Number(pageParam) : 1;
  const page = Number.isSafeInteger(requestedPage) && requestedPage >= 1 && requestedPage <= 10000 ? requestedPage : 1;

  const { today, start: dayStart, end: dayEnd } = await resolveDay(day, tz);
  const shownDay = day ?? today;

  const [shiftRows, userRows, customerRows, deskRows] = await Promise.all([
    db.execute<{ id: number; user_id: number; full_name: string; opened_at: Date; closed_at: Date | null; opening_cash: string; closing_cash: string | null }>(sql`
      select s.id, s.user_id, u.full_name, s.opened_at, s.closed_at, s.opening_cash, s.closing_cash
        from shifts s join users u on u.id = s.user_id
       where s.opened_at < ${dayEnd} and (s.closed_at is null or s.closed_at >= ${dayStart})
       order by s.opened_at desc
    `),
    db.execute<{ id: number; full_name: string; role: string; active: boolean }>(sql`
      select id, full_name, role::text as role, active from users order by full_name
    `),
    db.execute<{ id: number; name: string }>(sql`select id, name from customers order by name`),
    db.execute<{ id: number; name: string }>(sql`select id, name from desks order by name`),
  ]);

  const selectedShift = shiftId ? shiftRows.rows.find((s) => Number(s.id) === shiftId) ?? null : null;
  if (shiftId && !selectedShift) notFound();

  const from = selectedShift ? new Date(selectedShift.opened_at) : dayStart;
  const to = selectedShift ? (selectedShift.closed_at ? new Date(selectedShift.closed_at) : new Date()) : dayEnd;

  const [summary, log, discounts] = await Promise.all([
    getShiftLogSummary(from, to),
    getShiftLog({ from, to, staffId, category, page }),
    getShiftLogDiscounts(from, to, staffId),
  ]);

  const nameById = new Map(userRows.rows.map((u) => [Number(u.id), u.full_name]));
  const customerById = new Map(customerRows.rows.map((c) => [Number(c.id), c.name]));
  const deskById = new Map(deskRows.rows.map((d) => [Number(d.id), d.name]));
  const moneyIn = summary.sessions + summary.fnb + summary.manual + summary.packages + summary.room_packages;
  const moneyOut = summary.expenses;

  const dateTime = new Intl.DateTimeFormat(f.en ? "en-GB" : "ar-EG-u-nu-latn", {
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false, timeZone: tz,
  });
  const dayLabel = new Intl.DateTimeFormat(f.en ? "en-GB" : "ar-EG-u-nu-latn", {
    weekday: "long", year: "numeric", month: "short", day: "numeric", timeZone: tz,
  });
  const formatAt = (value: string | Date) => {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : dateTime.format(date);
  };
  const money = new Intl.NumberFormat(f.en ? "en-GB" : "ar-EG-u-nu-latn", {
    minimumFractionDigits: 2, maximumFractionDigits: 2,
  });

  const href = (over: Partial<{ day: string; shift: string; staff: string; type: LogCategory; page: string }>) => {
    const params = new URLSearchParams();
    const next = {
      day: shownDay,
      shift: selectedShift ? String(selectedShift.id) : "",
      staff: staffId ? String(staffId) : "",
      type: category,
      ...over,
    };
    if (next.day) params.set("day", next.day);
    if (next.shift) params.set("shift", next.shift);
    if (next.staff) params.set("staff", next.staff);
    if (next.type && next.type !== "all") params.set("type", next.type);
    if (over.page && over.page !== "1") params.set("page", over.page);
    return `/admin/shift-log?${params.toString()}`;
  };

  const labelOf = (key: string) => (fields[key] ? l(fields[key]) : key);
  const idName = (key: string, value: unknown): string | null => {
    const id = Number(value);
    if (!Number.isFinite(id)) return null;
    if (/customer/i.test(key)) return customerById.get(id) ?? null;
    if (/(room|desk)/i.test(key)) return deskById.get(id) ?? null;
    if (/user/i.test(key)) return nameById.get(id) ?? null;
    return null;
  };
  const show = (key: string, value: unknown, depth = 0): string => {
    if (Array.isArray(value)) {
      const parts = value.slice(0, 6).map((item) => {
        if (item && typeof item === "object") {
          const obj = item as Record<string, unknown>;
          const name = obj.name ?? obj.nameSnapshot ?? obj.productName;
          const qty = obj.quantity ?? obj.qty;
          if (name) return qty == null ? String(name) : `${String(name)} ×${String(qty)}`;
          return show(key, obj, depth + 1);
        }
        return String(item);
      });
      return parts.join(" · ") + (value.length > 6 ? ` +${value.length - 6}` : "");
    }
    if (value && typeof value === "object") {
      return Object.entries(value as Record<string, unknown>)
        .map(([innerKey, innerValue]) => `${labelOf(innerKey)}: ${show(innerKey, innerValue, depth + 1)}`)
        .join(" · ");
    }
    const def = fields[key];
    const kind = def?.[2] ?? "text";
    if (kind === "money" && Number.isFinite(Number(value))) return `${money.format(Number(value))} ${f.cur}`;
    if (kind === "percent" && Number.isFinite(Number(value))) return `${f.number(Number(value))}%`;
    if (kind === "hours" && Number.isFinite(Number(value))) return `${f.number(Number(value))} ${l(["ساعة", "h"])}`;
    if (kind === "minutes" && Number.isFinite(Number(value))) {
      const minutes = Number(value);
      const h = Math.floor(minutes / 60);
      const m = minutes % 60;
      return f.en ? (h > 0 ? `${h}h ${m}m` : `${m}m`) : h > 0 ? `${h} س ${m} د` : `${m} د`;
    }
    if (kind === "date") {
      const d = new Date(String(value));
      return Number.isNaN(d.getTime()) ? String(value) : `${f.date(d, tz)} ${f.time(d, tz)}`;
    }
    if (kind === "user") return nameById.get(Number(value)) ?? `#${value}`;
    if (kind === "bool") return value ? l(["نعم", "Yes"]) : l(["لا", "No"]);
    if (["status", "type", "source", "method", "action", "category", "role", "refund", "booking_kind"].includes(key)) {
      const hit = values[String(value)];
      if (hit) return l(hit);
    }
    if (/(Id|_id)$/.test(key) && value !== null && value !== undefined) {
      return idName(key, value) ?? `#${String(value)}`;
    }
    return String(value);
  };

  const detailsOf = (details: Record<string, unknown>) =>
    Object.entries(details).filter(([, value]) => value !== null && value !== "" && value !== undefined);

  const refLink = (entityType: string | null, entityId: number | null, bookingId: number | null) => {
    if (bookingId) return { href: `/bookings/${bookingId}`, label: `${l(["جلسة", "Session"])} #${bookingId}` };
    if (entityType === "customer" && entityId) return { href: `/customers/${entityId}`, label: `${l(["عميل", "Customer"])} #${entityId}` };
    if (entityType === "reservation" && entityId) return { href: "/meeting-rooms/calendar", label: `${l(["حجز", "Reservation"])} #${entityId}` };
    if (entityType && entityId) return { href: null, label: `#${entityId}` };
    return null;
  };

  const windowLabel = selectedShift
    ? `${l(["شيفت", "Shift"])} #${selectedShift.id} · ${selectedShift.full_name} · ${f.time(new Date(selectedShift.opened_at), tz)} ${l(["لحد", "to"])} ${selectedShift.closed_at ? f.time(new Date(selectedShift.closed_at), tz) : l(["دلوقتي (مفتوح)", "now (open)"])}`
    : dayLabel.format(dayStart);

  const pages = Math.max(1, Math.ceil(log.total / LOG_PAGE_SIZE));

  return (
    <main className={styles.log}>
      <PageBar
        title={l(["سجل الشيفت", "Shift log"])}
        crumb={<Link href="/admin">{tx("لوحة المالك")}</Link>}
        description={windowLabel}
        actions={
          <Link href={href({ day: shownDay, shift: "", staff: "", type: "all", page: "1" })} className="btn">
            {l(["عرض اليوم كله", "Whole day"])}
          </Link>
        }
      />

      <p className={styles.notice}>
        {l([
          "ده كل اللي اتسجل في الفترة دي: مين عمل إيه، إمتى، وبكام، وكل خصم بأرقامه. الصفحة للعرض بس ومش بتغيّر أي حاجة. اللي مش متسجل في السيستم (زي مين قفل الجلسة أو مين ضاف صنف من الكافيه) مكتوب عليه \"غير مسجل\" ومش بنخمّن مكانه.",
          "Everything the system saved in this window: who did what, when, for how much, and every discount with its numbers. Read-only. Anything the system never recorded (who closed a session, who added a café item) is shown as not recorded rather than guessed.",
        ])}
      </p>

      <form method="get" action="/admin/shift-log" className={styles.controls}>
        <label>
          <span>{l(["اليوم", "Day"])}</span>
          <input type="date" name="day" defaultValue={shownDay} />
        </label>
        <label>
          <span>{l(["الشيفت", "Shift"])}</span>
          <select name="shift" defaultValue={selectedShift ? String(selectedShift.id) : ""}>
            <option value="">{l(["اليوم كله", "Whole day"])}</option>
            {shiftRows.rows.map((s) => (
              <option key={s.id} value={s.id}>
                #{s.id} · {s.full_name} · {f.time(new Date(s.opened_at), tz)}
                {s.closed_at ? ` → ${f.time(new Date(s.closed_at), tz)}` : ` · ${l(["مفتوح", "open"])}`}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>{l(["الموظف", "Staff"])}</span>
          <select name="staff" defaultValue={staffId ? String(staffId) : ""}>
            <option value="">{l(["كل الموظفين", "Everyone"])}</option>
            {userRows.rows.map((u) => (
              <option key={u.id} value={u.id}>
                {u.full_name}
                {!u.active ? ` (${l(["موقوف", "inactive"])})` : ""}
              </option>
            ))}
          </select>
        </label>
        <input type="hidden" name="type" value={category} />
        <button type="submit" className="btn btn-primary">{l(["اعرض", "Show"])}</button>
      </form>

      <StatStrip
        items={[
          { label: l(["فلوس داخلة", "Money in"]), value: `${money.format(moneyIn)}\u00A0${f.cur}`, hint: `${l(["جلسات", "sessions"])} ${f.money(summary.sessions)} · ${l(["كافيه", "café"])} ${f.money(summary.fnb)}`, tone: "green" },
          { label: l(["فلوس خارجة", "Money out"]), value: `${money.format(moneyOut)}\u00A0${f.cur}`, hint: l(["مصاريف مسجلة", "recorded expenses"]), tone: "red" },
          { label: l(["إجمالي الخصومات", "Total discounts"]), value: `${money.format(summary.discount_total)}\u00A0${f.cur}`, hint: `${summary.discount_count} ${l(["خصم مسجل", "recorded discounts"])}`, tone: "amber" },
          { label: l(["أكبر خصم", "Largest discount"]), value: `${money.format(summary.top_discount)}\u00A0${f.cur}`, hint: l(["في الفترة", "in this window"]), tone: "slate" },
          { label: l(["حركات مسجلة", "Recorded actions"]), value: String(log.total), hint: `${summary.staff_count} ${l(["موظف ظهر في السجل", "staff appear in the log"])}`, tone: "brand" },
        ]}
      />

      <nav className={styles.filters} aria-label={l(["فلترة السجل", "Filter the log"])}>
        {LOG_CATEGORIES.map((key) => (
          <Link
            key={key}
            href={href({ type: key, page: "1" })}
            aria-current={category === key ? "page" : undefined}
            scroll={false}
          >
            {l(categories[key])}
          </Link>
        ))}
      </nav>

      <Panel
        title={l(["الخصومات في الفترة", "Discounts in this window"])}
        meta={`${discounts.length} ${l(["خصومات مسجلة", "recorded discount(s)"])}`}
      >
        {discounts.length === 0 ? (
          <div className="v2-empty">{l(["مفيش خصومات مسجلة في الفترة دي.", "No discounts were recorded in this window."])}</div>
        ) : (
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>{l(["الوقت", "Time"])}</th>
                  <th>{l(["الموظف", "Staff"])}</th>
                  <th>{l(["العميل", "Customer"])}</th>
                  <th>{l(["النوع", "Type"])}</th>
                  <th>{l(["قبل الخصم", "Before"])}</th>
                  <th>{l(["الخصم", "Discount"])}</th>
                  <th>{l(["بعد الخصم", "After"])}</th>
                  <th>{l(["المرجع", "Reference"])}</th>
                </tr>
              </thead>
              <tbody>
                {discounts.map((d) => (
                  <tr key={`${d.source}-${d.id}`}>
                    <td className={styles.nowrap}>{formatAt(d.at)}</td>
                    <td>{d.user_name ?? <span className={styles.muted}>{l(["غير مسجل", "Not recorded"])}</span>}</td>
                    <td>{d.customer ?? "—"}</td>
                    <td>
                      {d.source === "session" ? l(["خصم جلسة", "Session discount"])
                        : d.source === "fnb-sale" ? l(["خصم بيع كافيه", "Café sale discount"])
                        : d.source === "room" ? l(["خصم غرفة", "Room discount"])
                        : l(["نسبة باقة محفوظة", "Saved package rate"])}
                      {d.shift_id ? <span className={styles.muted}> · {l(["ش", "shift"])}#{d.shift_id}</span> : null}
                    </td>
                    <td className={styles.num}>{d.before_amount == null ? "—" : money.format(d.before_amount)}</td>
                    <td className={styles.discountCell}>
                      {d.discount_amount != null ? money.format(d.discount_amount) : d.discount_percent != null ? `${f.number(d.discount_percent)}%` : "—"}
                      {d.manual_amount != null && d.package_amount != null ? (
                        <span className={styles.muted}>
                          {" "}
                          ({l(["يدوي", "manual"])} {money.format(d.manual_amount)} · {l(["باقة", "package"])} {money.format(d.package_amount)})
                        </span>
                      ) : null}
                    </td>
                    <td className={styles.num}>{d.after_amount == null ? "—" : money.format(d.after_amount)}</td>
                    <td>
                      {d.ref_kind === "booking" ? <Link href={`/bookings/${d.ref_id}`}>#{d.ref_id}</Link>
                        : d.ref_kind === "fnb_sale" ? <span>#{d.ref_id}</span>
                        : d.ref_kind === "reservation" ? <Link href="/meeting-rooms/calendar">#{d.ref_id}</Link>
                        : <Link href={`/customers/${d.ref_id}`}>#{d.ref_id}</Link>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <Panel
        title={l(["كل الحركات", "Every action"])}
        meta={`${log.total} ${l(["حركة", "action(s)"])}`}
      >
        {log.events.length === 0 ? (
          <div className="v2-empty">{l(["مفيش حركات مسجلة في الفترة دي.", "No recorded activity in this window."])}</div>
        ) : (
          <ol className={styles.list}>
            {log.events.map((event) => {
              const ref = refLink(event.entity_type, event.entity_id, event.booking_id);
              const rows = detailsOf(event.details);
              return (
                <li key={`${event.source}-${event.id}`} className={styles.event}>
                  <div className={styles.eventHead}>
                    <h3>
                      {actions[event.action] ? l(actions[event.action]) : event.action}
                      {event.shift_id ? <span className={styles.ref}> {l(["ش", "shift"])}#{event.shift_id}</span> : null}
                    </h3>
                    <time dateTime={new Date(event.at).toISOString()}>{formatAt(event.at)}</time>
                  </div>
                  <div className={styles.meta}>
                    {l(["الموظف", "Staff"])}: {event.user_name ?? <span className={styles.muted}>{l(["غير مسجل", "Not recorded"])}</span>}
                    {ref ? (
                      <>
                        {" · "}
                        {ref.href ? <Link href={ref.href}>{ref.label}</Link> : <span>{ref.label}</span>}
                      </>
                    ) : null}
                    {event.amount != null ? (
                      <>
                        {" · "}
                        <span className={event.amount_kind === "out" ? styles.out : styles.in} dir="ltr">
                          {event.amount_kind === "out" ? "−" : event.amount_kind === "in" ? "+" : ""}
                          {money.format(event.amount)} {f.cur}
                        </span>
                      </>
                    ) : null}
                  </div>
                  {rows.length > 0 ? (
                    <dl className={styles.details}>
                      {rows.map(([key, value]) => (
                        <div key={key} className={key === "discount_money" && event.has_discount ? styles.discount : undefined}>
                          <dt>{labelOf(key)}</dt>
                          <dd dir="auto">{show(key, value)}</dd>
                        </div>
                      ))}
                    </dl>
                  ) : null}
                </li>
              );
            })}
          </ol>
        )}
        {pages > 1 ? (
          <nav className={styles.pager} aria-label={l(["صفحات السجل", "Log pages"])}>
            {page > 1 ? <Link href={href({ page: String(page - 1) })}>{l(["السابقة", "Previous"])}</Link> : null}
            <span>{l(["صفحة", "Page"])} {page} / {pages}</span>
            {page < pages ? <Link href={href({ page: String(page + 1) })}>{l(["التالية", "Next"])}</Link> : null}
          </nav>
        ) : null}
      </Panel>
    </main>
  );
}
