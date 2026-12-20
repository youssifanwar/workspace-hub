"use client";

import {
  useEffect,
  useMemo,
  useState,
} from "react";

import { useRouter } from "next/navigation";

import EditArrivalTime from "./EditArrivalTime";
import { useFmt } from "@/lib/lang-context";

type Booking = {
  id: number;

  customerName: string;

  customerBalance: number;

  customerPhone: string;

  deskName: string;

  deskType:
    | "desk"
    | "meeting_room";

  checkedInAt: string;

  hourlyRate: string;

  ordersTotal: string;

  discount: string;

  billingMode:
    | "regular"
    | "package";

  subscriptionId:
    | number
    | null;

  subscriptionHoursUsed:
    | string
    | null;
};

type Subscription = {
  id: number;

  packageName: string;

  totalHours: number;

  price: number;

  validityDays:
    | number
    | null;

  startsAt: string;

  expiresAt:
    | string
    | null;

  remainingHours: number;
};

type Item = {
  id: number;

  name: string;

  unitPrice: string;

  quantity: number;
};

type GroupedItem = Item & {
  itemIds: number[];
};

type Category = {
  id: number;

  name: string;

  icon: string;
};

type Product = {
  id: number;

  categoryId: number;

  name: string;

  price: string;

  imageUrl:
    | string
    | null;

  icon: string;
};

type CustomerSessionPricing = {
  /** Any number of { hours, price } tiers, sorted ascending by hours. */
  tiers: Array<{ hours: number; price: number }>;
  dayPass: number;
};

/*
 * This is a client component, so it can't import the server-only
 * `@/lib/settings` module (it pulls in the database client). This mirrors
 * the pure math from `calculateCustomerSessionSeatCharge` there — the
 * cheapest tier whose hours cover the session, or the day-pass rate once
 * the session runs past every tier. No hour count is hardcoded; it reads
 * entirely from the `pricing.tiers` the server sent down.
 */
function calculateSessionPrice(
  billableHours: number,
  pricing: CustomerSessionPricing,
) {
  const sorted = [...pricing.tiers].sort((a, b) => a.hours - b.hours);
  for (const tier of sorted) {
    if (billableHours <= tier.hours) {
      return { seatCharge: tier.price, pricingType: "hour" as const };
    }
  }
  return { seatCharge: pricing.dayPass, pricingType: "day" as const };
}

