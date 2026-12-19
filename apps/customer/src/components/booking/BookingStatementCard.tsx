import React from "react";
import { View, Text } from "react-native";
import { Colors } from "@/constants/colors";
import { chargeStatusTone, formatMoney, statusToneColors } from "@beautonomi/utils";
import { endTextAlign } from "@/lib/rtlText";
import { StatusPill } from "./StatusPill";

export type BookingStatementShape = {
  currency: string;
  payment_state_label?: string;
  payment_state_tone?: string;
  lines?: Array<{ name: string; quantity?: number; total: number }>;
  charges?: Array<{
    id: string;
    description: string;
    amount: number;
    status: string;
    refunded_amount?: number;
    net_amount?: number;
    paid_at?: string | null;
  }>;
  payments?: Array<{ label: string; amount: number; created_at?: string | null }>;
  refunds?: Array<{ amount: number; created_at?: string | null; additional_charge_id?: string | null }>;
  totals?: {
    subtotal?: number;
    membership_discount?: number;
    promotion_discount?: number;
    loyalty_discount?: number;
    package_discount?: number;
    discount_total?: number;
    travel_fee?: number;
    platform_fee?: number;
    platform_fee_percentage?: number;
    tip_amount?: number;
    cancellation_fee?: number;
    booking_total?: number;
    charges_total?: number;
    gross_paid?: number;
    refunded?: number;
    net_paid?: number;
    balance_due?: number;
  };
};

function chargeStatusLabel(
  status: string,
  labels: {
    extraCharges: string;
    chargePaid?: string;
    chargePending?: string;
    chargeAwaitingPayment?: string;
    chargeDeclined?: string;
    chargeRefunded?: string;
    chargePartiallyRefunded?: string;
  },
): string {
  const s = status.toLowerCase();
  if (s === "partially_refunded") return labels.chargePartiallyRefunded ?? "Partially refunded";
  if (s === "refunded") return labels.chargeRefunded ?? "Refunded";
  if (s === "paid") return labels.chargePaid ?? "Paid";
  if (s === "pending") return labels.chargePending ?? "Pending approval";
  if (s === "approved") return labels.chargeAwaitingPayment ?? "Awaiting payment";
  if (s === "rejected") return labels.chargeDeclined ?? "Declined";
  return labels.extraCharges;
}

type RowProps = { label: string; amount: string; emphasis?: boolean; discount?: boolean; a11y?: string };

function MoneyRow({ label, amount, emphasis, discount, a11y }: RowProps) {
  return (
    <View
      accessible
      accessibilityLabel={a11y ?? `${label}, ${amount}`}
      style={{ flexDirection: "row", justifyContent: "space-between", marginBottom: 4, minHeight: 28 }}
    >
      <Text style={{ fontSize: emphasis ? 15 : 14, fontWeight: emphasis ? "700" : "400", color: Colors.gray[700], flex: 1, marginEnd: 12 }}>
        {label}
      </Text>
      <Text
        style={{
          fontSize: emphasis ? 16 : 14,
          fontWeight: emphasis ? "700" : "500",
          color: discount ? "#16a34a" : Colors.gray[900],
          textAlign: endTextAlign(),
          fontVariant: ["tabular-nums"],
        }}
      >
        {amount}
      </Text>
    </View>
  );
}

