import { sql } from "drizzle-orm";
import { db } from "@/db";

/**
 * SHIFT LOG (owner only)
 *
 * One read-only feed of everything that happened in a window of time (a shift
 * or a whole day): sessions, café items and tickets, every money movement,
 * packages, room reservations, stock edits, staff and account changes, and the
 * shift open/close/handover trail, with the person the system actually recorded
 * for each action.
 *
 * Rules this file follows:
 *  - Read only. Nothing here writes.
 *  - Only stored facts are shown. Where the schema never captured a person or a
 *    reason, the row says "not recorded"; nothing is inferred or back-filled.
 *  - Money rules, checkout, shifts, bookings and the hotspot are untouched.
 */

export const LOG_CATEGORIES = [
  "all",
  "discounts",
  "shifts",
  "sessions",
  "money",
  "orders",
  "packages",
  "rooms",
  "stock",
  "people",
] as const;
export type LogCategory = (typeof LOG_CATEGORIES)[number];

export const LOG_PAGE_SIZE = 60;

export type LogEvent = {
  source: string;
  id: number;
  at: string;
  category: string;
  action: string;
  user_id: number | null;
  user_name: string | null;
  booking_id: number | null;
  shift_id: number | null;
  amount: number | null;
  amount_kind: "in" | "out" | null;
  has_discount: boolean;
  entity_type: string | null;
  entity_id: number | null;
  details: Record<string, unknown>;
};

export type LogWindow = { from: Date; to: Date; staffId: number | null; category: LogCategory; page: number };

const AUDIT_ACTIONS = sql`(
  'shift_closed','shift_handover','booking_checkin_time_edited','product_stock_updated',
  'order_ticket_cancelled','package_voided','package_created','package_updated','package_deleted',
  'package_deactivated','user_created','user_updated','account_updated','customer_created',
  'meeting_room_reservation_checked_in','meeting_room_reservation_cancelled',
  'meeting_room_session_adjusted','meeting_room_session_checked_out'
)`;

/** Numeric audit detail as a number, only when it really is a number. */
const auditNum = (key: string) =>
  sql.raw(`case when a.details->>'${key}' ~ '^-?[0-9]+(\\.[0-9]+)?$' then (a.details->>'${key}')::numeric end`);

