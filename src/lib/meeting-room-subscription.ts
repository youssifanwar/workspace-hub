import { sql } from "drizzle-orm";

import type { db } from "@/db";
import { loadTimezone } from "@/lib/timezone";

/**
 * The monthly room subscription a customer is inside on a given day, with how
 * much of that day's allowance is left.
 *
 * The owner sets the price, the hours per day and the date range per customer,
 * so nothing here is fixed: the rows carry every figure.
 *
 * Hours beyond the daily allowance are NOT capped. The caller prices the extra
 * hours normally and shows them as their own line, so a booking is never
 * blocked once the allowance runs out.
 */
export type ActiveRoomSubscription = {
  purchaseId: number;
  name: string;
  hoursPerDay: number;
  hoursUsedOnDay: number;
  hoursLeftOnDay: number;
  startsOn: string | null;
  endsOn: string | null;
};

function roundHours(value: number): number {
  return Math.round(value * 100) / 100;
}

export async function getActiveRoomSubscription(
  executor: Pick<typeof db, "execute">,
  customerId: number,
  onDay: Date,
): Promise<ActiveRoomSubscription | null> {
  const timezone = await loadTimezone();

  const result = await executor.execute(sql`
    SELECT
      p.id,
      p.package_name_snapshot,
      p.hours_per_day,
      p.subscription_starts_on,
      p.subscription_ends_on,
      COALESCE((
        SELECT SUM(r.package_hours_used)
        FROM meeting_room_reservations r
        WHERE r.package_purchase_id = p.id
          AND r.status <> 'cancelled'
          AND (r.start_at AT TIME ZONE ${timezone})::date
            = (${onDay.toISOString()}::timestamptz AT TIME ZONE ${timezone})::date
      ), 0) AS used_on_day
    FROM customer_meeting_room_packages p
    WHERE p.customer_id = ${customerId}
      AND p.is_subscription = true
      AND p.status = 'active'
      AND p.subscription_starts_on IS NOT NULL
      AND p.subscription_ends_on IS NOT NULL
      AND p.subscription_starts_on
        <= (${onDay.toISOString()}::timestamptz AT TIME ZONE ${timezone})::date
      AND p.subscription_ends_on
        >= (${onDay.toISOString()}::timestamptz AT TIME ZONE ${timezone})::date
    ORDER BY p.subscription_starts_on DESC, p.id DESC
    LIMIT 1
  `);

  const row = (result as { rows?: Array<Record<string, unknown>> }).rows?.[0];

  if (!row) return null;

  const hoursPerDay = Number(row.hours_per_day ?? 0);
  const hoursUsedOnDay = roundHours(Number(row.used_on_day ?? 0));

  if (!Number.isFinite(hoursPerDay) || hoursPerDay <= 0) return null;

  return {
    purchaseId: Number(row.id),
    name: String(row.package_name_snapshot ?? ""),
    hoursPerDay,
    hoursUsedOnDay,
    hoursLeftOnDay: roundHours(Math.max(0, hoursPerDay - hoursUsedOnDay)),
    startsOn: row.subscription_starts_on
      ? String(row.subscription_starts_on)
      : null,
    endsOn: row.subscription_ends_on ? String(row.subscription_ends_on) : null,
  };
}
