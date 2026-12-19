import { NextResponse } from "next/server";
import crypto from "crypto";
import { and, eq, gt, isNull, lt, ne, or, sql } from "drizzle-orm";

import { db } from "@/db";
import {
  auditLogs,
  bookingItems,
  bookings,
  customerMeetingRoomPackages,
  customers,
  desks,
  meetingRoomCalendars,
  meetingRoomPackageUsageLedger,
  meetingRoomReservations,
} from "@/db/schema";

import { getCurrentUser, isOwner } from "@/lib/auth";

import { ensureShiftForWork } from "@/lib/shift";
import { getSetting } from "@/lib/settings";

import {
  calculateMeetingRoomBooking,
  validateAttendeeCount,
  validateMeetingRoomDuration,
} from "@/lib/meeting-room-billing";

import {
  deleteGoogleCalendarEvent,
  getCalendarBusyPeriods,
  updateGoogleCalendarEvent,
} from "@/lib/google-calendar";

export const dynamic = "force-dynamic";

const HOUR_MS = 60 * 60 * 1000;

const ACTIONS = [
  "check_in",
  "add_people",
  "add_hours",
  "remove_hours",
] as const;
type Action = (typeof ACTIONS)[number];

type RequestBody = {
  action?: unknown;
  amount?: unknown;
};

type UpdatedGoogleEvent = {
  calendarId: string;
  eventId: string;
  previous: {
    summary: string;
    description?: string;
    start: string;
    end: string;
  };
};

function parsePositiveInteger(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : Number(value);

  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return null;
  }

  return parsed;
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

function parseAction(value: unknown): Action | null {
  return typeof value === "string" && ACTIONS.includes(value as Action)
    ? (value as Action)
    : null;
}

