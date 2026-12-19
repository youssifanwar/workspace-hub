import { NextResponse } from "next/server";

import { db } from "@/db";

import {
  bookings,
  bookingItems,
  customerSubscriptions,
  customers,
  subscriptionUsageLedger,
} from "@/db/schema";

import {
  and,
  eq,
  sql,
} from "drizzle-orm";

import { getCurrentUser, canManage, isOwner } from "@/lib/auth";
import { ensureShiftForWork } from "@/lib/shift";
import {
  applyBalanceChange,
  BalanceError,
} from "@/lib/customer-balance";


import {
  calculateCustomerSessionSeatCharge,
  getCustomerSessionPricing,
  getSetting,
  type CustomerSessionPricing,
} from "@/lib/settings";

/**
 * CUSTOMER SESSION CHECKOUT
 *
 * Pricing is loaded from settings.
 *
 * Regular Customer Session:
 *
 * 1 hour  -> configured 1h price
 * 2 hours -> configured 2h price
 * 3 hours -> configured 3h price
 * 4 hours -> configured 4h price
 * >4 hours -> configured Day Pass price
 *
 * Package Customer Session:
 *
 * Seat time = 0
 * Required hours are deducted from the subscription usage ledger.
 *
 * The database transaction + advisory locks make checkout safe against
 * duplicate/concurrent checkout requests.
 */

/**
 * Thin wrapper around the single shared pricing function
 * (`calculateCustomerSessionSeatCharge` in `@/lib/settings`) so checkout
 * never carries its own copy of the tier logic. `pricingType` is "day"
 * once the session runs past every configured tier, "hour" otherwise —
 * used only for the human-readable billing note below.
 */
function calculateSessionPrice(
  billableHours: number,
  pricing: CustomerSessionPricing,
) {
  const maxTierHours = pricing.tiers.reduce(
    (max, t) => Math.max(max, t.hours),
    0,
  );
  return {
    seatCharge: calculateCustomerSessionSeatCharge(
      billableHours,
      pricing,
    ),
    pricingType:
      billableHours > maxTierHours
        ? ("day" as const)
        : ("hour" as const),
  };
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

function isFiniteNonNegativeNumber(
  value: unknown,
): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0
  );
}

