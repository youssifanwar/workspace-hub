"use client";

import {
  useEffect,
  useState,
} from "react";
import { useFmt } from "@/lib/lang-context";

/* ============================================================================
 * TYPES
 * ========================================================================== */

type PackageStatus =
  | "active"
  | "inactive";

type MeetingRoomPackage = {
  id: number;
  name: string;
  totalHours: string;
  discountPercent: string;
  price: string;
  validityDays: number | null;
  description: string | null;
  isSubscription?: boolean;
  hoursPerDay?: string | null;
  status: PackageStatus;
  createdAt: string;
  updatedAt: string;
};

type PackageForm = {
  name: string;
  totalHours: string;
  discountPercent: string;
  price: string;
  validityDays: string;
  description: string;
  /** Monthly room subscription: the price buys one month at these daily hours. */
  isSubscription: boolean;
  hoursPerDay: string;
};

/* ============================================================================
 * CONSTANTS
 * ========================================================================== */

function formatMoney(
  value: string | number,
  currency: string,
): string {
  const numberValue = Number(value);

  if (!Number.isFinite(numberValue)) {
    return `0.00 ${currency}`;
  }

  return `${numberValue.toFixed(
    2,
  )} ${currency}`;
}

function emptyForm(): PackageForm {
  return {
    name: "",
    totalHours: "10",
    discountPercent: "0",
    price: "",
    validityDays: "",
    description: "",
    isSubscription: false,
    hoursPerDay: "8",
  };
}

/* ============================================================================
 * COMPONENT
 * ========================================================================== */

