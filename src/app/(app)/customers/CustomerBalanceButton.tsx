"use client";

import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { useFmt } from "@/lib/lang-context";

type Tx = {
  id: number;
  type: string;
  amount: number;
  balanceAfter: number;
  paymentMethod: string | null;
  note: string | null;
  createdAt: string;
};

const TYPE_LABEL: Record<string, string> = {
  deposit: "Top-up",
  topup: "Top-up",
  payment: "Paid from balance",
  spend: "Paid from balance",
  charge: "Paid from balance",
  refund: "Refund",
  adjustment: "Adjustment",
  on_account: "On account (debt)",
};

export default function CustomerBalanceButton({
  customerId,
  customerName,
  balance,
  currency,
  canAdjust,
}: {
  customerId: number;
  customerName: string;
  balance: number;
  currency: string;
  canAdjust: boolean;
}) {
  const f = useFmt();
  const tx = f.t;
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [current, setCurrent] = useState(balance);
  const [history, setHistory] = useState<Tx[]>([]);
  const [loading, setLoading] = useState(false);

  const [mode, setMode] = useState<"deposit" | "adjustment">("deposit");
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState<"cash" | "visa" | "instapay">("cash");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(`/api/customers/${customerId}/balance`, {
        cache: "no-store",
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setCurrent(Number(data.balance));
        setHistory(data.transactions ?? []);
      }
    } finally {
      setLoading(false);
    }
  }, [customerId]);

  useEffect(() => {
    if (open) {
      setError(null);
      setSuccess(null);
      void load();
    }
  }, [open, load]);

  async function submit() {
    if (saving) return;
    setError(null);
    setSuccess(null);
    const value = Number(amount);
    if (!Number.isFinite(value) || value === 0) {
      setError(tx("Enter a valid amount."));
      return;
    }
    if (mode === "deposit" && value < 0) {
      setError(tx("Top-up must be a positive amount."));
      return;
    }
    if (mode === "adjustment" && !note.trim()) {
      setError(tx("Write a note explaining the adjustment."));
      return;
    }
    setSaving(true);
    try {
      const res = await fetch(`/api/customers/${customerId}/balance`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: mode,
          amount: value,
          paymentMethod: mode === "deposit" ? method : undefined,
          note: note.trim() || undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data?.error || tx("Could not update the balance."));
        return;
      }
      setSuccess(
        mode === "deposit"
          ? (f.en ? `Added ${f.money(value)}.` : `تمت إضافة ${f.money(value)}.`)
          : tx("Balance adjusted."),
      );
      setAmount("");
      setNote("");
      await load();
      router.refresh();
    } catch {
      setError(tx("Network error. Try again."));
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <button
        type="button"
        className="btn btn-ghost text-indigo-700"
        onClick={() => setOpen(true)}
      >
        {tx("👛 الرصيد")}
      </button>

      {open &&
        typeof document !== "undefined" &&
        createPortal(
          <div className="fixed inset-0 z-[9999] bg-slate-900/60 backdrop-blur-sm grid place-items-center p-4">
            <div className="card w-full max-w-lg max-h-[90vh] overflow-y-auto p-6 space-y-5">
              <div className="flex items-start justify-between">
                <div>
                  <h2 className="text-xl font-bold">{tx("Account balance")}</h2>
                  <p className="text-sm text-slate-500">{customerName}</p>
                </div>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => {
                    setOpen(false);
                    router.refresh();
                  }}
                >
                  ✕
                </button>
              </div>

              <div className="rounded-2xl bg-gradient-to-br from-indigo-500 to-violet-600 text-white p-5">
                <div className="text-xs uppercase tracking-wide text-white/80">
                  {current < 0 ? tx("Amount owed by customer") : tx("Available balance")}
                </div>
                <div className="text-3xl font-bold tabular-nums mt-1">
                  {f.money(Math.abs(current))}
                </div>
                <div className="text-xs text-white/80 mt-1">
                  {current < 0 ? tx("Adding balance first cancels this debt.") : tx("Can be used to pay for sessions and packages.")}
                </div>
              </div>

              <div className="space-y-3">
                {canAdjust && (
                  <div className="flex gap-2">
                    <button
                      type="button"
                      className={`btn flex-1 ${mode === "deposit" ? "btn-primary" : "btn-ghost"}`}
                      onClick={() => setMode("deposit")}
                    >
                      {tx("Add money")}
                    </button>
                    <button
                      type="button"
                      className={`btn flex-1 ${mode === "adjustment" ? "btn-primary" : "btn-ghost"}`}
                      onClick={() => setMode("adjustment")}
                    >
                      {tx("Manual adjustment")}
                    </button>
                  </div>
                )}

                <div>
                  <label className="label">
                    {mode === "deposit"
                      ? (f.en ? `Amount received (${f.cur})` : `المبلغ المستلم (${f.cur})`)
                      : (f.en ? `Adjustment (${currency}, negative to deduct)` : `التعديل (${f.cur}، بالسالب للخصم)`)}
                  </label>
                  <input
                    className="input"
                    type="number"
                    step="0.01"
                    inputMode="decimal"
                    value={amount}
                    disabled={saving}
                    onChange={(e) => setAmount(e.target.value)}
                  />
                </div>

                {mode === "deposit" && (
                  <div>
                    <label className="label">{tx("Paid by")}</label>
                    <div className="grid grid-cols-3 gap-2">
                      {(["cash", "visa", "instapay"] as const).map((m) => (
                        <button
                          key={m}
                          type="button"
                          onClick={() => setMethod(m)}
                          className={`p-3 rounded-xl border font-semibold text-sm capitalize ${
                            method === m
                              ? "border-indigo-500 bg-indigo-50 text-indigo-700"
                              : "border-slate-200 hover:border-slate-300"
                          }`}
                        >
                          {m === "cash" ? "💵" : m === "visa" ? "💳" : "📱"}{" "}
                          {f.pay(m)}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <div>
                  <label className="label">
                    {tx("Note")} {mode === "adjustment" ? tx("(required)") : tx("(optional)")}
                  </label>
                  <input
                    className="input"
                    maxLength={500}
                    value={note}
                    disabled={saving}
                    onChange={(e) => setNote(e.target.value)}
                  />
                </div>

                {error && (
                  <div
                    role="alert"
                    className="text-sm text-red-600 bg-red-50 rounded-lg p-2"
                  >
                    {tx(error)}
                  </div>
                )}
                {success && (
                  <div
                    role="status"
                    className="text-sm text-emerald-700 bg-emerald-50 rounded-lg p-2"
                  >
                    {success}
                  </div>
                )}

                <button
                  type="button"
                  className="btn btn-primary w-full"
                  disabled={saving}
                  onClick={submit}
                >
                  {saving
                    ? tx("Saving…")
                    : mode === "deposit"
                      ? tx("Add to balance")
                      : tx("Apply adjustment")}
                </button>
              </div>

              <div>
                <h3 className="font-semibold mb-2">{tx("History")}</h3>
                {loading ? (
                  <p className="text-sm text-slate-400">{tx("Loading…")}</p>
                ) : history.length === 0 ? (
                  <p className="text-sm text-slate-400">{tx("No transactions yet.")}</p>
                ) : (
                  <div className="divide-soft">
                    {history.map((t) => (
                      <div
                        key={t.id}
                        className="py-2 flex items-center justify-between gap-3 text-sm"
                      >
                        <div className="min-w-0">
                          <div className="font-medium">
                            {tx(TYPE_LABEL[t.type] ?? t.type)}
                            {t.paymentMethod ? ` · ${t.paymentMethod}` : ""}
                          </div>
                          <div className="text-xs text-slate-500 truncate">
                            {new Date(t.createdAt).toLocaleString()}
                            {t.note ? ` · ${t.note}` : ""}
                          </div>
                        </div>
                        <div className="text-right shrink-0">
                          <div
                            className={`font-bold tabular-nums ${
                              t.amount >= 0 ? "text-emerald-600" : "text-rose-600"
                            }`}
                          >
                            {t.amount >= 0 ? "+" : ""}
                            {t.amount.toFixed(2)}
                          </div>
                          <div className="text-xs text-slate-400 tabular-nums">
                            = {t.balanceAfter.toFixed(2)}
                          </div>
                          <a href={`/receipt/${t.id}`} target="_blank" rel="noreferrer" className="text-xs underline text-slate-500">
                            {tx("Receipt")}
                          </a>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}