export async function POST(
  req: Request,
  {
    params,
  }: {
    params: Promise<{
      id: string;
    }>;
  },
) {
  try {
    const { id } =
      await params;

    const user =
      await getCurrentUser();

    if (!user) {
      return NextResponse.json(
        {
          error:
            "Unauthorized",
        },
        {
          status: 401,
        },
      );
    }

    const shift =
      await ensureShiftForWork(user);

    if (!shift) {
      return NextResponse.json(
        {
          error:
            "No active shift",
        },
        {
          status: 400,
        },
      );
    }

    const activeShift =
      await ensureShiftForWork(user);

    if (!activeShift) {
      return NextResponse.json(
        {
          error:
            "No active shift",
        },
        {
          status: 400,
        },
      );
    }

    const bookingId =
      Number(id);

    if (
      !Number.isInteger(
        bookingId,
      ) ||
      bookingId <= 0
    ) {
      return NextResponse.json(
        {
          error:
            "Invalid booking id",
        },
        {
          status: 400,
        },
      );
    }

    let body: {
      paymentMethod?:
        | "cash"
        | "visa"
        | "instapay"
        | "balance";

      paidAmount?: number;

      discount?: number;

      /** Pay later: put what is left on the customer's account (balance may go negative). */
      onAccount?: boolean;

      /**
       * How much of this session to take from the customer's prepaid
       * balance. The rest is paid with `paymentMethod`, or put on the
       * account with `onAccount`. Omitted or 0 = pay everything with the
       * chosen method, exactly as before.
       */
      creditApplied?: number;
    };

    try {
      body =
        (await req.json()) as {
          paymentMethod?:
            | "cash"
            | "visa"
            | "instapay"
            | "balance";

          paidAmount?: number;

          discount?: number;

          onAccount?: boolean;
        };
    } catch {
      return NextResponse.json(
        {
          error:
            "Invalid JSON body",
        },
        {
          status: 400,
        },
      );
    }

    const paymentMethod =
      body.paymentMethod;

    if (
      paymentMethod !== "cash" &&
      paymentMethod !== "visa" &&
      paymentMethod !== "instapay" &&
      paymentMethod !== "balance"
    ) {
      return NextResponse.json(
        {
          error:
            "Invalid payment method",
        },
        {
          status: 400,
        },
      );
    }

    const paid =
      body.paidAmount ??
      0;

    const discount =
      body.discount ??
      0;

    if (
      !isFiniteNonNegativeNumber(
        paid,
      )
    ) {
      return NextResponse.json(
        {
          error:
            "Invalid paid amount",
        },
        {
          status: 400,
        },
      );
    }

    if (
      !isFiniteNonNegativeNumber(
        discount,
      )
    ) {
      return NextResponse.json(
        {
          error:
            "Invalid discount",
        },
        {
          status: 400,
        },
      );
    }

    const requestedCredit =
      body.creditApplied === undefined ||
      body.creditApplied === null
        ? 0
        : Number(body.creditApplied);

    if (
      !isFiniteNonNegativeNumber(
        requestedCredit,
      )
    ) {
      return NextResponse.json(
        {
          error:
            "Invalid credit amount",
        },
        {
          status: 400,
        },
      );
    }

    /*
     * Load current Customer Session pricing from Settings.
     *
     * This removes the hard-coded 40 / 30 / 150 values.
     */
    const sessionPricing =
      await getCustomerSessionPricing();

    /*
     * Basic sanity check so a broken setting cannot make checkout
     * silently use NaN / Infinity / negative values.
     */
    if (
      sessionPricing.tiers.length === 0 ||
      sessionPricing.tiers.some(
        (t) => !isFiniteNonNegativeNumber(t.price),
      ) ||
      !isFiniteNonNegativeNumber(
        sessionPricing.dayPass,
      )
    ) {
      return NextResponse.json(
        {
          error:
            "Invalid Customer Session pricing configuration",
        },
        {
          status: 500,
        },
      );
    }

    /*
     * Use a transaction + advisory lock for this booking.
     *
     * That prevents two simultaneous checkout requests from both
     * successfully closing the same session.
     */
    const result =
      await db.transaction(
        async (tx) => {
          /*
           * Lock the booking itself.
           *
           * Different checkout requests for the same booking therefore
           * serialize until the first transaction finishes.
           */
          await tx.execute(
            sql`
              SELECT pg_advisory_xact_lock(
                29003,
                ${bookingId}
              )
            `,
          );

          const [
            booking,
          ] =
            await tx
              .select()
              .from(
                bookings,
              )
              .where(
                eq(
                  bookings.id,
                  bookingId,
                ),
              )
              .limit(1);

          if (!booking) {
            throw new CheckoutError(
              "Session not found",
              404,
            );
          }

          if (
            booking.status ===
            "closed"
          ) {
            throw new CheckoutError(
              "Session already closed",
              400,
            );
          }

          if (
            booking.status !==
            "active"
          ) {
            throw new CheckoutError(
              "Session is not active",
              400,
            );
          }

          // The owner may close a session from an earlier shift; the money
          // still lands in the shift that is open now.
          if (!isOwner(user) && booking.shiftId !== activeShift.id) {
            throw new CheckoutError(
              "This session does not belong to your active shift",
              403,
            );
          }

          /*
           * Load F&B items inside the same transaction.
           */
          const items =
            await tx
              .select()
              .from(
                bookingItems,
              )
              .where(
                eq(
                  bookingItems.bookingId,
                  bookingId,
                ),
              );

          const ordersTotal =
            items.reduce(
              (
                sum,
                item,
              ) => {
                const unitPrice =
                  parseFloat(
                    item.unitPrice,
                  );

                if (
                  !Number.isFinite(
                    unitPrice,
                  ) ||
                  unitPrice <
                    0
                ) {
                  throw new CheckoutError(
                    "Invalid item price in session",
                    500,
                  );
                }

                if (
                  !Number.isInteger(
                    item.quantity,
                  ) ||
                  item.quantity <=
                    0
                ) {
                  throw new CheckoutError(
                    "Invalid item quantity in session",
                    500,
                  );
                }

                return (
                  sum +
                  item.quantity *
                    unitPrice
                );
              },
              0,
            );

          /*
           * TIME
           */
          const closedAt =
            new Date();

          const checkedInAt =
            new Date(
              booking.checkedInAt,
            );

          const elapsedMs =
            Math.max(
              0,
              closedAt.getTime() -
                checkedInAt.getTime(),
            );

          const elapsedHours =
            elapsedMs /
            3_600_000;

          /*
           * Every started hour is billable.
           *
           * 00:01 -> 1
           * 01:01 -> 2
           * 02:01 -> 3
           * 03:01 -> 4
           * 04:01 -> 5 -> Day Pass
           */
          const rawBillableHours =
            Math.max(
              1,
              Math.ceil(
                elapsedHours,
              ),
            );
          // Optional Settings cap on package hours used per session.
          // Packages only (cash seat pricing keeps its own day-pass cap).
          const pkgCapRaw = Math.floor(
            Number(await getSetting("package_max_hours_per_session")) || 0,
          );
          const billableHours =
            booking.billingMode === "package" && pkgCapRaw > 0
              ? Math.min(rawBillableHours, pkgCapRaw)
              : rawBillableHours;

          /*
           * BILLING
           *
           * Package:
           *   seat charge is always zero.
           *
           * Regular:
           *   use the configured Customer Session price.
           */
          const isPackage =
            booking.billingMode ===
            "package";

          const regularPricing =
            calculateSessionPrice(
              billableHours,
              sessionPricing,
            );

          const pricing =
            isPackage
              ? {
                  seatCharge: 0,
                  pricingType:
                    "package" as const,
                }
              : regularPricing;

          const seatCharge =
            pricing.seatCharge;

          /*
           * Discount cannot exceed the amount before discount.
           *
           * We reject the request rather than silently changing what
           * the cashier entered.
           */
          const subtotal =
            Math.round(
              (seatCharge +
                ordersTotal) *
                100,
            ) / 100;

          if (
            discount >
            subtotal
          ) {
            throw new CheckoutError(
              "Discount cannot exceed the session subtotal",
              400,
            );
          }

          // Staff (non-managers) may only discount up to the limit set in Settings.
          if (!canManage(user.role)) {
            const rawCap = Number(await getSetting("staff_max_discount_percent"));
            const staffCap = Number.isFinite(rawCap)
              ? Math.min(100, Math.max(0, rawCap))
              : 100;
            if (discount > (subtotal * staffCap) / 100 + 0.005) {
              throw new CheckoutError(
                `Discount is above the ${staffCap}% limit for staff. Ask a manager.`,
                403,
              );
            }
          }

          const total =
            Math.round(
              Math.max(
                0,
                subtotal -
                  discount,
              ) * 100,
            ) / 100;

          /*
           * CUSTOMER CREDIT (split payment)
           *
           * The customer's prepaid balance can cover part or all of this
           * session. Whatever it does not cover is paid with the chosen
           * method, or put on the account with "pay later". Each part is
           * written to the balance ledger against this booking, so the
           * customer's history shows both.
           */
          const onAccount =
            body.onAccount === true;

          const payFromBalance =
            paymentMethod ===
            "balance";

          // Explicit split amount from the caller, or the whole total when
          // the caller picked the plain "balance" method.
          const creditRequested = roundMoney(
            requestedCredit > 0
              ? requestedCredit
              : payFromBalance && !onAccount
                ? total
                : 0,
          );

          let creditApplied = 0;

          if (creditRequested > 0) {
            // Read the balance under the same row lock the ledger uses, so
            // the split can never spend more than the customer really has.
            const [customerRow] =
              await tx
                .select({
                  balance:
                    customers.balance,
                })
                .from(customers)
                .where(
                  eq(
                    customers.id,
                    booking.customerId,
                  ),
                )
                .for("update")
                .limit(1);

            const availableCredit = Math.max(
              0,
              roundMoney(
                Number(
                  customerRow?.balance ??
                    0,
                ),
              ),
            );

            creditApplied = roundMoney(
              Math.min(
                creditRequested,
                total,
                availableCredit,
              ),
            );

            // Picking "balance" means "the balance pays for it": refuse
            // rather than silently leave a remainder unpaid.
            if (
              payFromBalance &&
              !onAccount &&
              creditApplied <
                total
            ) {
              throw new CheckoutError(
                `Not enough balance. Available: ${availableCredit.toFixed(2)}, needed: ${total.toFixed(2)}.`,
                409,
                {
                  total,
                  availableCredit,
                },
              );
            }
          }

          // What still has to come from the customer: cash, card, or later.
          const remaining =
            roundMoney(
              total - creditApplied,
            );

          if (
            !onAccount &&
            Math.round(paid * 100) <
              Math.round(
                remaining * 100,
              )
          ) {
            throw new CheckoutError(
              "Insufficient payment",
              400,
              {
                total,
                paid,
                creditApplied,
                remaining,
                billableHours,
                pricingType:
                  pricing.pricingType,
              },
            );
          }

          /*
           * The balance side of the payment, written against this booking:
           * the credit used first, then (with "pay later") whatever is left
           * as debt on the account.
           */
          if (creditApplied > 0) {
            await applyBalanceChange(
              tx,
              {
                customerId:
                  booking.customerId,
                delta: -creditApplied,
                type: "payment",
                shiftId:
                  activeShift.id,
                userId:
                  user.id,
                bookingId:
                  booking.id,
                note:
                  remaining > 0
                    ? `Session #${booking.id} (part paid from balance)`
                    : `Session #${booking.id} (paid from balance)`,
              },
            );
          }

          if (onAccount && remaining > 0) {
            await applyBalanceChange(
              tx,
              {
                customerId:
                  booking.customerId,
                delta: -remaining,
                type: "on_account",
                shiftId:
                  activeShift.id,
                userId:
                  user.id,
                bookingId:
                  booking.id,
                note: `Session #${booking.id} (pay later)`,
                allowDebt: true,
              },
            );
          }

          // Card / InstaPay settle exactly what is left; only cash can be
          // over-tendered and give change. A balance payment is settled by
          // the ledger rows above, and the invoice still reads as paid in
          // full so printed receipts never look short.
          const paidEffective =
            paymentMethod ===
            "balance"
              ? total
              : remaining;

          const change =
            paymentMethod ===
            "cash"
              ? Math.max(
                  0,
                  paid -
                    remaining,
                )
              : 0;

          /*
           * PACKAGE USAGE
           *
           * Package hours are the source of truth in the usage ledger.
           * We lock the subscription while calculating the balance so
           * concurrent sessions cannot both spend the same hours.
           */
          if (
            isPackage
          ) {
            if (
              !booking.subscriptionId
            ) {
              throw new CheckoutError(
                "Package session has no subscription",
                400,
              );
            }

            await tx.execute(
              sql`
                SELECT pg_advisory_xact_lock(
                  29002,
                  ${booking.subscriptionId}
                )
              `,
            );

            const [
              subscription,
            ] =
              await tx
                .select()
                .from(
                  customerSubscriptions,
                )
                .where(
                  eq(
                    customerSubscriptions.id,
                    booking.subscriptionId,
                  ),
                )
                .limit(1);

            if (
              !subscription
            ) {
              throw new CheckoutError(
                "Subscription not found",
                404,
              );
            }

            if (
              subscription.status !==
              "active"
            ) {
              throw new CheckoutError(
                "Subscription is not active",
                400,
              );
            }

            const now =
              new Date();

            if (
              subscription.startsAt >
              now
            ) {
              throw new CheckoutError(
                "Subscription has not started yet",
                400,
              );
            }

            if (
              subscription.expiresAt &&
              subscription.expiresAt <
                now
            ) {
              throw new CheckoutError(
                "Subscription has expired",
                400,
              );
            }

            const [
              balanceRow,
            ] =
              await tx
                .select({
                  balance:
                    sql<string>`
                      COALESCE(
                        SUM(
                          ${subscriptionUsageLedger.hoursDelta}
                        ),
                        0
                      )
                    `,
                })
                .from(
                  subscriptionUsageLedger,
                )
                .where(
                  eq(
                    subscriptionUsageLedger.subscriptionId,
                    subscription.id,
                  ),
                );

            const remainingHours =
              Number(
                balanceRow?.balance ??
                  0,
              );

            if (
              !Number.isFinite(
                remainingHours,
              )
            ) {
              throw new CheckoutError(
                "Invalid subscription balance",
                500,
              );
            }

            if (
              remainingHours <
              billableHours
            ) {
              throw new CheckoutError(
                `Not enough package hours. Remaining ${remainingHours.toFixed(
                  2,
                )}h, required ${billableHours}h.`,
                400,
                {
                  remainingHours,
                  requiredHours:
                    billableHours,
                },
              );
            }

            /*
             * Deterministic idempotency key.
             *
             * Retrying the same checkout cannot create a second usage entry.
             */
            const usageKey =
              `booking-checkout:${bookingId}`;

            const [
              existingUsage,
            ] =
              await tx
                .select({
                  id:
                    subscriptionUsageLedger.id,
                })
                .from(
                  subscriptionUsageLedger,
                )
                .where(
                  eq(
                    subscriptionUsageLedger.idempotencyKey,
                    usageKey,
                  ),
                )
                .limit(1);

            if (
              !existingUsage
            ) {
              await tx
                .insert(
                  subscriptionUsageLedger,
                )
                .values({
                  subscriptionId:
                    subscription.id,

                  bookingId:
                    bookingId,

                  userId:
                    user.id,

                  entryType:
                    "usage",

                  hoursDelta:
                    (
                      -billableHours
                    ).toFixed(
                      2,
                    ),

                  reason:
                    `Customer Session #${bookingId} package usage`,

                  idempotencyKey:
                    usageKey,
                });
            }
          }

          /*
           * Close the booking only after every validation above succeeds.
           *
           * WHERE status='active' is an extra defensive check.
           */
          const updated =
            await tx
              .update(
                bookings,
              )
              .set({
                checkedOutAt:
                  closedAt,

                seatCharge:
                  seatCharge.toFixed(
                    2,
                  ),

                ordersTotal:
                  ordersTotal.toFixed(
                    2,
                  ),

                discount:
                  discount.toFixed(
                    2,
                  ),

                total:
                  total.toFixed(
                    2,
                  ),

                paidAmount:
                  paidEffective.toFixed(
                    2,
                  ),

                changeAmount:
                  change.toFixed(
                    2,
                  ),

                paymentMethod:
                  paymentMethod,

                subscriptionHoursUsed:
                  isPackage
                    ? billableHours.toFixed(
                        2,
                      )
                    : null,

                billingNote:
                  isPackage
                    ? `Package session checkout. ${billableHours}h consumed.`
                    : pricing.pricingType ===
                      "day"
                    ? "Customer Session Day Pass"
                    : `Customer Session ${billableHours} started hour${
                        billableHours ===
                        1
                          ? ""
                          : "s"
                      }`,

                status:
                  "closed",
              })
              .where(
                and(
                  eq(
                    bookings.id,
                    bookingId,
                  ),
                  eq(
                    bookings.status,
                    "active",
                  ),
                ),
              )
              .returning({
                id:
                  bookings.id,
              });

          if (
            updated.length ===
            0
          ) {
            throw new CheckoutError(
              "Session could not be closed. It may have been checked out already.",
              409,
            );
          }

          return {
            sessionId:
              bookingId,

            elapsedHours,

            billableHours,

            pricingType:
              pricing.pricingType,

            sessionPricingTiers:
              sessionPricing.tiers,

            dayPassPrice:
              sessionPricing.dayPass,

            seatCharge,

            ordersTotal,

            discount,

            total,

            paid:
              paidEffective,

            change,

            isPackage,

            packageHoursUsed:
              isPackage
                ? billableHours
                : 0,
          };
        },
      );

    return NextResponse.json({
      ok: true,

      ...result,
    });
  } catch (error) {
    if (
      error instanceof
      BalanceError
    ) {
      return NextResponse.json(
        {
          error:
            error.message,
        },
        {
          status:
            error.status,
        },
      );
    }

    if (
      error instanceof
      CheckoutError
    ) {
      return NextResponse.json(
        {
          error:
            error.message,

          ...error.details,
        },
        {
          status:
            error.status,
        },
      );
    }

    console.error(
      "[checkout] failed:",
      error,
    );

    return NextResponse.json(
      {
        error:
          "Checkout failed. Please try again.",
      },
      {
        status: 500,
      },
    );
  }
}

class CheckoutError extends Error {
  status: number;

  details: Record<
    string,
    unknown
  >;

  constructor(
    message: string,
    status: number,
    details: Record<
      string,
      unknown
    > = {},
  ) {
    super(message);

    this.name =
      "CheckoutError";

    this.status =
      status;

    this.details =
      details;
  }
}