export default function MeetingRoomPackagesAdmin({
  currency,
}: {
  currency: string;
}) {
  const f = useFmt();
  const tx = f.t;
  const [
    packages,
    setPackages,
  ] = useState<
    MeetingRoomPackage[]
  >([]);

  const [
    loading,
    setLoading,
  ] = useState(true);

  const [
    saving,
    setSaving,
  ] = useState(false);

  const [
    error,
    setError,
  ] = useState<string | null>(
    null,
  );

  const [
    success,
    setSuccess,
  ] = useState<string | null>(
    null,
  );

  const [
    adding,
    setAdding,
  ] = useState(false);

  const [
    form,
    setForm,
  ] = useState<PackageForm>(
    emptyForm(),
  );

  const [
    editingId,
    setEditingId,
  ] = useState<number | null>(
    null,
  );

  const [
    editingForm,
    setEditingForm,
  ] = useState<
    Record<number, PackageForm>
  >({});

  /* --------------------------------------------------------------------------
   * FETCH PACKAGES
   * ------------------------------------------------------------------------ */

  async function loadPackages() {
    setLoading(true);
    setError(null);

    try {
      const response =
        await fetch(
          "/api/meeting-rooms/packages",
          {
            method: "GET",
            cache: "no-store",
          },
        );

      const data =
        await response
          .json()
          .catch(() => ({}));

      if (!response.ok) {
        setError(
          data.error ||
            (f.en ? `Could not load packages (HTTP ${response.status}).` : `مقدرناش نحمّل الباقات (HTTP ${response.status}).`),
        );

        return;
      }

      setPackages(
        Array.isArray(
          data.packages,
        )
          ? data.packages
          : [],
      );
    } catch (requestError) {
      console.error(
        "Load meeting room packages error:",
        requestError,
      );

      setError(
        tx("Could not connect to the server."),
      );
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadPackages();
  }, []);

  /* --------------------------------------------------------------------------
   * CLEAR MESSAGES
   * ------------------------------------------------------------------------ */

  function clearMessages() {
    setError(null);
    setSuccess(null);
  }

  /* --------------------------------------------------------------------------
   * FORM UPDATE
   * ------------------------------------------------------------------------ */

  function updateForm(
    field: keyof PackageForm,
    value: string,
  ) {
    setForm(
      (current) => ({
        ...current,
        [field]: value,
      }),
    );
  }

  function updateEditingForm(
    packageId: number,
    field: keyof PackageForm,
    value: string,
  ) {
    setEditingForm(
      (current) => ({
        ...current,

        [packageId]: {
          ...(current[packageId] ??
            emptyForm()),

          [field]: value,
        },
      }),
    );
  }

  /* --------------------------------------------------------------------------
   * START EDIT
   * ------------------------------------------------------------------------ */

  function startEdit(
    pkg: MeetingRoomPackage,
  ) {
    clearMessages();

    setEditingId(pkg.id);

    setEditingForm(
      (current) => ({
        ...current,

        [pkg.id]: {
          name: pkg.name,
          totalHours: String(
            Number(pkg.totalHours),
          ),
          discountPercent: String(Number(pkg.discountPercent ?? 0)),
          price: String(
            Number(pkg.price),
          ),
          validityDays:
            pkg.validityDays ===
            null
              ? ""
              : String(
                  pkg.validityDays,
                ),
          description:
            pkg.description ??
            "",
          isSubscription: Boolean(pkg.isSubscription),
          hoursPerDay:
            pkg.hoursPerDay === null || pkg.hoursPerDay === undefined
              ? ""
              : String(Number(pkg.hoursPerDay)),
        },
      }),
    );
  }

  /* --------------------------------------------------------------------------
   * CANCEL EDIT
   * ------------------------------------------------------------------------ */

  function cancelEdit() {
    setEditingId(null);
  }

  /* --------------------------------------------------------------------------
   * VALIDATE FORM
   * ------------------------------------------------------------------------ */

  function validateForm(
    currentForm: PackageForm,
  ): string | null {
    const name =
      currentForm.name.trim();

    if (name.length < 2) {
      return "Package name is required.";
    }

    if (name.length > 200) {
      return "Package name is too long.";
    }

    if (currentForm.isSubscription) {
      const hoursPerDay = Number(currentForm.hoursPerDay);

      if (!Number.isInteger(hoursPerDay) || hoursPerDay <= 0) {
        return "Hours per day must be a positive whole number.";
      }
    } else {
      const totalHours =
        Number(
          currentForm.totalHours,
        );

      if (!Number.isInteger(totalHours) || totalHours <= 0) {
        return "Package hours must be a positive whole number.";
      }
    }

    const discountPercent = currentForm.discountPercent.trim() === ""
      ? 0
      : Number(currentForm.discountPercent);
    if (!Number.isFinite(discountPercent) || discountPercent < 0 || discountPercent > 100) {
      return "Discount must be between 0 and 100 percent (use 0 for no discount).";
    }

    const price =
      Number(
        currentForm.price,
      );

    if (
      !Number.isFinite(
        price,
      ) ||
      price <= 0
    ) {
      return "Package price must be greater than zero.";
    }

    if (
      currentForm.validityDays.trim() !==
      ""
    ) {
      const validityDays =
        Number(
          currentForm.validityDays,
        );

      if (
        !Number.isInteger(
          validityDays,
        ) ||
        validityDays <= 0
      ) {
        return "Validity days must be a positive whole number.";
      }
    }

    return null;
  }

  /* --------------------------------------------------------------------------
   * CREATE PACKAGE
   * ------------------------------------------------------------------------ */

  async function createPackage() {
    clearMessages();

    const validation =
      validateForm(
        form,
      );

    if (validation) {
      setError(
        validation,
      );

      return;
    }

    const totalHours =
      Number(
        form.totalHours,
      );

    const discountPercent = Number(form.discountPercent || 0);

    setSaving(true);

    try {
      const response =
        await fetch(
          "/api/meeting-rooms/packages",
          {
            method: "POST",

            headers: {
              "Content-Type":
                "application/json",
            },

            body:
              JSON.stringify({
                name:
                  form.name.trim(),

                totalHours,

                isSubscription: form.isSubscription,

                hoursPerDay: form.isSubscription
                  ? Number(form.hoursPerDay)
                  : undefined,

                discountPercent,

                price: Number(
                  form.price,
                ),

                validityDays:
                  form.validityDays.trim() ===
                  ""
                    ? null
                    : Number(
                        form.validityDays,
                      ),

                description:
                  form.description.trim() ||
                  null,
              }),
          },
        );

      const data =
        await response
          .json()
          .catch(() => ({}));

      if (!response.ok) {
        setError(
          data.error ||
            (f.en ? `Could not create package (HTTP ${response.status}).` : `مقدرناش ننشئ الباقة (HTTP ${response.status}).`),
        );

        return;
      }

      setAdding(false);

      setForm(
        emptyForm(),
      );

      setSuccess(
        tx("Meeting room package created successfully."),
      );

      await loadPackages();
    } catch (requestError) {
      console.error(
        "Create meeting room package error:",
        requestError,
      );

      setError(
        tx("Could not connect to the server."),
      );
    } finally {
      setSaving(false);
    }
  }

  /* --------------------------------------------------------------------------
   * SAVE EDIT
   * ------------------------------------------------------------------------ */

  async function saveEdit(
    pkg: MeetingRoomPackage,
  ) {
    clearMessages();

    const edit =
      editingForm[
        pkg.id
      ];

    if (!edit) {
      setError(
        tx("Could not load the package for editing."),
      );

      return;
    }

    const validation =
      validateForm(
        edit,
      );

    if (validation) {
      setError(
        validation,
      );

      return;
    }

    const totalHours =
      Number(
        edit.totalHours,
      );

    const discountPercent = Number(edit.discountPercent || 0);

    setSaving(true);

    try {
      const response =
        await fetch(
          "/api/meeting-rooms/packages",
          {
            method: "PATCH",

            headers: {
              "Content-Type":
                "application/json",
            },

            body:
              JSON.stringify({
                id: pkg.id,

                name:
                  edit.name.trim(),

                totalHours,

                isSubscription: form.isSubscription,

                hoursPerDay: form.isSubscription
                  ? Number(form.hoursPerDay)
                  : undefined,

                discountPercent,

                price: Number(
                  edit.price,
                ),

                validityDays:
                  edit.validityDays.trim() ===
                  ""
                    ? null
                    : Number(
                        edit.validityDays,
                      ),

                description:
                  edit.description.trim() ||
                  null,
              }),
          },
        );

      const data =
        await response
          .json()
          .catch(() => ({}));

      if (!response.ok) {
        setError(
          data.error ||
            (f.en ? `Could not update package (HTTP ${response.status}).` : `مقدرناش نحدّث الباقة (HTTP ${response.status}).`),
        );

        return;
      }

      setEditingId(
        null,
      );

      setSuccess(
        tx("Meeting room package updated successfully."),
      );

      await loadPackages();
    } catch (requestError) {
      console.error(
        "Update meeting room package error:",
        requestError,
      );

      setError(
        tx("Could not connect to the server."),
      );
    } finally {
      setSaving(false);
    }
  }

  /* --------------------------------------------------------------------------
   * TOGGLE STATUS
   * ------------------------------------------------------------------------ */

  async function toggleStatus(
    pkg: MeetingRoomPackage,
  ) {
    clearMessages();

    const nextStatus: PackageStatus =
      pkg.status ===
      "active"
        ? "inactive"
        : "active";

    const confirmed =
      window.confirm(
        pkg.status ===
          "active"
          ? (f.en ? `Deactivate "${pkg.name}"? Existing customer purchases will remain unchanged.` : `إيقاف "${pkg.name}"؟ مشتريات العملاء الحالية مش هتتغير.`)
          : (f.en ? `Activate "${pkg.name}"?` : `تفعيل "${pkg.name}"؟`),
      );

    if (!confirmed) {
      return;
    }

    setSaving(true);

    try {
      const response =
        await fetch(
          "/api/meeting-rooms/packages",
          {
            method: "PATCH",

            headers: {
              "Content-Type":
                "application/json",
            },

            body:
              JSON.stringify({
                id: pkg.id,
                status:
                  nextStatus,
              }),
          },
        );

      const data =
        await response
          .json()
          .catch(() => ({}));

      if (!response.ok) {
        setError(
          data.error ||
            (f.en ? `Could not change package status (HTTP ${response.status}).` : `مقدرناش نغيّر حالة الباقة (HTTP ${response.status}).`),
        );

        return;
      }

      setSuccess(
        `"${pkg.name}" ${
          nextStatus ===
          "active"
            ? "activated"
            : "deactivated"
        } successfully.`,
      );

      await loadPackages();
    } catch (requestError) {
      console.error(
        "Toggle meeting room package status error:",
        requestError,
      );

      setError(
        tx("Could not connect to the server."),
      );
    } finally {
      setSaving(false);
    }
  }

  /* --------------------------------------------------------------------------
   * RENDER
   * ------------------------------------------------------------------------ */

  return (
    <div className="space-y-5">
      {/* HEADER */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h3 className="font-bold text-slate-900">
            {tx("🎟️ Meeting Room Packages")}
          </h3>

          <p className="text-sm text-slate-500 mt-1">
            {tx("Create your own meeting-room packages: choose any whole-hour amount, set the selling price, and optionally apply a discount. Customer purchases keep their historical price and hour snapshots.")}
          </p>
        </div>

        <button
          type="button"
          className="btn btn-primary"
          onClick={() => {
            clearMessages();
            setAdding(
              true,
            );
            setForm(
              emptyForm(),
            );
          }}
          disabled={
            saving
          }
        >
          {tx("+ Add package")}
        </button>
      </div>

      <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4 text-sm text-slate-600">
        <div className="font-semibold text-slate-800">{tx("Flexible package setup")}</div>
        <p className="mt-1">{f.en ? "Hours and prices are fully customizable. Discount defaults to 0% and is never forced; use it only when you choose to offer one. You can create multiple packages with the same number of hours." : "الساعات والأسعار تتظبط بالكامل. الخصم الافتراضي 0% ومش بيتفرض أبدًا، استخدمه لما تحب تقدّم خصم. تقدر تعمل أكتر من باقة بنفس عدد الساعات."}</p>
      </div>

      {/* MESSAGES */}
      {error && (
        <div className="rounded-2xl border border-red-200 bg-red-50 p-4 text-sm text-red-700 whitespace-pre-wrap">
          {tx(error)}
        </div>
      )}

      {success && (
        <div className="rounded-2xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-700">
          {success}
        </div>
      )}

      {/* ADD FORM */}
      {adding && (
        <div className="rounded-2xl border border-slate-200 bg-white p-5">
          <div className="flex items-center justify-between mb-4">
            <div>
              <div className="font-bold text-slate-900">
                {tx("Add package")}
              </div>

              <div className="text-xs text-slate-500 mt-1">
                {tx("Create a package with your own number of hours and price. Discount is optional and defaults to 0%.")}
              </div>
            </div>

            <button
              type="button"
              className="text-slate-400 hover:text-slate-700 text-xl"
              onClick={() => {
                setAdding(
                  false,
                );
                clearMessages();
              }}
              disabled={
                saving
              }
            >
              ×
            </button>
          </div>

          <div className="grid md:grid-cols-2 gap-4">
            <div>
              <label className="label">
                {tx("Package name")}
              </label>

              <input
                className="input"
                value={
                  form.name
                }
                onChange={(
                  event,
                ) =>
                  updateForm(
                    "name",
                    event.target
                      .value,
                  )
                }
                placeholder={tx("e.g. Meeting Room — 12 Hours")}
                disabled={
                  saving
                }
              />
            </div>

            <label className="flex items-start gap-3 rounded-xl border border-slate-200 p-3">
              <input
                type="checkbox"
                className="mt-1"
                checked={form.isSubscription}
                onChange={(event) =>
                  setForm((current) => ({
                    ...current,
                    isSubscription: event.target.checked,
                  }))
                }
                disabled={saving}
              />
              <span>
                <span className="block text-sm font-bold text-slate-800">
                  {f.en ? "Monthly subscription" : "اشتراك شهري"}
                </span>
                <span className="block text-xs text-slate-500 mt-1">
                  {f.en
                    ? "The price buys one month from the day it is sold, with these hours each day. Renewing repeats the same terms."
                    : "السعر بيجيب شهر من يوم البيع، وكل يوم فيه الساعات دي. والتجديد بيكرر نفس الشروط."}
                </span>
              </span>
            </label>

            {form.isSubscription ? (
              <div>
                <label className="label">{f.en ? "Hours per day" : "ساعات في اليوم"}</label>
                <input
                  className="input"
                  type="number"
                  min={1}
                  step={1}
                  value={form.hoursPerDay}
                  onChange={(event) => updateForm("hoursPerDay", event.target.value)}
                  placeholder="8"
                  disabled={saving}
                />
              </div>
            ) : (
              <div>
                <label className="label">{tx("Package hours")}</label>
                <input
                  className="input"
                  type="number"
                  min={1}
                  step={1}
                  value={form.totalHours}
                  onChange={(event) => updateForm("totalHours", event.target.value)}
                  placeholder={tx("e.g. 6, 12, 25")}
                  disabled={saving}
                />
              </div>
            )}

            <div>
              <label className="label">
                Selling price (
                {currency}
                )
              </label>

              <input
                className="input"
                type="number"
                min="0.01"
                step="0.01"
                value={
                  form.price
                }
                onChange={(
                  event,
                ) =>
                  updateForm(
                    "price",
                    event.target
                      .value,
                  )
                }
                placeholder={tx("Enter selling price")}
                disabled={
                  saving
                }
              />
            </div>

            <div>
              <label className="label">{tx("Optional discount (%)")}</label>
              <input
                className="input"
                type="number"
                min="0"
                max="100"
                step="0.5"
                value={form.discountPercent}
                onChange={(event) => updateForm("discountPercent", event.target.value)}
                placeholder="0"
                disabled={saving}
              />
              <p className="text-xs text-slate-500 mt-1">{tx("Keep it at 0 if the package has no discount.")}</p>
            </div>

            <div>
              <label className="label">
                {tx("Validity days")}
              </label>

              <input
                className="input"
                type="number"
                min={1}
                step={1}
                value={
                  form.validityDays
                }
                onChange={(
                  event,
                ) =>
                  updateForm(
                    "validityDays",
                    event.target
                      .value,
                  )
                }
                placeholder={tx("Leave empty for no expiry")}
                disabled={
                  saving
                }
              />
            </div>

            <div className="md:col-span-2">
              <label className="label">
                {tx("Description")}
              </label>

              <textarea
                className="input min-h-24"
                value={
                  form.description
                }
                onChange={(
                  event,
                ) =>
                  updateForm(
                    "description",
                    event.target
                      .value,
                  )
                }
                placeholder={tx("Optional description")}
                disabled={
                  saving
                }
              />
            </div>
          </div>

          <div className="flex gap-2 mt-5">
            <button
              type="button"
              className="btn btn-ghost flex-1"
              onClick={() => {
                setAdding(
                  false,
                );
                clearMessages();
              }}
              disabled={
                saving
              }
            >
              {tx("Cancel")}
            </button>

            <button
              type="button"
              className="btn btn-primary flex-1"
              onClick={() =>
                void createPackage()
              }
              disabled={
                saving
              }
            >
              {saving
                ? tx("Saving...")
                : tx("Create package")}
            </button>
          </div>
        </div>
      )}

      {/* PACKAGE LIST */}
      <div className="overflow-x-auto">
        {loading ? (
          <div className="rounded-2xl border border-slate-200 p-6 text-sm text-slate-500">
            {tx("Loading meeting room packages...")}
          </div>
        ) : packages.length ===
          0 ? (
          <div className="rounded-2xl border border-slate-200 p-6">
            <div className="font-semibold text-slate-800">
              {tx("No meeting room packages configured.")}
            </div>

            <div className="text-sm text-slate-500 mt-1">
              {tx("Create a package with any whole-hour amount and your own selling price.")}
            </div>
          </div>
        ) : (
          <table className="w-full text-sm">
            <thead className="text-xs text-slate-500 uppercase text-left">
              <tr>
                <th className="py-3 pr-4">
                  {tx("Package")}
                </th>

                <th className="py-3 pr-4">
                  {tx("Hours")}
                </th>

                <th className="py-3 pr-4">
                  {tx("Discount")}
                </th>

                <th className="py-3 pr-4">
                  {tx("Price")}
                </th>

                <th className="py-3 pr-4">
                  {tx("Validity")}
                </th>

                <th className="py-3 pr-4">
                  {tx("Status")}
                </th>

                <th className="py-3 text-right">
                  {tx("Actions")}
                </th>
              </tr>
            </thead>

            <tbody>
              {packages.map(
                (pkg) => {
                  const editing =
                    editingId ===
                    pkg.id;

                  const edit =
                    editingForm[
                      pkg.id
                    ];

                  return (
                    <tr
                      key={
                        pkg.id
                      }
                      className="border-t border-slate-100 align-top"
                    >
                      {/* PACKAGE */}
                      <td className="py-4 pr-4 min-w-64">
                        {editing &&
                        edit ? (
                          <div className="space-y-2">
                            <input
                              className="input !py-1 w-full"
                              value={
                                edit.name
                              }
                              onChange={(
                                event,
                              ) =>
                                updateEditingForm(
                                  pkg.id,
                                  "name",
                                  event
                                    .target
                                    .value,
                                )
                              }
                              disabled={
                                saving
                              }
                            />

                            <textarea
                              className="input !py-1 w-full min-h-20"
                              value={
                                edit.description
                              }
                              onChange={(
                                event,
                              ) =>
                                updateEditingForm(
                                  pkg.id,
                                  "description",
                                  event
                                    .target
                                    .value,
                                )
                              }
                              placeholder={tx("Description")}
                              disabled={
                                saving
                              }
                            />
                          </div>
                        ) : (
                          <div>
                            <div className="font-semibold text-slate-900">
                              {
                                pkg.name
                              }
                            </div>

                            {pkg.description && (
                              <div className="text-xs text-slate-500 mt-1">
                                {
                                  pkg.description
                                }
                              </div>
                            )}
                          </div>
                        )}
                      </td>

                      {/* HOURS */}
                      <td className="py-4 pr-4 min-w-28">
                        {editing &&
                        edit ? (
                          <input
                            className="input !py-1 w-24"
                            type="number"
                            min={1}
                            step={1}
                            value={edit.totalHours}
                            onChange={(event) => updateEditingForm(pkg.id, "totalHours", event.target.value)}
                            disabled={saving}
                          />
                        ) : (
                          <span>
                            {
                              Number(
                                pkg.totalHours,
                              )
                            }{" "}
                            h
                          </span>
                        )}
                      </td>

                      {/* OPTIONAL DISCOUNT */}
                      <td className="py-4 pr-4 min-w-28">
                        {editing && edit ? (
                          <input
                            className="input !py-1 w-24"
                            type="number"
                            min="0"
                            max="100"
                            step="0.5"
                            value={edit.discountPercent}
                            onChange={(event) => updateEditingForm(pkg.id, "discountPercent", event.target.value)}
                            disabled={saving}
                          />
                        ) : (
                          <span className={Number(pkg.discountPercent) > 0 ? "font-semibold text-emerald-700" : "text-slate-400"}>
                            {Number(pkg.discountPercent) > 0 ? `${Number(pkg.discountPercent)}%` : tx("None")}
                          </span>
                        )}
                      </td>

                      {/* PRICE */}
                      <td className="py-4 pr-4 min-w-32">
                        {editing &&
                        edit ? (
                          <input
                            className="input !py-1 w-32"
                            type="number"
                            min="0.01"
                            step="0.01"
                            value={
                              edit.price
                            }
                            onChange={(
                              event,
                            ) =>
                              updateEditingForm(
                                pkg.id,
                                "price",
                                event
                                  .target
                                  .value,
                              )
                            }
                            disabled={
                              saving
                            }
                          />
                        ) : (
                          <span className="font-semibold">
                            {formatMoney(
                              pkg.price,
                              currency,
                            )}
                          </span>
                        )}
                      </td>

                      {/* VALIDITY */}
                      <td className="py-4 pr-4 min-w-36">
                        {editing &&
                        edit ? (
                          <input
                            className="input !py-1 w-32"
                            type="number"
                            min={1}
                            step={1}
                            value={
                              edit.validityDays
                            }
                            onChange={(
                              event,
                            ) =>
                              updateEditingForm(
                                pkg.id,
                                "validityDays",
                                event
                                  .target
                                  .value,
                              )
                            }
                            placeholder={tx("No expiry")}
                            disabled={
                              saving
                            }
                          />
                        ) : (
                          <span>
                            {pkg.validityDays ===
                            null
                              ? tx("No expiry")
                              : `${pkg.validityDays} ${tx("days")}`}
                          </span>
                        )}
                      </td>

                      {/* STATUS */}
                      <td className="py-4 pr-4">
                        <span
                          className={`badge ${
                            pkg.status ===
                            "active"
                              ? "badge-green"
                              : "badge-red"
                          }`}
                        >
                          {pkg.status ===
                          "active"
                            ? tx("Active")
                            : tx("Inactive")}
                        </span>
                      </td>

                      {/* ACTIONS */}
                      <td className="py-4 text-right">
                        {editing &&
                        edit ? (
                          <div className="flex justify-end gap-1">
                            <button
                              type="button"
                              className="btn btn-success !py-1 !px-2 text-xs"
                              onClick={() =>
                                void saveEdit(
                                  pkg,
                                )
                              }
                              disabled={
                                saving
                              }
                            >
                              {saving
                                ? tx("Saving...")
                                : tx("Save")}
                            </button>

                            <button
                              type="button"
                              className="btn btn-ghost !py-1 !px-2 text-xs"
                              onClick={
                                cancelEdit
                              }
                              disabled={
                                saving
                              }
                            >
                              {tx("Cancel")}
                            </button>
                          </div>
                        ) : (
                          <div className="flex justify-end gap-1">
                            <button
                              type="button"
                              className="btn btn-ghost !py-1 !px-2 text-xs"
                              onClick={() =>
                                startEdit(
                                  pkg,
                                )
                              }
                              disabled={
                                saving
                              }
                            >
                              {tx("✏️ Edit")}
                            </button>

                            <button
                              type="button"
                              className="btn btn-ghost !py-1 !px-2 text-xs"
                              onClick={() =>
                                void toggleStatus(
                                  pkg,
                                )
                              }
                              disabled={
                                saving
                              }
                            >
                              {pkg.status ===
                              "active"
                                ? tx("Deactivate")
                                : tx("Activate")}
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                },
              )}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}