import { NextResponse } from "next/server";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import {
  auditLogs,
  customerMeetingRoomPackages,
  customers,
  meetingRoomPackages,
} from "@/db/schema";

import { getCurrentUser } from "@/lib/auth";
import { applyBalanceChange, BalanceError } from "@/lib/customer-balance";
import { getActiveShiftForUser } from "@/lib/shift";
import { loadTimezone } from "@/lib/timezone";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Body = {
  purchaseId?: unknown;
  paymentMethod?: unknown;
};

const PAYMENT_METHODS = ["cash", "visa", "instapay", "balance"] as const;
type PaymentMethod = (typeof PAYMENT_METHODS)[number];

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Renew a monthly room subscription: one more calendar month on the same
 * terms, starting the day after the current month ends. The payment is
 * recorded the same way a new sale is, in the shift of the day it is renewed.
 */
export async function POST(req: Request) {
  try {
    const user = await getCurrentUser();

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const shift = await getActiveShiftForUser(user.id);

    if (!shift) {
      return NextResponse.json(
        { error: "Open a shift before renewing a subscription." },
        { status: 400 },
      );
    }

    const body = (await req.json().catch(() => ({}))) as Body;
    const purchaseId = Number(body.purchaseId);

    if (!Number.isSafeInteger(purchaseId) || purchaseId <= 0) {
      return NextResponse.json(
        { error: "Invalid subscription id." },
        { status: 400 },
      );
    }

    const paymentMethod: PaymentMethod =
      typeof body.paymentMethod === "string" &&
      PAYMENT_METHODS.includes(body.paymentMethod as PaymentMethod)
        ? (body.paymentMethod as PaymentMethod)
        : "cash";

    const result = await db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(29011, ${purchaseId})`,
      );

      const [current] = await tx
        .select()
        .from(customerMeetingRoomPackages)
        .where(eq(customerMeetingRoomPackages.id, purchaseId))
        .limit(1);

      if (!current) {
        throw new Error("Subscription not found.");
      }

      if (!current.isSubscription) {
        throw new Error("This package is not a monthly subscription.");
      }

      const [customer] = await tx
        .select({ id: customers.id })
        .from(customers)
        .where(eq(customers.id, current.customerId))
        .limit(1);

      if (!customer) {
        throw new Error("The customer on this subscription no longer exists.");
      }

      const [pkg] = await tx
        .select()
        .from(meetingRoomPackages)
        .where(eq(meetingRoomPackages.id, current.packageId))
        .limit(1);

      if (!pkg) {
        throw new Error("The subscription's package definition is gone.");
      }

      const hoursPerDay = Number(current.hoursPerDay ?? pkg.hoursPerDay ?? 0);

      if (!Number.isFinite(hoursPerDay) || hoursPerDay <= 0) {
        throw new Error("This subscription has no hours per day set.");
      }

      const lastDay =
        current.subscriptionEndsOn ??
        new Date().toISOString().slice(0, 10);

      const startDay = new Date(`${lastDay}T00:00:00Z`);
      startDay.setUTCDate(startDay.getUTCDate() + 1);

      const endDay = new Date(
        Date.UTC(
          startDay.getUTCFullYear(),
          startDay.getUTCMonth() + 1,
          startDay.getUTCDate() - 1,
        ),
      );

      const days =
        Math.floor(
          (endDay.getTime() - startDay.getTime()) / (24 * 60 * 60 * 1000),
        ) + 1;

      const hours = roundMoney(hoursPerDay * days);
      const price = roundMoney(Number(current.priceSnapshot));

      const [renewed] = await tx
        .insert(customerMeetingRoomPackages)
        .values({
          customerId: current.customerId,
          packageId: current.packageId,
          packageNameSnapshot: current.packageNameSnapshot,
          totalHoursSnapshot: hours.toFixed(2),
          discountPercentSnapshot: current.discountPercentSnapshot,
          priceSnapshot: price.toFixed(2),
          validityDaysSnapshot: null,
          purchasedAt: new Date(),
          startsAt: new Date(),
          expiresAt: new Date(endDay.getTime() + 24 * 60 * 60 * 1000 - 1),
          paymentMethod,
          shiftId: shift.id,
          status: "active",
          note: `Renewal of subscription #${current.id}`,
          createdByUserId: user.id,
          isSubscription: true,
          hoursPerDay: hoursPerDay.toFixed(2),
          subscriptionStartsOn: startDay.toISOString().slice(0, 10),
          subscriptionEndsOn: endDay.toISOString().slice(0, 10),
        })
        .returning({ id: customerMeetingRoomPackages.id });

      if (!renewed) {
        throw new Error("Could not renew the subscription.");
      }

      if (paymentMethod === "balance" && price > 0) {
        await applyBalanceChange(tx, {
          customerId: current.customerId,
          delta: -price,
          type: "payment",
          shiftId: shift.id,
          userId: user.id,
          note: `Subscription renewal "${current.packageNameSnapshot}"`,
        });
      }

      await tx.insert(auditLogs).values({
        userId: user.id,
        action: "meeting_room_subscription_renewed",
        entityType: "customer_meeting_room_package",
        entityId: renewed.id,
        details: {
          previousPurchaseId: current.id,
          customerId: current.customerId,
          packageId: current.packageId,
          hoursPerDay,
          days,
          hours,
          price,
          paymentMethod,
          shiftId: shift.id,
          startsOn: startDay.toISOString().slice(0, 10),
          endsOn: endDay.toISOString().slice(0, 10),
        },
      });

      return {
        id: renewed.id,
        customerId: current.customerId,
        name: current.packageNameSnapshot,
        hoursPerDay,
        days,
        hours,
        price,
        startsOn: startDay.toISOString().slice(0, 10),
        endsOn: endDay.toISOString().slice(0, 10),
        paymentMethod,
      };
    });

    const timezone = await loadTimezone();
    void timezone;

    return NextResponse.json({ ok: true, purchase: result }, { status: 201 });
  } catch (error) {
    console.error("Meeting room subscription renewal error:", error);

    if (error instanceof BalanceError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }

    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Could not renew the subscription.",
      },
      { status: 400 },
    );
  }
}
