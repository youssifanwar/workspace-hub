"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useFmt } from "@/lib/lang-context";

/**
 * Renew a monthly room subscription: one more calendar month on the same
 * terms, paid into the shift of the day it is renewed.
 */
export default function RenewSubscriptionButton({
  purchaseId,
  name,
  disabled = false,
}: {
  purchaseId: number;
  name: string;
  disabled?: boolean;
}) {
  const f = useFmt();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function renew() {
    if (busy) return;

    const ok = window.confirm(
      f.en
        ? `Renew "${name}" for another month on the same terms, paid into this shift?`
        : `تجديد "${name}" لشهر تاني بنفس الشروط، والدفع بيتسجل في الشيفت الحالي؟`,
    );

    if (!ok) return;

    setBusy(true);
    setError(null);

    try {
      const res = await fetch("/api/meeting-rooms/packages/customer/renew", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ purchaseId, paymentMethod: "cash" }),
      });

      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        throw new Error(
          data?.error ||
            (f.en ? "Could not renew the subscription." : "مقدرناش نجدّد الاشتراك."),
        );
      }

      router.refresh();
    } catch (renewError) {
      setError(
        renewError instanceof Error
          ? renewError.message
          : f.en
            ? "Could not renew the subscription."
            : "مقدرناش نجدّد الاشتراك.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <button
        type="button"
        className="btn btn-ghost !border-indigo-200 !text-indigo-700 px-3 py-1 text-xs"
        onClick={() => void renew()}
        disabled={busy || disabled}
      >
        {busy ? (f.en ? "Renewing…" : "جاري التجديد…") : f.en ? "Renew" : "تجديد شهر"}
      </button>
      {error && (
        <span role="alert" className="text-[11px] font-medium text-rose-600">
          {error}
        </span>
      )}
    </div>
  );
}
