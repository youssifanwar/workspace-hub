import { NextResponse } from "next/server";
import { and, eq, ne } from "drizzle-orm";

import { db } from "@/db";
import { auditLogs, customers } from "@/db/schema";
import { getCurrentUser } from "@/lib/auth";

export const dynamic = "force-dynamic";

/**
 * Update a customer's profile (name, phone, email, notes).
 *
 * This route only touches profile fields: it never moves money, never opens a
 * session and never touches a package. That is why it does not require an open
 * shift, unlike the balance/package routes next to it.
 *
 * The customer edit modal has always called PATCH /api/customers/:id, but this
 * file did not exist, so every save came back as a 404 from Next.js.
 */

function normalizePhone(value: string): string {
  const digits = value.replace(/\D/g, "");
  if (!digits) return "";
  if (digits.startsWith("0020")) return `20${digits.slice(4)}`;
  if (digits.startsWith("20")) return digits;
  if (digits.startsWith("0")) return `20${digits.slice(1)}`;
  return digits;
}

function cleanText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const customerId = Number((await params).id);
  if (!Number.isSafeInteger(customerId) || customerId <= 0) {
    return NextResponse.json({ error: "Invalid customer id." }, { status: 400 });
  }

  const body = (await req.json().catch(() => null)) as {
    name?: unknown;
    phone?: unknown;
    email?: unknown;
    notes?: unknown;
  } | null;
  if (!body) {
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  }

  const [existing] = await db
    .select({
      id: customers.id,
      name: customers.name,
      phone: customers.phone,
      phoneNormalized: customers.phoneNormalized,
      email: customers.email,
      notes: customers.notes,
    })
    .from(customers)
    .where(eq(customers.id, customerId))
    .limit(1);

  if (!existing) {
    return NextResponse.json({ error: "Customer not found." }, { status: 404 });
  }

  /* ---------------------------------------------------------------------- */
  /* NAME — any normal name saves; only the column limit (200) is enforced.  */
  /* ---------------------------------------------------------------------- */

  const name = typeof body.name === "string" ? body.name.trim() : existing.name;
  if (!name) {
    return NextResponse.json(
      { error: "Customer name is required." },
      { status: 400 },
    );
  }
  if (name.length > 200) {
    return NextResponse.json(
      { error: "Customer name is too long." },
      { status: 400 },
    );
  }

  /* ---------------------------------------------------------------------- */
  /* PHONE — validated only when it actually changes, so a name-only edit    */
  /* on a customer whose stored phone is odd still saves.                    */
  /* ---------------------------------------------------------------------- */

  const rawPhone =
    typeof body.phone === "string" ? body.phone.trim() : existing.phone.trim();

  let phone = existing.phone;
  let phoneNormalized = existing.phoneNormalized;

  if (rawPhone !== existing.phone.trim()) {
    const normalized = normalizePhone(rawPhone);
    if (normalized.length < 8 || normalized.length > 20) {
      return NextResponse.json(
        { error: "A valid phone number is required." },
        { status: 400 },
      );
    }
    phone = rawPhone;
    phoneNormalized = normalized;
  }

  /* ---------------------------------------------------------------------- */
  /* EMAIL + NOTES                                                           */
  /* ---------------------------------------------------------------------- */

  const email =
    body.email === undefined
      ? existing.email
      : typeof body.email === "string" && body.email.trim()
        ? body.email.trim().toLowerCase()
        : null;

  if (email && (email.length > 255 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
    return NextResponse.json({ error: "Invalid email." }, { status: 400 });
  }

  const notes =
    body.notes === undefined
      ? existing.notes
      : typeof body.notes === "string" && body.notes.trim()
        ? body.notes.trim().slice(0, 2000)
        : null;

  try {
    const updated = await db.transaction(async (tx) => {
      if (phoneNormalized && phoneNormalized !== existing.phoneNormalized) {
        const [duplicate] = await tx
          .select({ id: customers.id, name: customers.name })
          .from(customers)
          .where(
            and(
              eq(customers.phoneNormalized, phoneNormalized),
              ne(customers.id, customerId),
            ),
          )
          .limit(1);

        if (duplicate) {
          return { duplicate } as const;
        }
      }

      const [row] = await tx
        .update(customers)
        .set({ name, phone, phoneNormalized, email, notes, updatedAt: new Date() })
        .where(eq(customers.id, customerId))
        .returning({
          id: customers.id,
          name: customers.name,
          phone: customers.phone,
          email: customers.email,
          notes: customers.notes,
        });

      await tx.insert(auditLogs).values({
        userId: user.id,
        action: "customer_updated",
        entityType: "customer",
        entityId: customerId,
        details: {
          before: {
            name: existing.name,
            phone: existing.phone,
            email: existing.email,
            notes: existing.notes,
          },
          after: { name, phone, email, notes },
        },
      });

      return { row } as const;
    });

    if ("duplicate" in updated && updated.duplicate) {
      return NextResponse.json(
        {
          error: `A customer with this phone already exists: ${updated.duplicate.name} (#${updated.duplicate.id}).`,
        },
        { status: 409 },
      );
    }

    return NextResponse.json({
      ok: true,
      customer: "row" in updated ? updated.row : null,
    });
  } catch (error) {
    console.error("Update customer error:", error);
    return NextResponse.json(
      { error: "Could not update customer." },
      { status: 500 },
    );
  }
}
