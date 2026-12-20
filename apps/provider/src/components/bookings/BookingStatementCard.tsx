import { View, Text } from "react-native";
import { chargeStatusTone, formatMoney } from "@beautonomi/utils";
import { useTranslation } from "@beautonomi/i18n";
import { Colors } from "@/constants/colors";
import { StatusPill } from "./StatusPill";

export type ProviderBookingStatement = {
  currency?: string;
  payment_state_label?: string;
  payment_state_tone?: string;
  lines?: Array<{ name: string; total: number }>;
  charges?: Array<{
    id: string;
    description: string;
    amount: number;
    status: string;
    refunded_amount?: number;
    paid_at?: string | null;
  }>;
  payments?: Array<{ label: string; amount: number }>;
  refunds?: Array<{ amount: number }>;
  totals?: {
    subtotal?: number;
    discount_total?: number;
    travel_fee?: number;
    platform_fee?: number;
    platform_fee_percentage?: number;
    tip_amount?: number;
    booking_total?: number;
    charges_total?: number;
    gross_paid?: number;
    refunded?: number;
    net_paid?: number;
    balance_due?: number;
  };
};

function chargeLabel(
  status: string,
  bk: (key: string) => string,
): string {
  const s = status.toLowerCase();
  if (s === "partially_refunded") return bk("chargePartiallyRefunded");
  if (s === "refunded") return bk("chargeRefunded");
  if (s === "paid") return bk("chargePaid");
  if (s === "pending") return bk("chargePending");
  if (s === "approved") return bk("chargeAwaitingPayment");
  if (s === "rejected") return bk("chargeDeclined");
  return bk("chargeFallback");
}

function Row({ label, value, emphasize }: { label: string; value: string; emphasize?: boolean }) {
  return (
    <View
      accessible
      accessibilityLabel={`${label}, ${value}`}
      style={{ flexDirection: "row", justifyContent: "space-between", marginBottom: 4, minHeight: 24 }}
    >
      <Text style={{ fontSize: 13, color: Colors.gray[600], flex: 1, marginEnd: 8 }}>{label}</Text>
      <Text
        style={{
          fontSize: emphasize ? 14 : 13,
          fontWeight: emphasize ? "700" : "500",
          color: Colors.gray[900],
          fontVariant: ["tabular-nums"],
        }}
      >
        {value}
      </Text>
    </View>
  );
}

export function BookingStatementCard({ statement }: { statement: ProviderBookingStatement }) {
  const { t } = useTranslation();
  const bk = (key: string, opts?: Record<string, unknown>) =>
    String(t(`provider.mobile.screens.bookingDetail.${key}`, opts as never));
  const currency = statement.currency || "ZAR";
  const fmt = (n: number) => formatMoney(n, currency);
  const totals = statement.totals ?? {};
  const chargesTotal = Number(totals.charges_total ?? 0);

  return (
    <View>
      {statement.payment_state_label ? (
        <View style={{ marginBottom: 8 }}>
          <StatusPill tone={statement.payment_state_tone} label={statement.payment_state_label} />
        </View>
      ) : null}
      {(statement.lines ?? []).map((line, i) => (
        <Row key={`line-${i}`} label={line.name} value={fmt(Number(line.total))} />
      ))}
      {totals.subtotal != null ? <Row label={bk("statementSubtotal")} value={fmt(Number(totals.subtotal))} /> : null}
      {Number(totals.discount_total) > 0 ? <Row label={bk("statementDiscounts")} value={`-${fmt(Number(totals.discount_total))}`} /> : null}
      {Number(totals.travel_fee) > 0 ? <Row label={bk("statementTravelFee")} value={fmt(Number(totals.travel_fee))} /> : null}
      {Number(totals.platform_fee) > 0 ? (
        <Row
          label={
            Number(totals.platform_fee_percentage) > 0
              ? bk("statementBookingProtectionPct", { rate: totals.platform_fee_percentage })
              : bk("statementBookingProtection")
          }
          value={fmt(Number(totals.platform_fee))}
        />
      ) : null}
      {Number(totals.tip_amount) > 0 ? <Row label={bk("statementTip")} value={fmt(Number(totals.tip_amount))} /> : null}
      <Row label={bk("statementBookingTotal")} value={fmt(Number(totals.booking_total ?? 0))} emphasize />
      {(statement.charges ?? []).map((c) => {
        const status = chargeLabel(c.status, bk);
        const refunded =
          Number(c.refunded_amount) > 0 ? `${bk("chargeRefunded")} ${fmt(Number(c.refunded_amount))}` : "";
        return (
          <View
            key={c.id}
            accessible
            accessibilityLabel={[bk("chargeFallback"), c.description, fmt(c.amount), status, refunded]
              .filter(Boolean)
              .join(", ")}
            style={{ marginTop: 6, padding: 8, borderRadius: 8, backgroundColor: Colors.gray[50] }}
          >
            <View style={{ flexDirection: "row", justifyContent: "space-between", marginBottom: 4 }}>
              <Text style={{ fontSize: 13, color: Colors.gray[800], flex: 1, marginEnd: 8 }}>{c.description}</Text>
              <Text style={{ fontSize: 13, fontWeight: "600", color: Colors.gray[900], fontVariant: ["tabular-nums"] }}>
                {fmt(c.amount)}
              </Text>
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
              <StatusPill tone={chargeStatusTone(c.status)} label={status} />
              {refunded ? <Text style={{ fontSize: 12, color: Colors.gray[500] }}>{refunded}</Text> : null}
            </View>
          </View>
        );
      })}
      {chargesTotal > 0 ? (
        <Row label={bk("statementGrandTotal")} value={fmt(Number(totals.booking_total ?? 0) + chargesTotal)} emphasize />
      ) : null}
      {(statement.payments ?? []).map((p, i) => (
        <Row key={`pay-${i}`} label={p.label} value={fmt(p.amount)} />
      ))}
      {(statement.refunds ?? []).map((r, i) => (
        <Row key={`ref-${i}`} label={bk("statementRefund")} value={`-${fmt(r.amount)}`} />
      ))}
      {Number(totals.gross_paid) > 0 ? <Row label={bk("statementGrossPaid")} value={fmt(Number(totals.gross_paid))} /> : null}
      <Row label={bk("statementNetPaid")} value={fmt(Number(totals.net_paid ?? 0))} emphasize />
      {Number(totals.balance_due) > 0 ? (
        <Row label={bk("statementBalanceDue")} value={fmt(Number(totals.balance_due))} emphasize />
      ) : (
        <Text style={{ fontSize: 12, color: Colors.gray[500], marginTop: 4 }}>{bk("settled")}</Text>
      )}
    </View>
  );
}
