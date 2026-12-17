import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { customers } from "@/db/schema";
import { getCurrentUser, isOwner } from "@/lib/auth";
import { getCustomerHistory, HISTORY_FILTERS, type HistoryFilter } from "@/lib/customer-history";
import { getLang } from "@/lib/i18n";
import { makeFmt } from "@/lib/i18n-shared";
import { activeTimeZone, loadTimezone } from "@/lib/timezone";
import { PageBar, Panel } from "../../../_components/ui";
import styles from "./history.module.css";

export const dynamic = "force-dynamic";

type Labels = Record<string, [ar: string, en: string]>;
const filters: Record<HistoryFilter, [string, string]> = {
  all: ["الكل", "All activity"], profile: ["التسجيل", "Registration"],
  visits: ["الزيارات والحجوزات", "Visits & bookings"], discounts: ["الخصومات المطبقة", "Applied discounts"],
  money: ["الرصيد والمديونية", "Balance & debt"], packages: ["الباقات", "Packages"], orders: ["طلبات الكافيه", "Café orders"],
};
const actions: Labels = {
  registered: ["تسجيل العميل", "Customer registered"], check_in: ["دخول جلسة", "Session check-in"],
  checkout: ["إقفال حساب الجلسة", "Session checkout"], visit_ended: ["إنهاء الجلسة", "Session ended"],
  room_reserved: ["حجز غرفة", "Room reservation"], balance_movement: ["حركة على حساب العميل", "Account movement"],
  desk_package_bought: ["شراء باقة مساحة", "Desk package purchased"], room_package_bought: ["شراء باقة غرف", "Room package purchased"],
  room_subscription_bought: ["شراء اشتراك غرف شهري", "Monthly room subscription purchased"],
  package_hours_movement: ["حركة ساعات باقة", "Package hours movement"], item_added: ["صنف على حساب الجلسة", "Item added to session"],
  booking_checkin_time_edited: ["تعديل وقت الدخول", "Check-in time changed"],
  meeting_room_reservation_cancelled: ["إلغاء حجز غرفة", "Room reservation cancelled"],
  meeting_room_session_adjusted: ["تعديل جلسة غرفة", "Room session adjusted"],
  package_voided: ["إلغاء باقة", "Package voided"],
  meeting_room_subscription_renewed: ["تجديد اشتراك غرف", "Room subscription renewed"],
  order_ticket_cancelled: ["إلغاء طلب", "Order cancelled"],
};
const fields: Labels = {
  with_package: ["تسجيل مع باقة", "Registered with a package"], location: ["المكان", "Location"], shift: ["الشيفت", "Shift"],
  status: ["الحالة المسجلة", "Recorded status"], seat_money: ["سعر الجلسة", "Session charge"], orders_money: ["الكافيه", "Café charges"],
  discount_money: ["إجمالي الخصم", "Total discount"], total_money: ["الإجمالي بعد الخصم", "Total after discount"],
  paid_money: ["المدفوع المسجل", "Recorded amount paid"], change_money: ["الباقي للعميل", "Change returned"], method: ["طريقة الدفع", "Payment method"],
  package_hours: ["ساعات من الباقة", "Package hours used"], manual_discount_money: ["خصم يدوي", "Manual discount"],
  package_discount_money: ["خصم الباقة", "Package discount"], starts_at: ["بداية الحجز", "Reservation starts"], ends_at: ["نهاية الحجز", "Reservation ends"],
  people: ["عدد الأشخاص", "Attendees"], room_total_money: ["إجمالي الحجز المسجل", "Recorded reservation total"],
  room_discount_money: ["خصم الحجز المسجل", "Recorded reservation discount"], type: ["نوع الحركة", "Movement type"],
  movement_money: ["قيمة الحركة", "Movement amount"], balance_money: ["الرصيد بعدها", "Balance after"], note: ["ملاحظة", "Note"],
  package: ["الباقة", "Package"], hours: ["ساعات الباقة", "Package hours"], price_money: ["السعر المسجل", "Recorded price"],
  package_rate_percent: ["نسبة خصم الباقة المحفوظة", "Saved package discount rate"], hours_per_day: ["ساعات يومياً", "Hours per day"],
  from_day: ["من يوم", "Starts on"], until_day: ["لحد يوم", "Ends on"], hours_change: ["تغيّر الساعات", "Hours change"],
  item: ["الصنف", "Item"], quantity: ["الكمية", "Quantity"], unit_money: ["سعر الوحدة", "Unit price"], source: ["المصدر", "Source"],
  previous_at: ["الوقت قبل التعديل", "Previous time"], next_at: ["الوقت بعد التعديل", "Revised time"], reason: ["السبب", "Reason"],
  previous_hours: ["الساعات قبل التعديل", "Previous hours"], new_hours: ["الساعات بعد التعديل", "Revised hours"],
  previous_people: ["الأشخاص قبل التعديل", "Previous headcount"], new_people: ["الأشخاص بعد التعديل", "Revised headcount"], refund: ["مسار الاسترداد المسجل", "Recorded refund route"],
};
const values: Labels = {
  deposit: ["شحن رصيد", "Top-up"], topup: ["شحن رصيد", "Top-up"], on_account: ["على الحساب", "Added to debt"],
  payment: ["دفع من الرصيد", "Paid from balance"], spend: ["دفع من الرصيد", "Paid from balance"], charge: ["خصم من الرصيد", "Balance charge"],
  adjustment: ["تعديل يدوي", "Manual adjustment"], adjust: ["تعديل يدوي", "Manual adjustment"], refund: ["استرداد", "Refund"],
  active: ["نشطة", "Active"], closed: ["مقفولة", "Closed"], cancelled: ["ملغية", "Cancelled"], expired: ["منتهية", "Expired"],
  exhausted: ["الساعات خلصت", "Hours exhausted"], no_show: ["لم يحضر", "No show"], confirmed: ["مؤكد", "Confirmed"],
  staff: ["موظف", "Staff"], qr: ["طلب QR", "QR order"], usage: ["استخدام ساعات", "Hours used"], consume: ["استخدام ساعات", "Hours used"],
  balance: ["رصيد العميل", "Customer balance"], expense: ["مصروف", "Expense"], none: ["غير مسجل كحركة مستقلة", "No separate refund recorded"],
};