export default function BookingView({
  booking,

  subscription,

  items: initialItems,

  categories,

  products,

  currency,

  sessionPricing,
}: {
  booking: Booking;

  subscription:
    | Subscription
    | null;

  items: Item[];

  categories: Category[];

  products: Product[];

  currency: string;

  sessionPricing: CustomerSessionPricing;
}) {
  const f = useFmt();
  const tx = f.t;
  const router =
    useRouter();

  const [items, setItems] =
    useState<Item[]>(
      initialItems,
    );

  const [activeCat, setActiveCat] =
    useState<number | null>(
      categories[0]?.id ??
        null,
    );

  const [now, setNow] =
    useState<Date>(
      new Date(),
    );

  const [busy, setBusy] =
    useState(false);

  const [itemsError, setItemsError] =
    useState<string | null>(
      null,
    );

  const [checkoutOpen, setCheckoutOpen] =
    useState(false);

  const [discount, setDiscount] =
    useState(
      booking.discount,
    );

  useEffect(() => {
    const timer =
      setInterval(() => {
        setNow(
          new Date(),
        );
      }, 1000);

    return () =>
      clearInterval(
        timer,
      );
  }, []);

  const startedAt =
    new Date(
      booking.checkedInAt,
    );

  const durationMs =
    Math.max(
      0,
      now.getTime() -
        startedAt.getTime(),
    );

  const durationH =
    durationMs /
    3_600_000;

  const billableHours =
    Math.max(
      1,
      Math.ceil(
        durationH,
      ),
    );

  const isPackage =
    booking.billingMode ===
    "package";

  const regularPricing =
    calculateSessionPrice(
      billableHours,
      sessionPricing,
    );

  const seatCharge =
    isPackage
      ? 0
      : regularPricing.seatCharge;

  const groupedItems =
    useMemo<GroupedItem[]>(
      () => {
        const groups =
          new Map<
            string,
            GroupedItem
          >();

        for (const item of items) {
          const normalizedName =
            item.name
              .trim()
              .toLowerCase();

          const normalizedPrice =
            parseFloat(
              item.unitPrice,
            ).toFixed(2);

          const key =
            `${normalizedName}__${normalizedPrice}`;

          const existing =
            groups.get(
              key,
            );

          if (existing) {
            existing.quantity +=
              item.quantity;

            existing.itemIds.push(
              item.id,
            );
          } else {
            groups.set(
              key,
              {
                ...item,

                itemIds: [
                  item.id,
                ],
              },
            );
          }
        }

        return Array.from(
          groups.values(),
        );
      },
      [items],
    );

  const ordersTotal =
    groupedItems.reduce(
      (
        sum,
        item,
      ) =>
        sum +
        item.quantity *
          parseFloat(
            item.unitPrice,
          ),

      0,
    );

  const discountAmt =
    parseFloat(
      discount || "0",
    ) || 0;

  const total =
    Math.max(
      0,
      seatCharge +
        ordersTotal -
        discountAmt,
    );

  const packageRemaining =
    subscription?.remainingHours ??
    null;

  const packageEnough =
    !isPackage ||
    packageRemaining ===
      null ||
    packageRemaining >=
      billableHours;

  const filteredProducts =
    useMemo(
      () =>
        products.filter(
          (product) =>
            activeCat
              ? product.categoryId ===
                activeCat
              : true,
        ),

      [
        products,
        activeCat,
      ],
    );

  async function addProduct(
    product: Product,
  ) {
    setBusy(true);

    try {
      const response =
        await fetch(
          `/api/bookings/${booking.id}/items`,
          {
            method:
              "POST",

            headers: {
              "Content-Type":
                "application/json",
            },

            body: JSON.stringify({
              productId:
                product.id,

              quantity: 1,
            }),
          },
        );

      if (!response.ok) {
        return;
      }

      const data =
        (await response.json()) as {
          item: Item;
        };

      setItems((previous) => {
        const existing =
          previous.find(
            (item) =>
              item.name ===
                data.item
                  .name &&
              parseFloat(
                item.unitPrice,
              ) ===
                parseFloat(
                  data.item
                    .unitPrice,
                ),
          );

        if (existing) {
          return previous.map(
            (item) =>
              item.id ===
              existing.id
                ? {
                    ...item,

                    quantity:
                      item.quantity +
                      data.item
                        .quantity,
                  }
                : item,
          );
        }

        return [
          ...previous,
          data.item,
        ];
      });
    } finally {
      setBusy(false);
    }
  }

  async function updateItem(
    id: number,
    quantity: number,
  ) {
    setBusy(true);

    try {
      if (
        quantity <= 0
      ) {
        const response =
          await fetch(
            `/api/bookings/${booking.id}/items?itemId=${id}`,
            {
              method:
                "DELETE",
            },
          );

        if (response.ok) {
          setItems(
            (previous) =>
              previous.filter(
                (item) =>
                  item.id !==
                  id,
              ),
          );
        }

        return;
      }

      const response =
        await fetch(
          `/api/bookings/${booking.id}/items`,
          {
            method:
              "PATCH",

            headers: {
              "Content-Type":
                "application/json",
            },

            body: JSON.stringify({
              itemId: id,

              quantity,
            }),
          },
        );

      if (response.ok) {
        setItems(
          (previous) =>
            previous.map(
              (item) =>
                item.id ===
                id
                  ? {
                      ...item,

                      quantity,
                    }
                  : item,
            ),
        );
      }
    } finally {
      setBusy(false);
    }
  }

  /*
   * The list groups rows that share a name and price, so one visible line can
   * be several booking_items rows. Set the group total on the first row and
   * drop the rest, instead of setting one row and leaving the others behind.
   */
  async function updateGroupedItem(
    item: GroupedItem,
    quantity: number,
  ) {
    if (busy) {
      return;
    }

    const ids =
      item.itemIds.length > 0
        ? item.itemIds
        : [item.id];

    const target =
      Math.max(
        0,
        quantity,
      );

    setBusy(true);
    setItemsError(null);

    try {
      const remove = async (
        id: number,
      ) => {
        const response =
          await fetch(
            `/api/bookings/${booking.id}/items?itemId=${id}`,
            {
              method:
                "DELETE",
            },
          );

        if (!response.ok) {
          const data =
            (await response
              .json()
              .catch(() => ({}))) as {
              error?: string;
            };

          throw new Error(
            data.error ||
              `HTTP ${response.status}`,
          );
        }
      };

      if (target === 0) {
        for (const id of ids) {
          await remove(id);
        }

        setItems(
          (previous) =>
            previous.filter(
              (entry) =>
                !ids.includes(
                  entry.id,
                ),
            ),
        );

        return;
      }

      const [
        keepId,
        ...extraIds
      ] = ids;

      for (const id of extraIds) {
        await remove(id);
      }

      const response =
        await fetch(
          `/api/bookings/${booking.id}/items`,
          {
            method:
              "PATCH",

            headers: {
              "Content-Type":
                "application/json",
            },

            body: JSON.stringify({
              itemId:
                keepId,

              quantity:
                target,
            }),
          },
        );

      if (!response.ok) {
        const data =
          (await response
            .json()
            .catch(() => ({}))) as {
            error?: string;
          };

        throw new Error(
          data.error ||
            `HTTP ${response.status}`,
        );
      }

      setItems(
        (previous) =>
          previous
            .filter(
              (entry) =>
                !extraIds.includes(
                  entry.id,
                ),
            )
            .map(
              (entry) =>
                entry.id ===
                keepId
                  ? {
                      ...entry,

                      quantity:
                        target,
                    }
                  : entry,
            ),
      );
    } catch (updateError) {
      setItemsError(
        updateError instanceof
          Error
          ? f.en
            ? `Could not update the order: ${updateError.message}`
            : `مقدرناش نعدل الطلب: ${updateError.message}`
          : tx("Could not update the order."),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid lg:grid-cols-[1fr_400px] gap-6">
      <div className="space-y-4">

        <div className="card p-4">
          <div className="flex items-center justify-between flex-wrap gap-4">
            <div>
              <div className="text-xs uppercase text-slate-500 font-semibold">
                {tx("Active Session")}
              </div>

              <div className="flex items-center gap-3 mt-1">
                <div className="w-10 h-10 rounded-full bg-indigo-100 text-indigo-700 grid place-items-center font-bold">
                  {booking.customerName
                    .charAt(0)
                    .toUpperCase()}
                </div>

                <div>
                  <div className="font-bold">
                    {
                      booking.customerName
                    }
                  </div>

                  <div className="text-xs text-slate-500">
                    📞{" "}
                    {
                      booking.customerPhone
                    }

                    {" · "}

                    {tx("Session")} #
                    {
                      booking.id
                    }
                  </div>
                </div>
              </div>
            </div>

            <div className="text-right">
              <div className="text-xs uppercase text-slate-500 font-semibold">
                {tx("Time")}
              </div>

              <div className="text-2xl font-bold tabular-nums">
                {formatDur(
                  durationMs,
                )}
              </div>

              {isPackage ? (
                <div className="mt-2 inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-indigo-50 text-indigo-700 text-xs font-bold">
                  {tx("📦 Package")}
                </div>
              ) : (
                <div className="text-xs font-semibold text-indigo-600 mt-1">
                  {regularPricing.pricingType ===
                  "day"
                    ? `${tx("Day Pass")} · ${sessionPricing.dayPass.toFixed(2)} ${currency}`
                    : `${billableHours} ${
                        billableHours ===
                        1
                          ? tx("hour") : tx("hours")
                      } · ${seatCharge.toFixed(2)} ${currency}`}
                </div>
              )}
            </div>
          </div>

          {isPackage &&
            subscription && (
              <div className="mt-4 rounded-2xl border border-indigo-100 bg-indigo-50 p-4">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <div className="text-xs uppercase text-indigo-600 font-bold">
                      {tx("Active Package")}
                    </div>

                    <div className="text-lg font-bold text-indigo-900 mt-1">
                      📦{" "}
                      {
                        subscription.packageName
                      }
                    </div>
                  </div>

                  <div className="text-right">
                    <div className="text-xs text-indigo-600">
                      {tx("Remaining")}
                    </div>

                    <div className="text-xl font-bold text-indigo-900">
                      {packageRemaining !==
                      null
                        ? packageRemaining.toFixed(
                            2,
                          )
                        : "—"}
                      h
                    </div>
                  </div>
                </div>

                <div className="grid sm:grid-cols-3 gap-3 mt-4">
                  <PackageInfo
                    label={tx("Total hours")}
                    value={`${subscription.totalHours.toFixed(
                      0,
                    )}h`}
                  />

                  <PackageInfo
                    label={tx("This session")}
                    value={`${billableHours} ${tx(billableHours === 1 ? "hour" : "hours")}`}
                  />

                  <PackageInfo
                    label={tx("Expires")}
                    value={
                      subscription.expiresAt
                        ? new Date(
                            subscription.expiresAt,
                          ).toLocaleDateString(
                            "en-GB",
                          )
                        : tx("No expiry")
                    }
                  />
                </div>

                {!packageEnough && (
                  <div className="mt-3 p-3 rounded-xl bg-red-50 border border-red-200 text-red-700 text-sm font-semibold">
                    {tx("⚠️ Not enough package hours for this session.")} {tx("Remaining")}{" "}
                    {
                      packageRemaining?.toFixed(
                        2,
                      )
                    }
                    {tx("h")} · {tx("required")}{" "}
                    {billableHours}h
                  </div>
                )}
              </div>
            )}
        </div>

        <div className="flex gap-2 overflow-x-auto scroll-fade pb-1">
          {categories.map(
            (category) => (
              <button
                key={
                  category.id
                }
                onClick={() =>
                  setActiveCat(
                    category.id,
                  )
                }
                className={`px-4 py-2 rounded-xl text-sm font-semibold whitespace-nowrap transition ${
                  activeCat ===
                  category.id
                    ? "bg-indigo-600 text-white shadow-lg shadow-indigo-500/30"
                    : "bg-white border border-slate-200 text-slate-700 hover:border-indigo-300"
                }`}
              >
                <span className="mr-1">
                  {
                    category.icon
                  }
                </span>

                {
                  category.name
                }
              </button>
            ),
          )}
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
          {filteredProducts.length ===
            0 && (
            <div className="col-span-full text-center py-10 text-slate-400 text-sm">
              {tx("No products in this category")}
            </div>
          )}

          {filteredProducts.map(
            (product) => (
              <button
                key={
                  product.id
                }
                onClick={() =>
                  addProduct(
                    product,
                  )
                }
                disabled={busy}
                className="group aspect-square rounded-2xl bg-white border border-slate-200 hover:border-indigo-400 hover:-translate-y-0.5 transition overflow-hidden text-left flex flex-col"
              >
                <div className="flex-1 bg-slate-100 relative overflow-hidden">
                  {product.imageUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={
                        product.imageUrl
                      }
                      alt={
                        product.name
                      }
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <div className="w-full h-full grid place-items-center text-5xl">
                      {
                        product.icon
                      }
                    </div>
                  )}

                  <div className="absolute top-2 right-2 w-7 h-7 rounded-full bg-white/95 text-lg grid place-items-center shadow">
                    {
                      product.icon
                    }
                  </div>
                </div>

                <div className="p-2.5">
                  <div className="font-semibold text-sm text-slate-800 truncate">
                    {
                      product.name
                    }
                  </div>

                  <div className="text-xs text-indigo-600 font-bold">
                    {parseFloat(
                      product.price,
                    ).toFixed(
                      2,
                    )}{" "}
                    {currency}
                  </div>
                </div>
              </button>
            ),
          )}
        </div>
      </div>

      <div className="space-y-4 lg:sticky lg:top-24 lg:self-start">

        <div className="card p-5">
          <div className="flex items-center justify-between mb-3">
            <h3 className="font-bold">
              {tx("Session Bill")}
            </h3>

            {isPackage && (
              <span className="px-2.5 py-1 rounded-full bg-indigo-50 text-indigo-700 text-xs font-bold">
                {tx("📦 Package")}
              </span>
            )}
          </div>

          {itemsError ? (
            <div className="mb-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs font-semibold text-red-700">
              {itemsError}
            </div>
          ) : null}

          <div className="max-h-64 overflow-y-auto scroll-fade divide-soft">
            {groupedItems.length ===
            0 ? (
              <div className="text-center py-8 text-slate-400 text-sm">
                {tx("🛒 No items yet")}
              </div>
            ) : (
              groupedItems.map(
                (item) => (
                  <div
                    key={`${item.name}-${item.unitPrice}`}
                    className="py-2 flex items-center gap-2"
                  >
                    <div className="flex-1 min-w-0">
                      <div className="font-semibold text-sm truncate">
                        {
                          item.name
                        }
                      </div>

                      <div className="text-xs text-slate-500">
                        {parseFloat(
                          item.unitPrice,
                        ).toFixed(
                          2,
                        )}
                        {" × "}
                        {
                          item.quantity
                        }
                      </div>
                    </div>

                    <div className="flex items-center gap-1">
                      <button
                        onClick={() =>
                          updateGroupedItem(
                            item,
                            item.quantity -
                              1,
                          )
                        }
                        disabled={
                          busy
                        }
                        className="w-7 h-7 rounded-lg bg-slate-100 hover:bg-slate-200 font-bold disabled:opacity-50"
                      >
                        −
                      </button>

                      <span className="w-6 text-center font-bold tabular-nums">
                        {
                          item.quantity
                        }
                      </span>

                      <button
                        onClick={() =>
                          updateGroupedItem(
                            item,
                            item.quantity +
                              1,
                          )
                        }
                        disabled={
                          busy
                        }
                        className="w-7 h-7 rounded-lg bg-slate-100 hover:bg-slate-200 font-bold disabled:opacity-50"
                      >
                        +
                      </button>
                    </div>

                    <div className="w-16 text-right font-bold text-sm tabular-nums">
                      {(
                        item.quantity *
                        parseFloat(
                          item.unitPrice,
                        )
                      ).toFixed(
                        2,
                      )}
                    </div>
                  </div>
                ),
              )
            )}
          </div>

          <div className="border-t border-slate-100 mt-3 pt-3 space-y-2 text-sm">
            {isPackage ? (
              <>
                <Row
                  label={tx("Package")}
                  value={tx("Included")}
                />

                <Row
                  label={tx("Package usage")}
                  value={`${billableHours} ${
                    billableHours ===
                    1
                      ? tx("hour") : tx("hours")
                  }`}
                />
              </>
            ) : (
              <>
                <Row
                  label={tx("Seat charge")}
                  value={`${seatCharge.toFixed(
                    2,
                  )} ${currency}`}
                />

                <Row
                  label={
                    regularPricing.pricingType ===
                    "day"
                      ? tx("Day Pass")
                      : tx("Billable hours")
                  }
                  value={
                    regularPricing.pricingType ===
                    "day"
                      ? `${sessionPricing.dayPass.toFixed(2)} ${currency}`
                      : `${billableHours}`
                  }
                />
              </>
            )}

            <Row
              label={tx("F&B")}
              value={`${ordersTotal.toFixed(
                2,
              )} ${currency}`}
            />

            <div className="flex items-center justify-between">
              <span className="text-slate-600">
                {tx("Discount")}
              </span>

              <input
                type="number"
                className="w-24 px-2 py-1 rounded-lg border border-slate-200 text-right text-sm"
                value={
                  discount
                }
                min="0"
                step="0.01"
                disabled={
                  busy
                }
                onChange={(
                  event,
                ) =>
                  setDiscount(
                    event.target
                      .value,
                  )
                }
              />
            </div>

            <div className="border-t border-slate-100 pt-2 flex items-center justify-between text-lg font-bold">
              <span>
                {tx("Total")}
              </span>

              <span className="tabular-nums text-indigo-700">
                {total.toFixed(
                  2,
                )}{" "}
                {currency}
              </span>
            </div>
          </div>

          {isPackage && (
            <div className="mt-3 p-3 rounded-xl bg-indigo-50 text-indigo-800 text-xs font-semibold">
              {tx("💡 Seat time is included in the package. Only F&B and applicable discounts affect the amount due.")}
            </div>
          )}

          <button
            onClick={() =>
              setCheckoutOpen(
                true,
              )
            }
            disabled={
              busy ||
              !packageEnough
            }
            className="btn btn-primary w-full mt-4 py-3"
          >
            {tx("💳 Checkout")}
          </button>
        </div>

        <EditArrivalTime
          bookingId={booking.id}
          checkedInAt={booking.checkedInAt}
        />

        <button
          onClick={async () => {
            if (
              !confirm(
                tx("Cancel this session? This will remove it."),
              )
            ) {
              return;
            }

            const response =
              await fetch(
                `/api/bookings/${booking.id}`,
                {
                  method:
                    "DELETE",
                },
              );

            if (
              response.ok
            ) {
              router.push(
                "/bookings",
              );

              router.refresh();
              return;
            }

            const failure =
              await response
                .json()
                .catch(() => ({}));

            alert(
              failure?.error ||
                tx("Could not cancel this session."),
            );
          }}
          className="btn btn-ghost w-full text-red-600"
        >
          {tx("Cancel session")}
        </button>
      </div>

      {checkoutOpen && (
        <CheckoutModal
          bookingId={
            booking.id
          }

          customerBalance={
            booking.customerBalance
          }

          total={
            total
          }

          discount={
            discountAmt
          }

          currency={
            currency
          }

          isPackage={
            isPackage
          }

          packageRemaining={
            packageRemaining
          }

          packageHoursUsed={
            billableHours
          }

          onClose={() =>
            setCheckoutOpen(
              false,
            )
          }

          onSuccess={() => {
            router.push(
              `/invoice/${booking.id}`,
            );

            router.refresh();
          }}
        />
      )}
    </div>
  );
}

function PackageInfo({
  label,
  value,
}: {
  label: string;

  value: string;
}) {
  return (
    <div className="bg-white/70 rounded-xl p-3">
      <div className="text-[11px] uppercase text-slate-500 font-semibold">
        {label}
      </div>

      <div className="font-bold text-slate-800 mt-1">
        {value}
      </div>
    </div>
  );
}

function CheckoutModal({
  bookingId,

  customerBalance,

  total,

  discount,

  currency,

  isPackage,

  packageRemaining,

  packageHoursUsed,

  onClose,

  onSuccess,
}: {
  bookingId: number;

  total: number;

  discount: number;

  currency: string;

  isPackage: boolean;

  customerBalance: number;

  packageRemaining:
    | number
    | null;

  packageHoursUsed: number;

  onClose: () => void;

  onSuccess: () => void;
}) {
  const f = useFmt();
  const tx = f.t;

  const round2 = (
    value: number,
  ) =>
    Math.round(
      value * 100,
    ) / 100;

  // The customer's prepaid balance can cover part (or all) of this
  // session; whatever is left is paid with a method or put on the account.
  const availableCredit = Math.max(
    0,
    round2(customerBalance),
  );

  const [
    method,
    setMethod,
  ] = useState<
    "cash" | "visa" | "instapay"
  >("cash");

  // One click applies whatever credit the customer has.
  const [
    useCredit,
    setUseCredit,
  ] = useState(false);

  // "Pay later": whatever is left goes on the customer's account.
  const [onAccount, setOnAccount] =
    useState(false);

  const creditApplied =
    useCredit
      ? round2(
          Math.min(
            availableCredit,
            total,
          ),
        )
      : 0;

  const remaining = round2(
    total - creditApplied,
  );

  const coveredByCredit =
    creditApplied > 0 &&
    remaining <= 0;

  const [paid, setPaid] =
    useState(
      total.toFixed(
        2,
      ),
    );

  const [loading, setLoading] =
    useState(false);

  const [error, setError] =
    useState<
      string | null
    >(null);

  const paidNum =
    parseFloat(
      paid || "0",
    ) || 0;

  const change =
    method === "cash" &&
    !onAccount
      ? Math.max(
          0,
          paidNum -
            remaining,
        )
      : 0;

  function toggleCredit() {
    if (loading) {
      return;
    }

    const next = !useCredit;

    setUseCredit(next);

    setError(null);

    const nextRemaining =
      round2(
        total -
          (next
            ? Math.min(
                availableCredit,
                total,
              )
            : 0),
      );

    setPaid(
      nextRemaining.toFixed(2),
    );

    if (nextRemaining <= 0) {
      setOnAccount(false);
    }
  }

  async function confirm() {
    if (loading) {
      return;
    }

    if (
      isPackage &&
      packageRemaining !==
        null &&
      packageRemaining <
        packageHoursUsed
    ) {
      setError(
        f.en ? `Not enough package hours. Remaining ${packageRemaining.toFixed(2)}h, required ${packageHoursUsed}h.` : `ساعات الباقة مش كفاية. المتبقي ${packageRemaining.toFixed(2)} س، المطلوب ${packageHoursUsed} س.`,
      );

      return;
    }

    if (
      !coveredByCredit &&
      !onAccount &&
      method === "cash" &&
      paidNum + 0.005 <
        remaining
    ) {
      setError(
        f.en
          ? `Short by ${(remaining - paidNum).toFixed(2)} ${currency}.`
          : `ناقص ${(remaining - paidNum).toFixed(2)} ${currency}.`,
      );

      return;
    }

    setLoading(true);

    setError(null);

    try {
      const response =
        await fetch(
          `/api/bookings/${bookingId}/checkout`,
          {
            method:
              "POST",

            headers: {
              "Content-Type":
                "application/json",
            },

            body: JSON.stringify({
              // "balance" = the balance settles it (or what is left of it,
              // with "pay later" putting the rest on the account).
              paymentMethod:
                coveredByCredit ||
                onAccount
                  ? "balance"
                  : method,

              paidAmount:
                coveredByCredit
                  ? total
                  : method === "cash"
                    ? paidNum
                    : remaining,

              discount,

              onAccount:
                !coveredByCredit &&
                onAccount,

              creditApplied,
            }),
          },
        );

      const data =
        (await response
          .json()
          .catch(
            () => null,
          )) as {
          error?: string;
        } | null;

      if (
        !response.ok
      ) {
        setError(
          data?.error ??
            tx("Checkout failed. Please try again."),
        );

        setLoading(false);

        return;
      }

      onSuccess();
    } catch {
      setError(
        tx("Network error. Please try again."),
      );

      setLoading(false);
    }
  }

  const methodTile = (
    value:
      | "cash"
      | "visa"
      | "instapay",
    icon: string,
    label: string,
  ) => (
    <button
      key={value}
      type="button"
      onClick={() => {
        setMethod(value);
        setError(null);
      }}
      disabled={
        loading ||
        coveredByCredit
      }
      className={`p-3 rounded-xl border font-semibold text-sm capitalize ${
        method ===
          value &&
        !coveredByCredit &&
        !onAccount
          ? "border-indigo-500 bg-indigo-50 text-indigo-700"
          : "border-slate-200 hover:border-slate-300"
      } disabled:opacity-50`}
    >
      <div className="text-xl">
        {icon}
      </div>

      {label}
    </button>
  );

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm grid place-items-center p-4">
      <div className="card w-full max-w-md p-6">

        <div className="flex items-start justify-between mb-4">
          <div>
            <div className="text-xs uppercase text-indigo-600 font-semibold">
              {tx("Checkout")}
            </div>

            {isPackage && (
              <div className="text-xs text-indigo-600 font-semibold mt-1">
                {tx("📦 Package session")}
              </div>
            )}

            <h3 className="text-xl font-bold mt-1">
              {total.toFixed(
                2,
              )}{" "}
              {currency}
            </h3>
          </div>

          <button
            onClick={
              onClose
            }
            disabled={
              loading
            }
            className="w-8 h-8 rounded-lg hover:bg-slate-100 grid place-items-center disabled:opacity-50"
          >
            ✕
          </button>
        </div>

        {isPackage && (
          <div className="mb-4 p-3 rounded-xl bg-indigo-50 border border-indigo-100 text-sm">
            <div className="font-bold text-indigo-900">
              {tx("Package usage")}
            </div>

            <div className="mt-1 text-indigo-700">
              {tx("This session:")} {" "} { packageHoursUsed } {tx("h")}
            </div>

            <div className="text-indigo-700">
              {tx("Remaining:")} {" "}
              {packageRemaining !==
              null
                ? packageRemaining.toFixed(
                    2,
                  )
                : "—"}
              h
            </div>
          </div>
        )}

        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 mb-3">
          {methodTile(
            "cash",
            "💵",
            f.pay("cash"),
          )}

          {methodTile(
            "visa",
            "💳",
            f.pay("visa"),
          )}

          {methodTile(
            "instapay",
            "📱",
            f.pay("instapay"),
          )}

          <button
            type="button"
            onClick={toggleCredit}
            disabled={
              loading ||
              availableCredit <= 0
            }
            className={`p-3 rounded-xl border font-semibold text-sm ${
              useCredit
                ? "border-emerald-500 bg-emerald-50 text-emerald-700"
                : "border-slate-200 hover:border-slate-300"
            } disabled:opacity-50`}
          >
            <div className="text-xl">
              👛
            </div>

            {useCredit
              ? f.en
                ? "Credit applied ✓"
                : "الرصيد مطبق ✓"
              : `${tx("Balance")} · ${f.money(availableCredit)}`}
          </button>

          <button
            type="button"
            onClick={() => {
              setOnAccount(
                !onAccount,
              );
              setError(null);
            }}
            disabled={
              loading ||
              coveredByCredit
            }
            className={`p-3 rounded-xl border font-semibold text-sm ${
              onAccount
                ? "border-amber-500 bg-amber-50 text-amber-800"
                : "border-slate-200 hover:border-slate-300"
            } disabled:opacity-50`}
          >
            <div className="text-xl">🧾</div>
            {f.en ? "Pay later (on account)" : "على الحساب (دفع لاحق)"}
          </button>
        </div>

        {availableCredit > 0 && !useCredit && (
          <div className="v2-alert mb-3" style={{ background: "#ecfdf5", color: "#065f46" }}>
            {f.en
              ? `${f.money(availableCredit)} credit available. Tap "Balance" to use it.`
              : `عنده ${f.money(availableCredit)} رصيد. دوس "الرصيد" عشان تخصمه.`}
          </div>
        )}

        {useCredit && (
          <div className="v2-alert mb-3" style={{ background: "#ecfdf5", color: "#065f46" }}>
            {coveredByCredit
              ? f.en
                ? `The whole ${f.money(total)} comes from the customer's balance.`
                : `الحساب كله ${f.money(total)} هيتخصم من رصيد العميل.`
              : f.en
                ? `${f.money(creditApplied)} from the balance, ${f.money(remaining)} still to pay.`
                : `${f.money(creditApplied)} من الرصيد، والباقي ${f.money(remaining)} يتدفع.`}
          </div>
        )}

        {customerBalance < 0 && (
          <div className="v2-alert amber mb-3">
            {f.en
              ? `This customer already owes ${f.money(Math.abs(customerBalance))}.`
              : `العميل ده عليه ${f.money(Math.abs(customerBalance))} من قبل.`}
          </div>
        )}

        {onAccount && !coveredByCredit && (
          <div className="v2-alert amber mb-3">
            {f.en
              ? `${f.money(remaining)} will be added to what this customer owes.`
              : `${f.money(remaining)} هتتسجل على العميل كمديونية.`}
          </div>
        )}

        <div className="space-y-3">
          {method === "cash" &&
            !coveredByCredit &&
            !onAccount && (
            <div>
              <label className="label">
                {tx("Paid amount")}
              </label>

              <input
                type="number"
                className="input text-2xl font-bold text-center"
                value={paid}
                step="0.01"
                min="0"
                disabled={
                  loading
                }
                onChange={(event) =>
                  setPaid(
                    event.target
                      .value,
                  )
                }
              />
            </div>
          )}

          {method ===
            "cash" &&
            !coveredByCredit &&
            !onAccount && (
            <div
              className={`p-3 rounded-xl text-sm font-semibold ${
                change > 0
                  ? "bg-emerald-50 text-emerald-800"
                  : paidNum >=
                    remaining
                  ? "bg-slate-50 text-slate-600"
                  : "bg-red-50 text-red-800"
              }`}
            >
              {paidNum <
              remaining
                ? `${f.en ? tx("Short by") : "ناقص"} ${(
                    remaining -
                    paidNum
                  ).toFixed(
                    2,
                  )} ${currency}`
                : `${f.en ? "Change:" : "الباقي:"} ${change.toFixed(
                    2,
                  )} ${currency}`}
            </div>
          )}

          {error && (
            <div className="p-3 rounded-xl bg-red-50 text-sm text-red-700">
              {tx(error)}
            </div>
          )}

          <button
            onClick={
              confirm
            }
            disabled={
              loading ||
              (method ===
                "cash" &&
                !coveredByCredit &&
                !onAccount &&
                paidNum <
                  remaining)
            }
            className="btn btn-success w-full py-3"
          >
            {loading
              ? tx("Processing…")
              : isPackage
              ? tx("Confirm package checkout 🧾")
              : tx("Confirm & print invoice 🧾")}
          </button>
        </div>
      </div>
    </div>
  );
}


function Row({
  label,
  value,
}: {
  label: string;

  value: string;
}) {
  return (
    <div className="flex items-center justify-between text-sm">
      <span className="text-slate-600">
        {label}
      </span>

      <span className="font-semibold tabular-nums">
        {value}
      </span>
    </div>
  );
}

function formatDur(
  milliseconds: number,
): string {
  const seconds =
    Math.floor(
      milliseconds /
        1000,
    );

  const hours =
    Math.floor(
      seconds /
        3600,
    );

  const minutes =
    Math.floor(
      (seconds %
        3600) /
        60,
    );

  const remainingSeconds =
    seconds % 60;

  return `${String(
    hours,
  ).padStart(
    2,
    "0",
  )}:${String(
    minutes,
  ).padStart(
    2,
    "0",
  )}:${String(
    remainingSeconds,
  ).padStart(
    2,
    "0",
  )}`;
}