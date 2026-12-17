import { sql } from "drizzle-orm";
import { db } from "@/db";

export const HISTORY_PAGE_SIZE = 40;
export const HISTORY_FILTERS = ["all", "profile", "visits", "discounts", "money", "packages", "orders"] as const;
export type HistoryFilter = (typeof HISTORY_FILTERS)[number];

type Detail = string | number | boolean | null;
export type HistoryEvent = {
  source: string;
  id: number;
  at: Date;
  category: Exclude<HistoryFilter, "all" | "discounts">;
  action: string;
  user_name: string | null;
  booking_id: number | null;
  has_discount: boolean;
  details: Record<string, Detail>;
};

/** Display stored facts only. Do not estimate, allocate or reconcile historic charges here. */
export async function getCustomerHistory(customerId: number, filter: HistoryFilter, page: number) {
  const result = await db.execute<HistoryEvent>(sql`
    with visits as (
      select * from bookings where customer_id = ${customerId}
    ), rooms as (
      select * from meeting_room_reservations where customer_id = ${customerId}
    ), desk_pkgs as (
      select * from customer_subscriptions where customer_id = ${customerId}
    ), room_pkgs as (
      select * from customer_meeting_room_packages where customer_id = ${customerId}
    ), events(source, id, at, category, action, staff_id, booking_id, has_discount, details) as (
      select 'customer', c.id, c.created_at, 'profile', 'registered', a.user_id, null::int,
             false, jsonb_build_object('with_package', a.details -> 'createdWithPackage')
        from customers c
        left join lateral (
          select user_id, details from audit_logs
           where entity_type = 'customer' and entity_id = c.id and action = 'customer_created'
           order by created_at, id limit 1
        ) a on true
       where c.id = ${customerId}
      union all
      select 'visit-in', b.id, b.checked_in_at, 'visits', 'check_in', b.user_id, b.id,
             false, jsonb_build_object('location', d.name, 'shift', b.shift_id)
        from visits b left join desks d on d.id = b.desk_id
      union all
      select 'visit-out', b.id, b.checked_out_at, 'visits',
             case when b.status::text = 'closed' then 'checkout' else 'visit_ended' end,
             checkout.user_id, b.id, b.status::text = 'closed' and b.discount > 0,
             jsonb_build_object('location', d.name, 'status', b.status, 'seat_money', b.seat_charge,
               'orders_money', b.orders_total, 'discount_money', b.discount, 'total_money', b.total,
               'paid_money', b.paid_amount, 'change_money', b.change_amount, 'method', b.payment_method,
               'package_hours', b.subscription_hours_used, 'manual_discount_money', checkout.details -> 'manualDiscountAmount',
               'package_discount_money', checkout.details -> 'packageDiscountAmount')
        from visits b left join desks d on d.id = b.desk_id
        left join lateral (
          select a.user_id, a.details from rooms r join audit_logs a
            on a.entity_type = 'meeting_room_reservation' and a.entity_id = r.id
           and a.action = 'meeting_room_session_checked_out'
           where r.booking_id = b.id order by a.created_at desc, a.id desc limit 1
        ) checkout on true
       where b.checked_out_at is not null
      union all
      select 'room', r.id, r.created_at, 'visits', 'room_reserved', r.user_id, r.booking_id,
             r.booking_id is null and r.status not in ('cancelled', 'no_show') and r.discount_amount > 0,
             jsonb_build_object('location', d.name, 'starts_at', r.start_at, 'ends_at', r.end_at,
               'status', r.status, 'people', r.attendee_count,
               'room_total_money', case when r.booking_id is null then r.total_amount end,
               'room_discount_money', case when r.booking_id is null then r.discount_amount end)
        from rooms r left join desks d on d.id = r.desk_id
      union all
      select 'money', t.id, t.created_at, 'money', 'balance_movement', t.user_id, b.id,
             false, jsonb_build_object('type', t.type, 'movement_money', t.amount,
               'balance_money', t.balance_after, 'method', t.payment_method,
               'note', t.note, 'shift', t.shift_id)
        from customer_balance_transactions t left join visits b on b.id = t.booking_id
       where t.customer_id = ${customerId}
      union all
      select 'desk-package', p.id, p.purchased_at, 'packages', 'desk_package_bought', p.created_by_user_id, null,
             false, jsonb_build_object('package', p.package_name_snapshot, 'hours', p.total_hours_snapshot,
               'price_money', p.price_snapshot, 'status', p.status,
               'method', p.payment_method, 'shift', p.shift_id)
        from desk_pkgs p
      union all
      select 'room-package', p.id, p.purchased_at, 'packages',
             case when to_jsonb(p) ->> 'is_subscription' = 'true' then 'room_subscription_bought' else 'room_package_bought' end,
             p.created_by_user_id, null, false,
             jsonb_build_object('package', p.package_name_snapshot, 'hours', p.total_hours_snapshot,
               'price_money', p.price_snapshot, 'package_rate_percent', p.discount_percent_snapshot,
               'status', p.status, 'method', p.payment_method, 'shift', p.shift_id,
               'hours_per_day', to_jsonb(p) -> 'hours_per_day', 'from_day', to_jsonb(p) -> 'subscription_starts_on',
               'until_day', to_jsonb(p) -> 'subscription_ends_on')
        from room_pkgs p
      union all
      select 'desk-hours', l.id, l.created_at, 'packages', 'package_hours_movement', l.user_id, b.id,
             false, jsonb_build_object('package', p.package_name_snapshot, 'type', l.entry_type,
               'hours_change', l.hours_delta, 'note', l.reason)
        from desk_pkgs p join subscription_usage_ledger l on l.subscription_id = p.id
        left join visits b on b.id = l.booking_id where l.entry_type <> 'purchase'
      union all
      select 'room-hours', l.id, l.created_at, 'packages', 'package_hours_movement', l.user_id, r.booking_id,
             false, jsonb_build_object('package', p.package_name_snapshot, 'type', l.entry_type,
               'hours_change', l.hours_delta, 'note', l.reason)
        from room_pkgs p join meeting_room_package_usage_ledger l on l.package_purchase_id = p.id
        left join rooms r on r.id = l.reservation_id where l.entry_type::text <> 'purchase'
      union all
      select 'item', i.id, i.created_at, 'orders', 'item_added', null, b.id, false,
             jsonb_build_object('item', i.name_snapshot, 'quantity', i.quantity, 'unit_money', i.unit_price,
               'source', i.source, 'note', i.item_note)
        from visits b join booking_items i on i.booking_id = b.id
      union all
      select 'visit-audit', a.id, a.created_at, 'visits', a.action, a.user_id, b.id, false,
             jsonb_build_object('previous_at', a.details -> 'previous', 'next_at', a.details -> 'next', 'shift', a.details -> 'shiftId')
        from visits b join audit_logs a on a.entity_type = 'booking' and a.entity_id = b.id
       where a.action = 'booking_checkin_time_edited'
      union all
      select 'room-audit', a.id, a.created_at, 'visits', a.action, a.user_id, r.booking_id, false,
             jsonb_build_object('reason', a.details -> 'reason', 'previous_hours', a.details -> 'previousDurationHours',
               'new_hours', a.details -> 'newDurationHours', 'previous_people', a.details -> 'previousAttendeeCount',
               'new_people', a.details -> 'newAttendeeCount', 'room_discount_money', a.details -> 'discountAmount')
        from rooms r join audit_logs a on a.entity_type = 'meeting_room_reservation' and a.entity_id = r.id
       where a.action in ('meeting_room_reservation_cancelled', 'meeting_room_session_adjusted')
      union all
      select 'package-audit', a.id, a.created_at, 'packages', a.action, a.user_id, null, false,
             jsonb_build_object('reason', a.details -> 'reason', 'method', a.details -> 'paymentMethod',
               'price_money', a.details -> 'price', 'shift', a.details -> 'shiftId', 'refund', a.details -> 'refund')
        from audit_logs a
       where (a.action = 'package_voided' and (
              (a.entity_type = 'customer_subscription' and a.entity_id in (select id from desk_pkgs))
              or (a.entity_type = 'meeting_room_package' and a.entity_id in (select id from room_pkgs))))
          or (a.action = 'meeting_room_subscription_renewed' and a.entity_type = 'customer_meeting_room_package'
              and a.entity_id in (select id from room_pkgs))
      union all
      select 'order-audit', a.id, a.created_at, 'orders', a.action, a.user_id, b.id, false,
             jsonb_build_object('reason', a.details -> 'reason')
        from visits b join order_tickets t on t.booking_id = b.id
        join audit_logs a on a.entity_type = 'order_ticket' and a.entity_id = t.id
       where a.action = 'order_ticket_cancelled'
    )
    select e.source, e.id, e.at, e.category, e.action, u.full_name as user_name,
           e.booking_id, e.has_discount, e.details
      from events e left join users u on u.id = e.staff_id
     where ${filter} = 'all' or (${filter} = 'discounts' and e.has_discount) or e.category = ${filter}
     order by e.at desc, e.source desc, e.id desc
     limit ${HISTORY_PAGE_SIZE + 1} offset ${(page - 1) * HISTORY_PAGE_SIZE}
  `);
  return { events: result.rows.slice(0, HISTORY_PAGE_SIZE), hasMore: result.rows.length > HISTORY_PAGE_SIZE };
}