export function BookingStatementCard({
  statement,
  labels,
}: {
  statement: BookingStatementShape;
  labels: {
    extraCharges: string;
            payments: string;
    refunds: string;
    netPaid: string;
    balanceDue: string;
    settled: string;
    grossPaid?: string;
    bookingProtection: string;
    bookingProtectionPct: (pct: string) => string;
    membership: string;
    travel: string;
    tip: string;
    subtotal: string;
    total: string;
    paidOn: (date: string) => string;
    services?: string;
    promotion?: string;
    loyalty?: string;
    packageDiscount?: string;
    cancellationFee?: string;
    grandTotal?: string;
    chargePaid?: string;
    chargePending?: string;
    chargeAwaitingPayment?: string;
    chargeDeclined?: string;
    chargeRefunded?: string;
    chargePartiallyRefunded?: string;
  };
}) {
  const cur = statement.currency || "ZAR";
  const fmt = (n: number) => formatMoney(n, cur);
  const t = statement.totals ?? {};
  const chargesTotal = Number(t.charges_total ?? 0);
  const grandTotal = Number(t.booking_total ?? 0) + chargesTotal;

  return (
    <View>
      {statement.payment_state_label ? (
        <View style={{ flexDirection: "row", alignItems: "center", marginBottom: 10 }}>
          <View
            style={{
              height: 8,
              width: 8,
              borderRadius: 4,
              marginEnd: 8,
              backgroundColor: statusToneColors(statement.payment_state_tone).dot,
            }}
          />
          <Text style={{ fontSize: 13, color: Colors.gray[600] }}>{statement.payment_state_label}</Text>
        </View>
      ) : null}

      {(statement.lines ?? []).map((line, i) => (
        <MoneyRow key={`line-${i}`} label={line.name} amount={fmt(Number(line.total))} />
      ))}

      {t.subtotal != null ? <MoneyRow label={labels.subtotal} amount={fmt(Number(t.subtotal))} /> : null}
      {Number(t.membership_discount) > 0 ? (
        <MoneyRow label={labels.membership} amount={`-${fmt(Number(t.membership_discount))}`} discount />
      ) : null}
      {Number(t.promotion_discount) > 0 ? (
        <MoneyRow label={labels.promotion ?? "Promotion"} amount={`-${fmt(Number(t.promotion_discount))}`} discount />
      ) : null}
      {Number(t.loyalty_discount) > 0 ? (
        <MoneyRow label={labels.loyalty ?? "Loyalty"} amount={`-${fmt(Number(t.loyalty_discount))}`} discount />
      ) : null}
      {Number(t.package_discount) > 0 ? (
        <MoneyRow label={labels.packageDiscount ?? "Package"} amount={`-${fmt(Number(t.package_discount))}`} discount />
      ) : null}
      {Number(t.travel_fee) > 0 ? <MoneyRow label={labels.travel} amount={fmt(Number(t.travel_fee))} /> : null}
      {Number(t.platform_fee) > 0 ? (
        <MoneyRow
          label={
            Number(t.platform_fee_percentage) > 0
              ? labels.bookingProtectionPct(String(t.platform_fee_percentage))
              : labels.bookingProtection
          }
          amount={fmt(Number(t.platform_fee))}
        />
      ) : null}
      {Number(t.tip_amount) > 0 ? <MoneyRow label={labels.tip} amount={fmt(Number(t.tip_amount))} /> : null}
      {Number(t.cancellation_fee) > 0 ? (
        <MoneyRow label={labels.cancellationFee ?? "Cancellation fee"} amount={fmt(Number(t.cancellation_fee))} />
      ) : null}

      <View style={{ borderTopWidth: 1, borderTopColor: Colors.gray[200], paddingTop: 8, marginTop: 6, marginBottom: 8 }}>
        <MoneyRow label={labels.total} amount={fmt(Number(t.booking_total ?? 0))} emphasis />
      </View>

      {(statement.charges ?? []).length > 0 ? (
        <View style={{ marginBottom: 12 }}>
          <Text style={{ fontSize: 14, fontWeight: "600", color: Colors.gray[900], marginBottom: 6 }}>{labels.extraCharges}</Text>
          {(statement.charges ?? []).map((c) => {
            const status = chargeStatusLabel(c.status, labels);
            const paid = c.paid_at ? labels.paidOn(new Date(c.paid_at).toLocaleDateString()) : "";
            return (
              <View
                key={c.id}
                accessible
                accessibilityLabel={[
                  labels.extraCharges,
                  c.description,
                  fmt(c.amount),
                  status,
                  paid,
                  Number(c.refunded_amount) > 0 ? `${labels.refunds} ${fmt(Number(c.refunded_amount))}` : "",
                ]
                  .filter(Boolean)
                  .join(", ")}
                style={{ marginBottom: 8, padding: 10, borderRadius: 10, backgroundColor: Colors.white, borderWidth: 1, borderColor: Colors.gray[200] }}
              >
                <Text style={{ fontSize: 14, color: Colors.gray[800] }}>{c.description}</Text>
                <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginTop: 4 }}>
                  <StatusPill tone={chargeStatusTone(c.status)} label={status} />
                  <Text style={{ fontSize: 13, fontWeight: "600", color: Colors.gray[800] }}>{fmt(c.amount)}</Text>
                </View>
                {Number(c.refunded_amount) > 0 ? (
                  <Text style={{ fontSize: 12, color: "#B45309", marginTop: 2 }}>
                    {labels.refunds}: -{fmt(Number(c.refunded_amount))}
                  </Text>
                ) : null}
                {paid ? (
                  <Text style={{ fontSize: 12, color: Colors.gray[400], marginTop: 2 }}>{paid}</Text>
                ) : null}
              </View>
            );
          })}
          {chargesTotal > 0 ? (
            <MoneyRow label={labels.grandTotal ?? labels.total} amount={fmt(grandTotal)} emphasis />
          ) : null}
        </View>
      ) : null}

      {(statement.payments ?? []).length > 0 ? (
        <View style={{ marginBottom: 8 }}>
          <Text style={{ fontSize: 13, fontWeight: "600", color: Colors.gray[700], marginBottom: 4 }}>{labels.payments}</Text>
          {(statement.payments ?? []).map((p, i) => (
            <MoneyRow key={`pay-${i}`} label={p.label} amount={fmt(p.amount)} />
          ))}
        </View>
      ) : null}

      {(statement.refunds ?? []).length > 0 ? (
        <View style={{ marginBottom: 8 }}>
          <Text style={{ fontSize: 13, fontWeight: "600", color: Colors.gray[700], marginBottom: 4 }}>{labels.refunds}</Text>
          {(statement.refunds ?? []).map((r, i) => (
            <MoneyRow key={`ref-${i}`} label={labels.refunds} amount={`-${fmt(r.amount)}`} discount />
          ))}
        </View>
      ) : null}

      {Number(t.gross_paid) > 0 ? (
        <MoneyRow label={labels.grossPaid ?? labels.payments} amount={fmt(Number(t.gross_paid))} />
      ) : null}
      <MoneyRow label={labels.netPaid} amount={fmt(Number(t.net_paid ?? 0))} emphasis />

      {Number(t.balance_due) > 0 ? (
        <MoneyRow label={labels.balanceDue} amount={fmt(Number(t.balance_due))} emphasis />
      ) : (
        <Text style={{ fontSize: 13, color: Colors.gray[500], marginTop: 4 }}>{labels.settled}</Text>
      )}
    </View>
  );
}