export async function getShiftLog(w: LogWindow): Promise<{ events: LogEvent[]; total: number }> {
  const result = await db.execute<LogEvent & { total: string }>(sql`
    with t as (select ${w.from}::timestamptz as a, ${w.to}::timestamptz as b),
    ev(source, id, at, category, action, user_id, booking_id, shift_id, amount, amount_kind, has_discount, entity_type, entity_id, details) as (
      /* ---- sessions -------------------------------------------------- */
      select 'session-in', b.id, b.checked_in_at, 'sessions', 'session_check_in', b.user_id, b.id, b.shift_id,
             null::numeric, null::text, false, 'booking', b.id,
             jsonb_strip_nulls(jsonb_build_object('customer', c.name, 'location', d.name))
        from bookings b
        join customers c on c.id = b.customer_id
        left join desks d on d.id = b.desk_id
        cross join t
       where b.checked_in_at >= t.a and b.checked_in_at < t.b
      union all
      select 'session-out', b.id, b.checked_out_at, 'sessions',
             case when b.status::text = 'closed' then 'session_checkout' else 'session_ended' end,
             null::int, b.id, b.shift_id,
             case when b.status::text = 'closed' then b.total end,
             case when b.status::text = 'closed' then 'in' end,
             (b.status::text = 'closed' and b.discount > 0), 'booking', b.id,
             jsonb_strip_nulls(jsonb_build_object(
               'customer', c.name, 'location', d.name,
               'seat_money', b.seat_charge, 'orders_money', b.orders_total,
               'discount_money', case when b.discount > 0 then b.discount end,
               'total_money', b.total, 'paid_money', b.paid_amount, 'change_money', b.change_amount,
               'method', b.payment_method::text, 'package_hours', b.subscription_hours_used,
               'opened_by', ou.full_name, 'status', b.status::text,
               'booking_kind',
                 case
                   when exists (select 1 from meeting_room_reservations r where r.booking_id = b.id)
                     or coalesce(d.type::text, '') = 'meeting_room' then 'room'
                   when b.subscription_id is not null or coalesce(b.subscription_hours_used, 0) > 0 then 'package'
                   when coalesce(b.billing_note, '') ilike '%Day Pass%' then 'day_pass'
                   else 'desk'
                 end,
               'duration_minutes',
                 case when b.checked_in_at is not null
                      then round(extract(epoch from (b.checked_out_at - b.checked_in_at)) / 60)::int end))
        from bookings b
        join customers c on c.id = b.customer_id
        left join desks d on d.id = b.desk_id
        left join users ou on ou.id = b.user_id
        cross join t
       where b.checked_out_at >= t.a and b.checked_out_at < t.b
      /* ---- café orders ------------------------------------------------ */
      union all
      select 'item', i.id, i.created_at, 'orders', 'item_added', null::int, i.booking_id, b.shift_id,
             (i.unit_price * i.quantity), null::text, false, 'booking', i.booking_id,
             jsonb_strip_nulls(jsonb_build_object('item', i.name_snapshot, 'quantity', i.quantity,
               'unit_money', i.unit_price, 'source', i.source::text, 'customer', c.name, 'note', i.item_note))
        from booking_items i
        join bookings b on b.id = i.booking_id
        left join customers c on c.id = b.customer_id
        cross join t
       where i.created_at >= t.a and i.created_at < t.b
      union all
      select 'ticket', ot.id, ot.created_at, 'orders', 'order_created', null::int, ot.booking_id, b.shift_id,
             null::numeric, null::text, false, 'order_ticket', ot.id,
             jsonb_strip_nulls(jsonb_build_object('ticket', ot.ticket_number, 'source', ot.source::text,
               'status', ot.status::text, 'customer', c.name, 'note', ot.customer_note))
        from order_tickets ot
        left join bookings b on b.id = ot.booking_id
        left join customers c on c.id = b.customer_id
        cross join t
       where ot.created_at >= t.a and ot.created_at < t.b
      /* ---- money in --------------------------------------------------- */
      union all
      select 'fnb-sale', s.id, s.created_at, 'money', 'fnb_sale', s.user_id, null::int, s.shift_id,
             s.total, 'in', (s.discount > 0), 'fnb_sale', s.id,
             jsonb_strip_nulls(jsonb_build_object('subtotal_money', s.subtotal,
               'discount_money', case when s.discount > 0 then s.discount end,
               'total_money', s.total, 'paid_money', s.paid_amount, 'change_money', s.change_amount,
               'method', s.payment_method::text, 'note', s.note))
        from fnb_sales s
        cross join t
       where s.created_at >= t.a and s.created_at < t.b
      union all
      select 'income', m.id, m.created_at, 'money', 'manual_income', m.user_id, null::int, m.shift_id,
             m.amount, 'in', false, 'income', m.id,
             jsonb_strip_nulls(jsonb_build_object('category', m.category, 'method', m.payment_method::text, 'note', m.note))
        from manual_incomes m
        cross join t
       where m.created_at >= t.a and m.created_at < t.b
      union all
      select 'expense', e.id, e.created_at, 'money', 'expense', e.user_id, null::int, e.shift_id,
             e.amount, 'out', false, 'expense', e.id,
             jsonb_strip_nulls(jsonb_build_object('category', e.category, 'method', e.payment_method::text, 'note', e.note))
        from expenses e
        cross join t
       where e.created_at >= t.a and e.created_at < t.b
      union all
      select 'bank', bt.id, bt.created_at, 'money', 'bank_movement', bt.user_id, null::int, bt.shift_id,
             bt.amount, case when bt.type::text = 'deposit' then 'out' else 'in' end, false, 'bank_transaction', bt.id,
             jsonb_strip_nulls(jsonb_build_object('type', bt.type::text, 'note', bt.note))
        from bank_transactions bt
        cross join t
       where bt.created_at >= t.a and bt.created_at < t.b
      union all
      select 'balance', cbt.id, cbt.created_at, 'money', 'balance_movement', cbt.user_id, cbt.booking_id, cbt.shift_id,
             cbt.amount,
             case when cbt.type::text in ('deposit','topup') then 'in' end, false, 'customer', cbt.customer_id,
             jsonb_strip_nulls(jsonb_build_object('type', cbt.type::text, 'balance_money', cbt.balance_after,
               'method', cbt.payment_method::text, 'customer', c.name, 'note', cbt.note))
        from customer_balance_transactions cbt
        join customers c on c.id = cbt.customer_id
        cross join t
       where cbt.created_at >= t.a and cbt.created_at < t.b
      /* ---- packages --------------------------------------------------- */
      union all
      select 'desk-package', p.id, p.purchased_at, 'packages', 'desk_package_sold', p.created_by_user_id, null::int, p.shift_id,
             p.price_snapshot, 'in', false, 'customer', p.customer_id,
             jsonb_strip_nulls(jsonb_build_object('package', p.package_name_snapshot, 'hours', p.total_hours_snapshot,
               'price_money', p.price_snapshot, 'status', p.status, 'method', p.payment_method::text, 'customer', c.name))
        from customer_subscriptions p
        join customers c on c.id = p.customer_id
        cross join t
       where p.purchased_at >= t.a and p.purchased_at < t.b
      union all
      select 'room-package', p.id, p.purchased_at, 'packages',
             case when to_jsonb(p) ->> 'is_subscription' = 'true' then 'room_subscription_sold' else 'room_package_sold' end,
             p.created_by_user_id, null::int, p.shift_id, p.price_snapshot, 'in',
             (p.discount_percent_snapshot > 0), 'customer', p.customer_id,
             jsonb_strip_nulls(jsonb_build_object('package', p.package_name_snapshot, 'hours', p.total_hours_snapshot,
               'price_money', p.price_snapshot, 'percent', case when p.discount_percent_snapshot > 0 then p.discount_percent_snapshot end,
               'status', p.status, 'method', p.payment_method::text, 'customer', c.name,
               'hours_per_day', to_jsonb(p) -> 'hours_per_day', 'from_day', to_jsonb(p) -> 'subscription_starts_on',
               'until_day', to_jsonb(p) -> 'subscription_ends_on'))
        from customer_meeting_room_packages p
        join customers c on c.id = p.customer_id
        cross join t
       where p.purchased_at >= t.a and p.purchased_at < t.b
      union all
      select 'desk-hours', l.id, l.created_at, 'packages', 'package_hours_movement', l.user_id, l.booking_id, null::int,
             null::numeric, null::text, false, 'customer', p.customer_id,
             jsonb_strip_nulls(jsonb_build_object('package', p.package_name_snapshot, 'type', l.entry_type::text,
               'hours_change', l.hours_delta, 'note', l.reason))
        from subscription_usage_ledger l
        join customer_subscriptions p on p.id = l.subscription_id
        cross join t
       where l.created_at >= t.a and l.created_at < t.b and l.entry_type::text <> 'purchase'
      union all
      select 'room-hours', l.id, l.created_at, 'packages', 'package_hours_movement', l.user_id, r.booking_id, null::int,
             null::numeric, null::text, false, 'customer', p.customer_id,
             jsonb_strip_nulls(jsonb_build_object('package', p.package_name_snapshot, 'type', l.entry_type::text,
               'hours_change', l.hours_delta, 'note', l.reason))
        from meeting_room_package_usage_ledger l
        join customer_meeting_room_packages p on p.id = l.package_purchase_id
        left join meeting_room_reservations r on r.id = l.reservation_id
        cross join t
       where l.created_at >= t.a and l.created_at < t.b and l.entry_type::text <> 'purchase'
      /* ---- meeting rooms ---------------------------------------------- */
      union all
      select 'room', r.id, r.created_at, 'rooms', 'room_reserved', r.user_id, r.booking_id, null::int,
             case when r.booking_id is null then r.total_amount end, null::text,
             (r.booking_id is null and r.discount_amount > 0), 'reservation', r.id,
             jsonb_strip_nulls(jsonb_build_object('room', d.name, 'customer', c.name,
               'starts_at', r.start_at, 'ends_at', r.end_at, 'people', r.attendee_count, 'status', r.status::text,
               'room_total_money', case when r.booking_id is null then r.total_amount end,
               'room_discount_money', case when r.booking_id is null and r.discount_amount > 0 then r.discount_amount end))
        from meeting_room_reservations r
        left join desks d on d.id = r.desk_id
        left join customers c on c.id = r.customer_id
        cross join t
       where r.created_at >= t.a and r.created_at < t.b
      /* ---- shifts ------------------------------------------------------ */
      union all
      select 'shift-open', s.id, s.opened_at, 'shifts', 'shift_opened', s.user_id, null::int, s.id,
             null::numeric, null::text, false, 'shift', s.id,
             jsonb_strip_nulls(jsonb_build_object('opening_cash', s.opening_cash, 'note', s.note))
        from shifts s
        cross join t
       where s.opened_at >= t.a and s.opened_at < t.b
         and not exists (select 1 from audit_logs x
                          where x.action = 'shift_handover'
                            and x.details->>'newShiftId' ~ '^[0-9]+$'
                            and (x.details->>'newShiftId')::int = s.id)
      /* ---- audited actions -------------------------------------------- */
      union all
      select 'audit', a.id, a.created_at,
             case
               when a.action in ('shift_closed','shift_handover') then 'shifts'
               when a.action = 'product_stock_updated' then 'stock'
               when a.action = 'order_ticket_cancelled' then 'orders'
               when a.action like 'meeting_room%' then 'rooms'
               when a.action like 'package_%' then 'packages'
               when a.action = 'booking_checkin_time_edited' then 'sessions'
               else 'people'
             end,
             a.action, a.user_id,
             case when a.entity_type = 'booking' then a.entity_id
                  when a.entity_type = 'meeting_room_reservation' then
                    (select r.booking_id from meeting_room_reservations r where r.id = a.entity_id)
             end,
             case when a.details->>'shiftId' ~ '^[0-9]+$' then (a.details->>'shiftId')::int
                  when a.action = 'shift_handover' and a.details->>'newShiftId' ~ '^[0-9]+$' then (a.details->>'newShiftId')::int
                  when a.entity_type = 'shift' then a.entity_id
             end,
             ${auditNum("grandTotal")}, 'in',
             (a.action in ('meeting_room_session_checked_out','meeting_room_session_adjusted')
              and coalesce(${auditNum("discountAmount")}, ${auditNum("totalDiscountAmount")}, 0) > 0),
             a.entity_type, a.entity_id, a.details
        from audit_logs a
        cross join t
       where a.created_at >= t.a and a.created_at < t.b
         and a.action in ${AUDIT_ACTIONS}
    )
    select e.source, e.id, e.at, e.category, e.action, e.user_id, u.full_name as user_name,
           e.booking_id, e.shift_id, e.amount, e.amount_kind, e.has_discount,
           e.entity_type, e.entity_id, e.details, count(*) over () as total
      from ev e
      left join users u on u.id = e.user_id
     where (
             ${w.category}::text = 'all'
             or (${w.category}::text = 'discounts' and e.has_discount)
             or e.category = ${w.category}::text
           )
       and (${w.staffId}::int is null or e.user_id = ${w.staffId}::int)
     order by e.at desc, e.source, e.id desc
     limit ${LOG_PAGE_SIZE} offset ${(w.page - 1) * LOG_PAGE_SIZE}
  `);

  const rows = result.rows ?? [];
  return {
    events: rows.map((row) => ({
      ...row,
      amount: row.amount == null ? null : Number(row.amount),
      has_discount: Boolean(row.has_discount),
    })),
    total: rows.length ? Number((rows[0] as unknown as { total: string }).total) : 0,
  };
}