export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const updatedGoogleEvents: UpdatedGoogleEvent[] = [];

  try {
    const user = await getCurrentUser();

    if (!user) {
      return NextResponse.json(
        { error: "Unauthorized" },
        { status: 401 },
      );
    }


    const activeShift = await ensureShiftForWork(user);

    if (!activeShift) {
      return NextResponse.json(
        {
          error:
            "Open a shift before adjusting a meeting-room session.",
        },
        { status: 400 },
      );
    }

    const { id } = await params;
    const reservationId = parsePositiveInteger(id);

    if (!reservationId) {
      return NextResponse.json(
        { error: "Invalid meeting room reservation id." },
        { status: 400 },
      );
    }

    const body = (await req.json().catch(() => ({}))) as RequestBody;
    const action = parseAction(body.action);
    const amount = parsePositiveInteger(body.amount);

    if (!action) {
      return NextResponse.json(
        { error:
            "Action must be check_in, add_people, add_hours or remove_hours.",
        },
        { status: 400 },
      );
    }

    if (action !== "check_in" && !amount) {
      return NextResponse.json(
        { error: "Adjustment amount must be a positive whole number." },
        { status: 400 },
      );
    }

    const result = await db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(29004, ${reservationId})`,
      );

      const [reservation] = await tx
        .select({
          id: meetingRoomReservations.id,
          deskId: meetingRoomReservations.deskId,
          customerId: meetingRoomReservations.customerId,
          bookingId: meetingRoomReservations.bookingId,
          startAt: meetingRoomReservations.startAt,
          endAt: meetingRoomReservations.endAt,
          attendeeCount: meetingRoomReservations.attendeeCount,
          hourlyRateSnapshot: meetingRoomReservations.hourlyRateSnapshot,
          durationHours: meetingRoomReservations.durationHours,
          subtotalAmount: meetingRoomReservations.subtotalAmount,
          discountPercentSnapshot:
            meetingRoomReservations.discountPercentSnapshot,
          discountAmount: meetingRoomReservations.discountAmount,
          totalAmount: meetingRoomReservations.totalAmount,
          packagePurchaseId: meetingRoomReservations.packagePurchaseId,
          packageHoursUsed: meetingRoomReservations.packageHoursUsed,
          googleEventId: meetingRoomReservations.googleEventId,
          status: meetingRoomReservations.status,
          notes: meetingRoomReservations.notes,
        })
        .from(meetingRoomReservations)
        .where(eq(meetingRoomReservations.id, reservationId))
        .limit(1);

      if (!reservation) {
        throw new Error("Meeting room reservation not found.");
      }

      if (action === "check_in") {
        if (reservation.status !== "confirmed") {
          throw new Error(
            `Only confirmed meeting room reservations can be checked in. Current status: "${reservation.status}".`,
          );
        }

        const earlyRaw = Number(
          await getSetting("meeting_room_early_checkin_minutes"),
        );
        const earlyMinutes =
          Number.isFinite(earlyRaw) && earlyRaw >= 0
            ? Math.min(earlyRaw, 24 * 60)
            : 30;
        if (
          reservation.startAt.getTime() - earlyMinutes * 60 * 1000 >
          Date.now()
        ) {
          throw new Error(
            `Too early to check in. Check-in opens ${earlyMinutes} minute(s) before the reservation start time.`,
          );
        }

        if (reservation.bookingId) {
          throw new Error(
            "This reservation is already linked to a customer session.",
          );
        }

        if (!reservation.customerId) {
          throw new Error(
            "This reservation has no customer linked to it.",
          );
        }

        const [customer] = await tx
          .select({
            id: customers.id,
            name: customers.name,
            phone: customers.phone,
          })
          .from(customers)
          .where(eq(customers.id, reservation.customerId))
          .limit(1);

        if (!customer) {
          throw new Error("The customer linked to this reservation no longer exists.");
        }

        const [room] = await tx
          .select({
            id: desks.id,
            name: desks.name,
            capacity: desks.capacity,
          })
          .from(desks)
          .where(
            and(
              eq(desks.id, reservation.deskId),
              eq(desks.active, true),
              eq(desks.type, "meeting_room"),
            ),
          )
          .limit(1);

        if (!room) {
          throw new Error("Meeting room not found or inactive.");
        }

        const [activeConflict] = await tx
          .select({
            id: meetingRoomReservations.id,
          })
          .from(meetingRoomReservations)
          .where(
            and(
              eq(meetingRoomReservations.deskId, reservation.deskId),
              eq(meetingRoomReservations.status, "active"),
              ne(meetingRoomReservations.id, reservation.id),
            ),
          )
          .limit(1);

        // One session per room at a time — even a previous session that
        // ran past its booked end still occupies the room until it is
        // checked out.
        if (activeConflict) {
          throw new Error(
            "This room still has a session in progress. Check that session out before checking in the next one.",
          );
        }

        let accessCode: string | null = null;

        for (let attempt = 0; attempt < 100; attempt += 1) {
          const candidate = String(crypto.randomInt(0, 10000)).padStart(4, "0");

          const [existingCode] = await tx
            .select({ id: bookings.id })
            .from(bookings)
            .where(eq(bookings.accessCode, candidate))
            .limit(1);

          if (!existingCode) {
            accessCode = candidate;
            break;
          }
        }

        if (!accessCode) {
          throw new Error("Could not generate a unique customer access code.");
        }

        const [booking] = await tx
          .insert(bookings)
          .values({
            customerId: customer.id,
            deskId: room.id,
            shiftId: activeShift.id,
            userId: user.id,
            accessCode,
            accessTokenHash: null,
            accessTokenCreatedAt: null,
            checkedInAt: new Date(),
            hourlyRateSnapshot: reservation.hourlyRateSnapshot,
            seatCharge: null,
            ordersTotal: "0.00",
            discount: reservation.discountAmount,
            total: null,
            paidAmount: null,
            changeAmount: null,
            paymentMethod: null,
            billingMode: reservation.packagePurchaseId ? "package" : "regular",
            subscriptionId: null,
            subscriptionHoursUsed: null,
            billingNote: reservation.packagePurchaseId
              ? `meeting_room_package:${reservation.packagePurchaseId}`
              : `meeting_room_reservation:${reservation.id}`,
            status: "active",
          })
          .returning({
            id: bookings.id,
            accessCode: bookings.accessCode,
          });

        if (!booking) {
          throw new Error("Could not create the customer session for this reservation.");
        }

        const checkedInAt = new Date();

        const [updatedReservation] = await tx
          .update(meetingRoomReservations)
          .set({
            bookingId: booking.id,
            status: "active",
            updatedAt: checkedInAt,
          })
          .where(
            and(
              eq(meetingRoomReservations.id, reservation.id),
              eq(meetingRoomReservations.status, "confirmed"),
            ),
          )
          .returning({
            id: meetingRoomReservations.id,
            bookingId: meetingRoomReservations.bookingId,
            status: meetingRoomReservations.status,
            startAt: meetingRoomReservations.startAt,
            endAt: meetingRoomReservations.endAt,
          });

        if (!updatedReservation) {
          throw new Error("The reservation changed before check-in could be completed.");
        }

        await tx.insert(auditLogs).values({
          userId: user.id,
          action: "meeting_room_reservation_checked_in",
          entityType: "meeting_room_reservation",
          entityId: reservation.id,
          details: {
            bookingId: booking.id,
            roomId: reservation.deskId,
            customerId: customer.id,
            accessCode,
            startAt: reservation.startAt.toISOString(),
            endAt: reservation.endAt.toISOString(),
          },
        });

        return {
          mode: "check_in" as const,
          reservation: updatedReservation,
          booking,
          customer,
        };
      }

      if (reservation.status !== "active") {
        throw new Error(
          `Meeting room reservation cannot be adjusted from status "${reservation.status}".`,
        );
      }

      if (!reservation.bookingId) {
        throw new Error(
          "This meeting room session is not linked to a customer session.",
        );
      }

      const [booking] = await tx
        .select({
          id: bookings.id,
          customerId: bookings.customerId,
          status: bookings.status,
        })
        .from(bookings)
        .where(eq(bookings.id, reservation.bookingId))
        .limit(1);

      if (!booking) {
        throw new Error(
          "The customer session linked to this meeting room no longer exists.",
        );
      }

      if (booking.status !== "active") {
        throw new Error(
          `The linked customer session is already ${booking.status}.`,
        );
      }

      const currentAttendees = Number(reservation.attendeeCount);
      const currentDuration = Number(reservation.durationHours);

      if (!Number.isSafeInteger(currentAttendees) || currentAttendees <= 0) {
        throw new Error("The current attendee count is invalid.");
      }

      if (!Number.isFinite(currentDuration) || currentDuration <= 0) {
        throw new Error("The current session duration is invalid.");
      }

      const newAttendeeCount =
        action === "add_people"
          ? currentAttendees + (amount ?? 0)
          : currentAttendees;

      const newDurationHours =
        action === "add_hours"
          ? currentDuration + (amount ?? 0)
          : action === "remove_hours"
            ? currentDuration - (amount ?? 0)
            : currentDuration;

      if (
        action === "add_people" &&
        !Number.isSafeInteger(newAttendeeCount)
      ) {
        throw new Error("The new attendee count is too large.");
      }

      const [room] = await tx
        .select({
          id: desks.id,
          name: desks.name,
          capacity: desks.capacity,
        })
        .from(desks)
        .where(
          and(
            eq(desks.id, reservation.deskId),
            eq(desks.active, true),
            eq(desks.type, "meeting_room"),
          ),
        )
        .limit(1);

      if (!room) {
        throw new Error("Meeting room not found or inactive.");
      }

      try {
        validateAttendeeCount(
          newAttendeeCount,
          room.capacity,
        );
      } catch (error) {
        throw new Error(
          error instanceof Error
            ? error.message
            : "Invalid attendee count.",
        );
      }

      if (action === "remove_hours" && newDurationHours < 1) {
        throw new Error(
          "A meeting room session must stay at least 1 hour.",
        );
      }

      try {
        validateMeetingRoomDuration(newDurationHours);
      } catch (error) {
        throw new Error(
          error instanceof Error
            ? error.message
            : "Invalid meeting room duration.",
        );
      }

      if (action === "remove_hours") {
        /*
         * A session that has already run longer than the new duration
         * would end in the past, so the shortest sensible figure is the
         * time already spent in the room.
         */
        if (
          reservation.startAt.getTime() + newDurationHours * HOUR_MS <=
          Date.now()
        ) {
          const elapsedHours = roundMoney(
            (Date.now() - reservation.startAt.getTime()) / HOUR_MS,
          );

          throw new Error(
            `The session already ran ${elapsedHours} hour(s), so it cannot be reduced to ${newDurationHours} hour(s).`,
          );
        }
      }

      const newEndAt = new Date(
        reservation.startAt.getTime() +
          newDurationHours * HOUR_MS,
      );

      let mappingCalendarId: string | null = null;

      /*
       * Extending a session must not run into the room's next booking, so
       * only add_hours checks for a conflict. Shortening a session can
       * never collide with anything, so remove_hours skips that check.
       */
      if (action === "add_hours") {
        const [roomConflict] = await tx
          .select({
            id: meetingRoomReservations.id,
            startAt: meetingRoomReservations.startAt,
            endAt: meetingRoomReservations.endAt,
          })
          .from(meetingRoomReservations)
          .where(
            and(
              eq(
                meetingRoomReservations.deskId,
                reservation.deskId,
              ),
              ne(
                meetingRoomReservations.id,
                reservation.id,
              ),
              or(
                eq(
                  meetingRoomReservations.status,
                  "confirmed",
                ),
                eq(
                  meetingRoomReservations.status,
                  "active",
                ),
              ),
              lt(
                meetingRoomReservations.startAt,
                newEndAt,
              ),
              gt(
                meetingRoomReservations.endAt,
                reservation.endAt,
              ),
            ),
          )
          .limit(1);

        if (roomConflict) {
          throw new Error(
            "The room is already occupied during the additional time.",
          );
        }
      }

      // Both directions move the reservation's end time, so the room's
      // Google Calendar event follows either way.
      if (action === "add_hours" || action === "remove_hours") {
        const [mapping] = await tx
          .select({
            calendarId: meetingRoomCalendars.calendarId,
            calendarName: meetingRoomCalendars.calendarName,
          })
          .from(meetingRoomCalendars)
          .where(eq(meetingRoomCalendars.deskId, reservation.deskId))
          .limit(1);

        if (mapping?.calendarId && reservation.googleEventId) {
          mappingCalendarId = mapping.calendarId;

          /*
           * Google Calendar sync is best-effort for an already-active
           * session: the room's real availability was just re-checked
           * against our own reservations above, so a Calendar outage,
           * expired token or network error must NOT block extending a
           * session that is physically fine to extend. A genuine
           * double-booking still blocks the request (busy.length > 0
           * below); only connectivity/auth failures are swallowed.
           */
          let busy: Awaited<ReturnType<typeof getCalendarBusyPeriods>> = [];
          let busyCheckFailed = false;

          if (action === "add_hours") {
            try {
              busy = await getCalendarBusyPeriods(
                mapping.calendarId,
                reservation.endAt.toISOString(),
                newEndAt.toISOString(),
              );
            } catch (error) {
              busyCheckFailed = true;
              console.error(
                "Meeting room add_hours: could not read Google Calendar busy periods, continuing without it:",
                error,
              );
            }

            if (!busyCheckFailed && busy.length > 0) {
              throw new Error(
                "The room is already busy in Google Calendar during the additional time.",
              );
            }
          }

          try {
            const [customer] = await tx
              .select({ name: customers.name })
              .from(customers)
              .where(eq(customers.id, booking.customerId))
              .limit(1);

            const customerName = customer?.name || "Meeting room customer";

            const googleResult = await updateGoogleCalendarEvent(
              mapping.calendarId,
              reservation.googleEventId,
              {
                summary: "Meeting Room — Active Session",
                description: [
                  `Customer: ${customerName}`,
                  `Attendees: ${newAttendeeCount}`,
                  `Duration: ${newDurationHours} hour(s)`,
                  `Session ID: ${reservation.id}`,
                ].join("\n"),
                start: reservation.startAt.toISOString(),
                end: newEndAt.toISOString(),
              },
            );

            updatedGoogleEvents.push({
              calendarId: mapping.calendarId,
              eventId: reservation.googleEventId,
              previous: googleResult.previous,
            });
          } catch (error) {
            console.error(
              "Meeting room hours change: the DB was updated but the Google Calendar event could not be synced:",
              error,
            );
          }
        }
      }

      let packageRemainingHours: number | null = null;
      const packagePurchaseId = reservation.packagePurchaseId;

      if (packagePurchaseId) {
        const [purchase] = await tx
          .select({
            id: customerMeetingRoomPackages.id,
            customerId: customerMeetingRoomPackages.customerId,
            status: customerMeetingRoomPackages.status,
            expiresAt: customerMeetingRoomPackages.expiresAt,
          })
          .from(customerMeetingRoomPackages)
          .where(eq(customerMeetingRoomPackages.id, packagePurchaseId))
          .limit(1);

        if (!purchase) {
          throw new Error("Meeting room package purchase not found.");
        }

        if (purchase.customerId !== booking.customerId) {
          throw new Error(
            "The meeting room package does not belong to this customer.",
          );
        }

        if (purchase.status !== "active") {
          throw new Error(
            "This meeting room package is no longer active.",
          );
        }

        if (
          purchase.expiresAt &&
          purchase.expiresAt.getTime() <= Date.now()
        ) {
          throw new Error("This meeting room package has expired.");
        }

        const ledgerRows = await tx
          .select({
            hoursDelta: meetingRoomPackageUsageLedger.hoursDelta,
          })
          .from(meetingRoomPackageUsageLedger)
          .where(
            eq(
              meetingRoomPackageUsageLedger.packagePurchaseId,
              packagePurchaseId,
            ),
          );

        const packageBalance = roundMoney(
          ledgerRows.reduce((sum, row) => {
            const delta = Number(row.hoursDelta);
            return Number.isFinite(delta) ? sum + delta : sum;
          }, 0),
        );

        /*
         * Package hours are deducted when the booking is made, so a
         * shorter session gives the difference back to the package and a
         * longer one takes more out of it.
         */
        const packageHoursChange = roundMoney(
          newDurationHours - currentDuration,
        );

        if (
          packageHoursChange > 0 &&
          packageHoursChange > packageBalance
        ) {
          throw new Error(
            `Insufficient meeting room package balance. Remaining: ${packageBalance} hours, required: ${packageHoursChange} hours.`,
          );
        }

        packageRemainingHours = roundMoney(
          Math.max(0, packageBalance - packageHoursChange),
        );
      }

      const billing = await calculateMeetingRoomBooking({
        deskId: reservation.deskId,
        attendeeCount: newAttendeeCount,
        durationHours: newDurationHours,
      });

      const subtotalAmount = roundMoney(
        Number(billing.subtotalAmount),
      );

      const discountPercent = roundMoney(
        packagePurchaseId
          ? Number(reservation.discountPercentSnapshot)
          : 0,
      );

      if (
        !Number.isFinite(discountPercent) ||
        discountPercent < 0 ||
        discountPercent > 100
      ) {
        throw new Error("Invalid meeting room discount.");
      }

      const discountAmount = roundMoney(
        subtotalAmount * (discountPercent / 100),
      );

      const roomTotal = roundMoney(
        subtotalAmount - discountAmount,
      );

      const fnbRows = await tx
        .select({
          unitPrice: bookingItems.unitPrice,
          quantity: bookingItems.quantity,
        })
        .from(bookingItems)
        .where(eq(bookingItems.bookingId, booking.id));

      const fnbTotal = roundMoney(
        fnbRows.reduce(
          (sum, item) =>
            sum + Number(item.unitPrice) * Number(item.quantity),
          0,
        ),
      );

      const grandTotal = roundMoney(
        roomTotal + fnbTotal,
      );

      await tx
        .update(meetingRoomReservations)
        .set({
          attendeeCount: newAttendeeCount,
          endAt: newEndAt,
          durationHours: newDurationHours.toFixed(2),
          hourlyRateSnapshot: billing.hourlyRate,
          subtotalAmount: subtotalAmount.toFixed(2),
          discountPercentSnapshot:
            discountPercent.toFixed(2),
          discountAmount: discountAmount.toFixed(2),
          totalAmount: roomTotal.toFixed(2),
          packageHoursUsed: packagePurchaseId
            ? newDurationHours.toFixed(2)
            : null,
          updatedAt: new Date(),
        })
        .where(eq(meetingRoomReservations.id, reservation.id));

      await tx
        .update(bookings)
        .set({
          hourlyRateSnapshot: billing.hourlyRate,
          seatCharge: subtotalAmount.toFixed(2),
          ordersTotal: fnbTotal.toFixed(2),
          discount: discountAmount.toFixed(2),
          total: grandTotal.toFixed(2),
        })
        .where(eq(bookings.id, booking.id));

      if (
        packagePurchaseId &&
        (action === "add_hours" || action === "remove_hours")
      ) {
        const packageHoursChange = roundMoney(
          newDurationHours - currentDuration,
        );

        if (packageHoursChange > 0) {
          const idempotencyKey =
            `meeting-room-adjust-hours:${reservation.id}:${newDurationHours.toFixed(2)}`;

          await tx.insert(meetingRoomPackageUsageLedger).values({
            packagePurchaseId,
            reservationId: reservation.id,
            userId: user.id,
            entryType: "usage",
            hoursDelta: `-${packageHoursChange.toFixed(2)}`,
            reason: `Additional meeting room hours for session #${reservation.id}`,
            idempotencyKey,
          });
        } else if (packageHoursChange < 0) {
          const refundedHours = roundMoney(-packageHoursChange);
          const idempotencyKey =
            `meeting-room-reduce-hours:${reservation.id}:${newDurationHours.toFixed(2)}`;

          await tx.insert(meetingRoomPackageUsageLedger).values({
            packagePurchaseId,
            reservationId: reservation.id,
            userId: user.id,
            entryType: "refund",
            hoursDelta: refundedHours.toFixed(2),
            reason: `Shorter meeting room session #${reservation.id}: ${refundedHours} hour(s) returned`,
            idempotencyKey,
          });
        }

        if ((packageRemainingHours ?? 0) <= 0) {
          await tx
            .update(customerMeetingRoomPackages)
            .set({
              status: "exhausted",
              updatedAt: new Date(),
            })
            .where(eq(customerMeetingRoomPackages.id, packagePurchaseId));
        } else if (packageHoursChange < 0) {
          // Returning hours can bring an exhausted package back to life.
          await tx
            .update(customerMeetingRoomPackages)
            .set({
              status: "active",
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(customerMeetingRoomPackages.id, packagePurchaseId),
                eq(customerMeetingRoomPackages.status, "exhausted"),
                or(
                  isNull(customerMeetingRoomPackages.expiresAt),
                  gt(customerMeetingRoomPackages.expiresAt, new Date()),
                ),
              ),
            );
        }
      }

      await tx.insert(auditLogs).values({
        userId: user.id,
        action: "meeting_room_session_adjusted",
        entityType: "meeting_room_reservation",
        entityId: reservation.id,
        details: {
          action,
          amount,
          bookingId: booking.id,
          roomId: reservation.deskId,
          customerId: booking.customerId,
          previousAttendeeCount: currentAttendees,
          newAttendeeCount,
          previousDurationHours: currentDuration,
          newDurationHours,
          previousEndAt: reservation.endAt.toISOString(),
          newEndAt: newEndAt.toISOString(),
          hourlyRate: billing.hourlyRate,
          subtotalAmount: subtotalAmount.toFixed(2),
          discountAmount: discountAmount.toFixed(2),
          roomTotal: roomTotal.toFixed(2),
          fnbTotal: fnbTotal.toFixed(2),
          grandTotal: grandTotal.toFixed(2),
          packagePurchaseId: packagePurchaseId ?? null,
          packageHoursChange: roundMoney(
            newDurationHours - currentDuration,
          ),
          packageRemainingHours,
          googleEventId:
            reservation.googleEventId ?? null,
        },
      });

      return {
        mode: "adjustment" as const,
        reservationId: reservation.id,
        bookingId: booking.id,
        action,
        amount,
        attendeeCount: newAttendeeCount,
        durationHours: newDurationHours,
        startAt: reservation.startAt,
        endAt: newEndAt,
        hourlyRate: billing.hourlyRate,
        subtotalAmount,
        discountPercent,
        discountAmount,
        roomTotal,
        fnbTotal,
        grandTotal,
        packagePurchaseId,
        packageRemainingHours,
        googleEventId:
          reservation.googleEventId ??
          null,
      };
    });

    if (result.mode === "check_in") {
      return NextResponse.json({
        ok: true,
        mode: "check_in",
        reservationId: result.reservation.id,
        bookingId: result.booking.id,
        status: result.reservation.status,
        accessCode: result.booking.accessCode,
        startAt: result.reservation.startAt.toISOString(),
        endAt: result.reservation.endAt.toISOString(),
        customer: result.customer,
      });
    }

    return NextResponse.json({
      ok: true,
      ...result,
      startAt: result.startAt.toISOString(),
      endAt: result.endAt.toISOString(),
      hourlyRate: result.hourlyRate,
      subtotalAmount: result.subtotalAmount.toFixed(2),
      discountPercent: result.discountPercent.toFixed(2),
      discountAmount: result.discountAmount.toFixed(2),
      roomTotal: result.roomTotal.toFixed(2),
      fnbTotal: result.fnbTotal.toFixed(2),
      grandTotal: result.grandTotal.toFixed(2),
      packageRemainingHours:
        result.packageRemainingHours === null
          ? null
          : result.packageRemainingHours.toFixed(2),
    });
  } catch (error) {
    for (const updated of updatedGoogleEvents) {
      try {
        await updateGoogleCalendarEvent(
          updated.calendarId,
          updated.eventId,
          updated.previous,
        );
      } catch (cleanupError) {
        console.error(
          "Failed to restore Google Calendar event after meeting room adjustment failure:",
          cleanupError,
        );
      }
    }

    const message =
      error instanceof Error
        ? error.message
        : "Could not adjust the meeting room session.";

    console.error("Meeting room session adjustment error:", error);

    return NextResponse.json(
      { error: message },
      { status: 400 },
    );
  }
}

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const user = await getCurrentUser();

    if (!user) {
      return NextResponse.json(
        { error: "Unauthorized" },
        { status: 401 },
      );
    }

    const activeShift = await ensureShiftForWork(user);

    if (!activeShift) {
      return NextResponse.json(
        {
          error:
            "Open a shift before cancelling a meeting-room reservation.",
        },
        { status: 400 },
      );
    }

    const { id } = await params;
    const reservationId = parsePositiveInteger(id);

    if (!reservationId) {
      return NextResponse.json(
        { error: "Invalid meeting room reservation id." },
        { status: 400 },
      );
    }

    const result = await db.transaction(async (tx) => {
      const [reservation] = await tx
        .select({
          id: meetingRoomReservations.id,
          deskId: meetingRoomReservations.deskId,
          customerId: meetingRoomReservations.customerId,
          bookingId: meetingRoomReservations.bookingId,
          startAt: meetingRoomReservations.startAt,
          endAt: meetingRoomReservations.endAt,
          status: meetingRoomReservations.status,
          googleEventId: meetingRoomReservations.googleEventId,
          packagePurchaseId: meetingRoomReservations.packagePurchaseId,
          packageHoursUsed: meetingRoomReservations.packageHoursUsed,
        })
        .from(meetingRoomReservations)
        .where(eq(meetingRoomReservations.id, reservationId))
        .limit(1);

      if (!reservation) {
        throw new Error("Meeting room reservation not found.");
      }

      if (
        reservation.status !== "confirmed" &&
        reservation.status !== "active"
      ) {
        throw new Error(
          `Only an upcoming or active meeting room reservation can be cancelled. Current status: "${reservation.status}".`,
        );
      }

      /*
       * An ACTIVE reservation is a customer physically in the room right
       * now, linked to a row in `bookings`. Cancelling it must also
       * remove that linked session — otherwise it stays "active" forever
       * and keeps showing up as an occupied room / active session
       * everywhere else in the app.
       */
      if (reservation.status === "active") {
        if (!reservation.bookingId) {
          throw new Error(
            "This active reservation has no linked customer session.",
          );
        }

        const [booking] = await tx
          .select({
            id: bookings.id,
            status: bookings.status,
            shiftId: bookings.shiftId,
          })
          .from(bookings)
          .where(eq(bookings.id, reservation.bookingId))
          .limit(1);

        if (booking && booking.status === "active") {
          if (!isOwner(user) && booking.shiftId !== activeShift.id) {
            throw new Error(
              "This session does not belong to your active shift.",
            );
          }

          const deletedBooking = await tx
            .delete(bookings)
            .where(
              and(
                eq(bookings.id, booking.id),
                eq(bookings.status, "active"),
              ),
            )
            .returning({ id: bookings.id });

          if (deletedBooking.length === 0) {
            throw new Error(
              "The linked session changed before cancellation could be completed.",
            );
          }
        }
        // If the booking was already gone/closed, we still proceed to
        // cancel the reservation itself below rather than getting stuck.
      }

      const [mapping] = await tx
        .select({
          calendarId: meetingRoomCalendars.calendarId,
        })
        .from(meetingRoomCalendars)
        .where(eq(meetingRoomCalendars.deskId, reservation.deskId))
        .limit(1);

      const [updatedReservation] = await tx
        .update(meetingRoomReservations)
        .set({
          status: "cancelled",
          bookingId: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(meetingRoomReservations.id, reservation.id),
            eq(meetingRoomReservations.status, reservation.status),
          ),
        )
        .returning({
          id: meetingRoomReservations.id,
          status: meetingRoomReservations.status,
          startAt: meetingRoomReservations.startAt,
          endAt: meetingRoomReservations.endAt,
        });

      if (!updatedReservation) {
        throw new Error(
          "The reservation changed before cancellation could be completed.",
        );
      }

      /*
       * Give back any package hours this reservation had already
       * consumed (hours are deducted at booking time, not at checkout).
       * Without this, a cancelled meeting room session permanently cost
       * the customer package hours for a room they never used.
       */
      if (
        reservation.packagePurchaseId &&
        Number(reservation.packageHoursUsed) > 0
      ) {
        const reversalKey = `meeting-room-cancel-reversal:${reservation.id}`;
        const [existingReversal] = await tx
          .select({ id: meetingRoomPackageUsageLedger.id })
          .from(meetingRoomPackageUsageLedger)
          .where(
            eq(
              meetingRoomPackageUsageLedger.idempotencyKey,
              reversalKey,
            ),
          )
          .limit(1);

        if (!existingReversal) {
          await tx.insert(meetingRoomPackageUsageLedger).values({
            packagePurchaseId: reservation.packagePurchaseId,
            reservationId: reservation.id,
            userId: user.id,
            entryType: "reversal",
            hoursDelta: Number(reservation.packageHoursUsed).toFixed(2),
            reason: `Cancelled meeting room reservation #${reservation.id}`,
            idempotencyKey: reversalKey,
          });
        }
      }

      await tx.insert(auditLogs).values({
        userId: user.id,
        action: "meeting_room_reservation_cancelled",
        entityType: "meeting_room_reservation",
        entityId: reservation.id,
        details: {
          roomId: reservation.deskId,
          customerId: reservation.customerId,
          wasActive: reservation.status === "active",
          startAt: reservation.startAt.toISOString(),
          endAt: reservation.endAt.toISOString(),
          googleEventId: reservation.googleEventId,
          shiftId: activeShift.id,
        },
      });

      return {
        reservation: updatedReservation,
        googleEventId: reservation.googleEventId,
        calendarId: mapping?.calendarId ?? null,
      };
    });

    let googleCalendarEventDeleted = false;

    if (result.googleEventId && result.calendarId) {
      try {
        await deleteGoogleCalendarEvent(
          result.calendarId,
          result.googleEventId,
        );
        googleCalendarEventDeleted = true;
      } catch (calendarError) {
        console.error(
          "Meeting room reservation was cancelled, but the Google Calendar event could not be removed:",
          calendarError,
        );
      }
    }

    return NextResponse.json({
      ok: true,
      reservationId: result.reservation.id,
      status: result.reservation.status,
      startAt: result.reservation.startAt.toISOString(),
      endAt: result.reservation.endAt.toISOString(),
      googleCalendarEventDeleted,
    });
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Could not cancel the meeting room reservation.";

    console.error("Meeting room reservation cancellation error:", error);

    return NextResponse.json(
      { error: message },
      { status: 400 },
    );
  }
}