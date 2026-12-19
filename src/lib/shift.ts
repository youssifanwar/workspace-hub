import { db } from "@/db";

import { auditLogs, shifts } from "@/db/schema";
import { isOwner, type Role } from "@/lib/auth";

import {
  and,
  desc,
  eq,
  isNull,
  sql,
} from "drizzle-orm";

export type ActiveShift = {
  id: number;
  userId: number;
  openedAt: Date;
  openingCash: string;
};

/* -------------------------------------------------------------------------- */
/* MAP SHIFT                                                                   */
/* -------------------------------------------------------------------------- */

function mapActiveShift(
  row:
    | {
        id: number;
        userId: number;
        openedAt: Date;
        openingCash: string;
      }
    | undefined,
): ActiveShift | null {
  if (!row) {
    return null;
  }

  return {
    id: row.id,
    userId: row.userId,
    openedAt: row.openedAt,
    openingCash: row.openingCash,
  };
}

/* -------------------------------------------------------------------------- */
/* GET ACTIVE SHIFT FOR USER                                                   */
/* -------------------------------------------------------------------------- */

export async function getActiveShiftForUser(
  userId: number,
): Promise<ActiveShift | null> {
  if (
    !Number.isSafeInteger(
      userId,
    ) ||
    userId <= 0
  ) {
    return null;
  }

  const rows =
    await db
      .select({
        id:
          shifts.id,

        userId:
          shifts.userId,

        openedAt:
          shifts.openedAt,

        openingCash:
          shifts.openingCash,
      })
      .from(
        shifts,
      )
      .where(
        and(
          eq(
            shifts.userId,
            userId,
          ),

          isNull(
            shifts.closedAt,
          ),
        ),
      )
      .orderBy(
        desc(
          shifts.openedAt,
        ),
        desc(
          shifts.id,
        ),
      )
      .limit(1);

  return mapActiveShift(
    rows[0],
  );
}

/* -------------------------------------------------------------------------- */
/* GET ANY ACTIVE SHIFT                                                        */
/* -------------------------------------------------------------------------- */

export async function getAnyActiveShift(): Promise<
  ActiveShift | null
> {
  const rows =
    await db
      .select({
        id:
          shifts.id,

        userId:
          shifts.userId,

        openedAt:
          shifts.openedAt,

        openingCash:
          shifts.openingCash,
      })
      .from(
        shifts,
      )
      .where(
        isNull(
          shifts.closedAt,
        ),
      )
      .orderBy(
        desc(
          shifts.openedAt,
        ),
        desc(
          shifts.id,
        ),
      )
      .limit(1);

  return mapActiveShift(
    rows[0],
  );
}

/* -------------------------------------------------------------------------- */
/* OWNER WORK MODE                                                             */
/* -------------------------------------------------------------------------- */

export type ShiftWorker = {
  id: number;
  username: string;
  role: Role;
};

/**
 * The shift an action should be recorded against.
 *
 * Staff keep the old rule: only their own open shift.
 *
 * The owner never has to open a shift by hand. If their own shift is not open
 * they use the shift that IS open (only one shift can be open system-wide), so
 * the money still lands in the drawer that is physically open.
 */
export async function getShiftForWork(
  user: ShiftWorker,
): Promise<ActiveShift | null> {
  const own =
    await getActiveShiftForUser(
      user.id,
    );

  if (own) {
    return own;
  }

  if (!isOwner(user)) {
    return null;
  }

  return getAnyActiveShift();
}

/**
 * Same as getShiftForWork, but the owner is never left without a shift.
 *
 * When no shift is open at all, one is opened for the owner with opening cash
 * 0, so the movement still belongs to a drawer and the shift log stays
 * complete. Nothing else about the movement changes: the amount, the payment
 * method and the arithmetic are the ones the route already computed.
 */
export async function ensureShiftForWork(
  user: ShiftWorker,
): Promise<ActiveShift | null> {
  const found =
    await getShiftForWork(
      user,
    );

  if (found) {
    return found;
  }

  if (!isOwner(user)) {
    return null;
  }

  return openShiftForOwner(
    user.id,
  );
}

async function openShiftForOwner(
  userId: number,
): Promise<ActiveShift | null> {
  return db.transaction(
    async (tx) => {
      // Same system-wide lock the shift page uses: only one shift may be open
      // at a time, so two requests cannot both create one.
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(727274001)`,
      );

      const ownRows =
        await tx
          .select({
            id: shifts.id,
            userId: shifts.userId,
            openedAt: shifts.openedAt,
            openingCash: shifts.openingCash,
          })
          .from(shifts)
          .where(
            and(
              eq(shifts.userId, userId),
              isNull(shifts.closedAt),
            ),
          )
          .orderBy(desc(shifts.openedAt), desc(shifts.id))
          .limit(1);

      const own = mapActiveShift(ownRows[0]);
      if (own) {
        return own;
      }

      const anyRows =
        await tx
          .select({
            id: shifts.id,
            userId: shifts.userId,
            openedAt: shifts.openedAt,
            openingCash: shifts.openingCash,
          })
          .from(shifts)
          .where(isNull(shifts.closedAt))
          .orderBy(desc(shifts.openedAt), desc(shifts.id))
          .limit(1);

      const any = mapActiveShift(anyRows[0]);
      if (any) {
        return any;
      }

      const [row] = await tx
        .insert(shifts)
        .values({
          userId,
          openingCash: "0.00",
        })
        .returning({
          id: shifts.id,
          userId: shifts.userId,
          openedAt: shifts.openedAt,
          openingCash: shifts.openingCash,
        });

      const created = mapActiveShift(row);
      if (!created) {
        return null;
      }

      await tx.insert(auditLogs).values({
        userId,
        action: "shift_auto_opened",
        entityType: "shift",
        entityId: created.id,
        details: {
          reason: "owner worked without an open shift",
          openingCash: "0.00",
        },
      });

      return created;
    },
  );
}