export type LogSummary = {
  sessions: number;
  fnb: number;
  manual: number;
  packages: number;
  room_packages: number;
  expenses: number;
  discount_total: number;
  discount_count: number;
  top_discount: number;
  staff_count: number;
};

export async function getShiftLogSummary(from: Date, to: Date): Promise<LogSummary> {
  const result = await db.execute<LogSummary>(sql`
    select
      (select coalesce(sum(total),0) from bookings
        where status::text = 'closed' and checked_out_at >= ${from} and checked_out_at < ${to}) as sessions,
      (select coalesce(sum(total),0) from fnb_sales
        where created_at >= ${from} and created_at < ${to}) as fnb,
      (select coalesce(sum(amount),0) from manual_incomes
        where created_at >= ${from} and created_at < ${to}) as manual,
      (select coalesce(sum(price_snapshot),0) from customer_subscriptions
        where status <> 'cancelled' and purchased_at >= ${from} and purchased_at < ${to}) as packages,
      (select coalesce(sum(price_snapshot),0) from customer_meeting_room_packages
        where status <> 'cancelled' and purchased_at >= ${from} and purchased_at < ${to}) as room_packages,
      (select coalesce(sum(amount),0) from expenses
        where created_at >= ${from} and created_at < ${to}) as expenses,
      (select coalesce(sum(d),0) from (
          select discount as d from bookings
            where status::text = 'closed' and discount > 0
              and checked_out_at >= ${from} and checked_out_at < ${to}
          union all
          select discount from fnb_sales
            where discount > 0 and created_at >= ${from} and created_at < ${to}
          union all
          select discount_amount from meeting_room_reservations
            where booking_id is null and discount_amount > 0
              and created_at >= ${from} and created_at < ${to}
       ) x) as discount_total,
      (select count(*) from (
          select 1 from bookings
            where status::text = 'closed' and discount > 0
              and checked_out_at >= ${from} and checked_out_at < ${to}
          union all
          select 1 from fnb_sales
            where discount > 0 and created_at >= ${from} and created_at < ${to}
          union all
          select 1 from meeting_room_reservations
            where booking_id is null and discount_amount > 0
              and created_at >= ${from} and created_at < ${to}
       ) x) as discount_count,
      (select coalesce(max(d),0) from (
          select discount as d from bookings
            where status::text = 'closed' and discount > 0
              and checked_out_at >= ${from} and checked_out_at < ${to}
          union all
          select discount from fnb_sales
            where discount > 0 and created_at >= ${from} and created_at < ${to}
          union all
          select discount_amount from meeting_room_reservations
            where booking_id is null and discount_amount > 0
              and created_at >= ${from} and created_at < ${to}
       ) x) as top_discount,
      (select count(distinct user_id) from (
          select user_id from fnb_sales where created_at >= ${from} and created_at < ${to}
          union all select user_id from manual_incomes where created_at >= ${from} and created_at < ${to}
          union all select user_id from expenses where created_at >= ${from} and created_at < ${to}
          union all select user_id from bank_transactions where created_at >= ${from} and created_at < ${to}
          union all select created_by_user_id from customer_subscriptions where purchased_at >= ${from} and purchased_at < ${to}
          union all select created_by_user_id from customer_meeting_room_packages where purchased_at >= ${from} and purchased_at < ${to}
          union all select user_id from audit_logs where created_at >= ${from} and created_at < ${to}
       ) x) as staff_count
  `);
  const row = (result.rows?.[0] ?? {}) as Record<string, unknown>;
  const n = (v: unknown) => {
    const parsed = typeof v === "number" ? v : Number.parseFloat(String(v ?? "0"));
    return Number.isFinite(parsed) ? parsed : 0;
  };
  return {
    sessions: n(row.sessions),
    fnb: n(row.fnb),
    manual: n(row.manual),
    packages: n(row.packages),
    room_packages: n(row.room_packages),
    expenses: n(row.expenses),
    discount_total: n(row.discount_total),
    discount_count: n(row.discount_count),
    top_discount: n(row.top_discount),
    staff_count: n(row.staff_count),
  };
}

