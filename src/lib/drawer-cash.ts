import { sql } from "drizzle-orm";

import type { db } from "@/db";

/**
 * Cash expected in the drawer right now for one shift. Same formula the
 * "My shift" page uses: opening cash + cash revenue (sessions, direct F&B,
 * packages, manual income) + cash balance top-ups - cash expenses.
 * Read-only; used only for warnings.
 *
 * The bank is the shop's account, not the drawer. Bank deposits and
 * withdrawals are their own ledger and never move this number, otherwise
 * banking a shift's takings would show the drawer as short by that amount.
 *
 * A session paid partly from the customer's balance only puts the remainder
 * in the drawer, so the balance part is subtracted from cash sessions.
 */
export async function getExpectedDrawerCash(
  executor: Pick<typeof db, "execute">,
  shiftId: number,
  openingCash: number,
): Promise<number> {
  const result = await executor.execute(sql`
    SELECT
      (
        SELECT COALESCE(SUM(
          total - COALESCE((
            SELECT -SUM(t.amount) FROM customer_balance_transactions t
            WHERE t.booking_id = bookings.id AND t.type = 'payment'
          ), 0)
        ), 0) FROM bookings
        WHERE shift_id = ${shiftId} AND status = 'closed' AND payment_method = 'cash'
      ) + (
        SELECT COALESCE(SUM(total), 0) FROM fnb_sales
        WHERE shift_id = ${shiftId} AND payment_method = 'cash'
      ) + (
        SELECT COALESCE(SUM(price_snapshot), 0) FROM customer_subscriptions
        WHERE shift_id = ${shiftId} AND status <> 'cancelled' AND payment_method = 'cash'
      ) + (
        SELECT COALESCE(SUM(price_snapshot), 0) FROM customer_meeting_room_packages
        WHERE shift_id = ${shiftId} AND status <> 'cancelled' AND payment_method = 'cash'
      ) + (
        SELECT COALESCE(SUM(amount), 0) FROM manual_incomes
        WHERE shift_id = ${shiftId} AND payment_method = 'cash'
      ) + (
        SELECT COALESCE(SUM(amount), 0) FROM customer_balance_transactions
        WHERE shift_id = ${shiftId} AND type = 'deposit' AND payment_method = 'cash'
      ) - (
        SELECT COALESCE(SUM(amount), 0) FROM expenses
        WHERE shift_id = ${shiftId} AND payment_method = 'cash'
      ) AS cash
  `);
  const row = (result as { rows?: Array<Record<string, unknown>> }).rows?.[0];
  const n = Number(row?.cash ?? 0);
  return Math.round((openingCash + (Number.isFinite(n) ? n : 0)) * 100) / 100;
}