export default async function CustomerHistoryPage({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ filter?: string | string[]; page?: string | string[] }>;
}) {
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  if (!isOwner(user)) notFound();
  const { id } = await params;
  const customerId = Number(id);
  if (!Number.isInteger(customerId) || customerId <= 0 || customerId > 2_147_483_647) notFound();
  const search = await searchParams;
  const filter = HISTORY_FILTERS.find((key) => key === search.filter) ?? "all";
  const requestedPage = typeof search.page === "string" ? Number(search.page) : 1;
  const page = Number.isSafeInteger(requestedPage) && requestedPage >= 1 && requestedPage <= 53_687_091 ? requestedPage : 1;
  const [customer] = await db.select({ name: customers.name, registered: customers.createdAt })
    .from(customers).where(eq(customers.id, customerId)).limit(1);
  if (!customer) notFound();
  const [lang, history] = await Promise.all([getLang(), getCustomerHistory(customerId, filter, page), loadTimezone()]);
  const f = makeFmt(lang);
  const l = ([ar, en]: [string, string]) => f.en ? en : ar;
  const dateTime = new Intl.DateTimeFormat(f.en ? "en-GB" : "ar-EG-u-nu-latn", {
    year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", timeZone: activeTimeZone(),
  });
  const formatAt = (value: string | Date) => {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : dateTime.format(date);
  };
  const money = new Intl.NumberFormat(f.en ? "en-GB" : "ar-EG-u-nu-latn", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const href = (category: HistoryFilter, targetPage = 1) => `/customers/${customerId}/history?filter=${category}&page=${targetPage}`;
  const show = (key: string, value: string | number | boolean) => {
    if (key.endsWith("_money") && Number.isFinite(Number(value))) return `${money.format(Number(value))} ${f.cur}`;
    if (key.endsWith("_at")) return formatAt(String(value));
    if (key.endsWith("_percent")) return `${f.number(Number(value))}%`;
    if (key === "method") return f.pay(String(value));
    if (key === "shift") return `#${value}`;
    if (typeof value === "boolean") return value ? l(["نعم", "Yes"]) : l(["لا", "No"]);
    if (["status", "type", "source", "refund"].includes(key)) return values[String(value)] ? l(values[String(value)]) : String(value);
    return String(value);
  };

  return (
    <main className={styles.history}>
      <PageBar title={`${l(["سجل العميل", "Customer history"])}: ${customer.name}`}
        crumb={<Link href={`/customers/${customerId}`}>{l(["تفاصيل العميل", "Customer details"])}</Link>}
        description={`${l(["تاريخ التسجيل", "Registered"])}: ${formatAt(customer.registered)}`} />
      <p className={styles.notice}>{l([
        "ده سجل الحركات المرتبطة بالعميل زي ما السيستم حفظها. لو اسم الموظف أو سبب الخصم مش متسجل، مش بنخمن. مبيعات الكافيه من غير عميل والفترات القديمة غير المسجلة مش هتظهر هنا.",
        "This shows activity saved against this customer. Missing staff names and discount reasons are not inferred. Unlinked counter sales and activity never recorded by the system are not included.",
      ])}</p>
      <nav className={styles.filters} aria-label={l(["فلترة السجل", "Filter history"])}>
        {HISTORY_FILTERS.map((key) => <Link key={key} href={href(key)} aria-current={filter === key ? "page" : undefined} scroll={false}>{l(filters[key])}</Link>)}
      </nav>
      <Panel title={l(filters[filter])}>
        {!history.events.length && <div className="v2-empty">{l(["مفيش حركات مسجلة في الصفحة دي.", "No recorded activity on this page."])}</div>}
        <ol className={styles.list}>
          {history.events.map((event) => (
            <li className={styles.event} key={`${event.source}-${event.id}`}>
              <div className={styles.eventHead}>
                <h3>{actions[event.action] ? l(actions[event.action]) : l(filters[event.category])} <span className={styles.ref}>#{event.id}</span></h3>
                <time dateTime={new Date(event.at).toISOString()}>{formatAt(event.at)}</time>
              </div>
              <div className={styles.meta}>
                {l(["الموظف", "Staff"])}: {event.user_name ?? l(["غير مسجل", "Not recorded"])}
                {event.booking_id && <> · <Link href={`/bookings/${event.booking_id}`}>{l(["جلسة", "Session"])} #{event.booking_id}</Link></>}
              </div>
              <dl className={styles.details}>
                {Object.entries(event.details).filter(([key, value]) => fields[key] && value !== null && value !== "").map(([key, value]) => (
                  <div key={key} className={key === "discount_money" && event.has_discount ? styles.discount : undefined}>
                    <dt>{l(fields[key])}</dt><dd dir="auto">{show(key, value!)}</dd>
                  </div>
                ))}
              </dl>
            </li>
          ))}
        </ol>
        {(page > 1 || history.hasMore) && <nav className={styles.pager} aria-label={l(["صفحات السجل", "History pages"])}>
          {page > 1 && <Link href={href(filter, page - 1)}>{l(["السابقة", "Previous"])}</Link>}
          <span>{l(["صفحة", "Page"])} {page}</span>
          {history.hasMore && <Link href={href(filter, page + 1)}>{l(["التالية", "Next"])}</Link>}
        </nav>}
      </Panel>
    </main>
  );
}