export type DiscountRow = {
  source: string;
  id: number;
  at: string;
  user_name: string | null;
  shift_id: number | null;
  customer: string | null;
  before_amount: number | null;
  discount_amount: number | null;
  discount_percent: number | null;
  after_amount: number | null;
  booking_id: number | null;
  manual_amount: number | null;
  package_amount: number | null;
  ref_kind: string;
  ref_id: number;
};

/** Every discount the system actually stored in the window, with its numbers. */
export async function getShiftLogDiscounts(from: Date, to: Date, staffId: number | null): Promise<DiscountRow[]> {
  const result = await db.execute<DiscountRow>(sql`
    select source, id, at, user_name, shift_id, customer, before_amount, discount_amount,
           discount_percent, after_amount, booking_id, manual_amount, package_amount, ref_kind, ref_id
      from (
        /* session discounts, with the room checkout's manual/package split when stored */
        select 'session'::text as source, b.id, b.checked_out_at as at, u.full_name as user_name,
               b.shift_id, c.name as customer,
               (coalesce(b.seat_charge,0) + coalesce(b.orders_total,0)) as before_amount,
               b.discount as discount_amount, null::numeric as discount_percent,
               b.total as after_amount, b.id as booking_id,
               case when a.details->>'manualDiscountAmount' ~ '^-?[0-9]+(\\.[0-9]+)?$'
                    then (a.details->>'manualDiscountAmount')::numeric end as manual_amount,
               case when a.details->>'packageDiscountAmount' ~ '^-?[0-9]+(\\.[0-9]+)?$'
                    then (a.details->>'packageDiscountAmount')::numeric end as package_amount,
               'booking'::text as ref_kind, b.id as ref_id, b.user_id
          from bookings b
          join customers c on c.id = b.customer_id
          left join users u on u.id = b.user_id
          left join lateral (
            select details from audit_logs
             where action = 'meeting_room_session_checked_out'
               and details->>'bookingId' ~ '^[0-9]+$'
               and (details->>'bookingId')::int = b.id
             order by created_at desc, id desc limit 1
          ) a on true
         where b.status::text = 'closed' and b.discount > 0
           and b.checked_out_at >= ${from} and b.checked_out_at < ${to}
        union all
        /* direct café sale discounts */
        select 'fnb-sale', s.id, s.created_at, u.full_name, s.shift_id, null,
               s.subtotal, s.discount, null::numeric, s.total, null::int, null::numeric, null::numeric,
               'fnb_sale', s.id, s.user_id
          from fnb_sales s left join users u on u.id = s.user_id
         where s.discount > 0 and s.created_at >= ${from} and s.created_at < ${to}
        union all
        /* walk-in room discounts (room sessions charged on a session are in the session row above) */
        select 'room', r.id, r.updated_at, u.full_name, null::int, c.name,
               r.subtotal_amount, r.discount_amount, null::numeric, r.total_amount, r.booking_id,
               null::numeric, null::numeric, 'reservation', r.id, r.user_id
          from meeting_room_reservations r
          left join customers c on c.id = r.customer_id
          left join users u on u.id = r.user_id
         where r.booking_id is null and r.discount_amount > 0
           and r.created_at >= ${from} and r.created_at < ${to}
        union all
        /* room package / subscription: the saved discount rate, not a stored amount */
        select 'room-package', p.id, p.purchased_at, u.full_name, p.shift_id, c.name,
               null::numeric, null::numeric, p.discount_percent_snapshot, p.price_snapshot, null::int,
               null::numeric, null::numeric, 'customer', p.customer_id, p.created_by_user_id
          from customer_meeting_room_packages p
          join customers c on c.id = p.customer_id
          left join users u on u.id = p.created_by_user_id
         where p.discount_percent_snapshot > 0
           and p.purchased_at >= ${from} and p.purchased_at < ${to}
      ) d
     where (${staffId}::int is null or d.user_id = ${staffId}::int)
     order by d.at desc, d.source, d.id desc
     limit 200
  `);
  const n = (v: unknown) => {
    if (v == null) return null;
    const parsed = typeof v === "number" ? v : Number.parseFloat(String(v));
    return Number.isFinite(parsed) ? parsed : null;
  };
  return (result.rows ?? []).map((row) => ({
    ...row,
    before_amount: n(row.before_amount),
    discount_amount: n(row.discount_amount),
    discount_percent: n(row.discount_percent),
    after_amount: n(row.after_amount),
    manual_amount: n(row.manual_amount),
    package_amount: n(row.package_amount),
  }));
}

/** The day (in the workspace timezone) the log is showing, and its bounds. */
export async function resolveDay(day: string | null, tz: string) {
  const result = await db.execute<{ today: string; start: Date; end: Date }>(sql`
    select to_char(now() at time zone ${tz}, 'YYYY-MM-DD') as today,
           (coalesce(${day}::date, (now() at time zone ${tz})::date)::timestamp at time zone ${tz}) as start,
           ((coalesce(${day}::date, (now() at time zone ${tz})::date) + 1)::timestamp at time zone ${tz}) as end
  `);
  const row = result.rows?.[0];
  if (!row) throw new Error("Could not resolve the day");
  return { today: String(row.today), start: new Date(row.start), end: new Date(row.end) };
}
