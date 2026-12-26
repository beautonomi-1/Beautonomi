import React from "react";
import { View, Text, ScrollView, TouchableOpacity, ActivityIndicator, Modal } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import type { UnpaidCheckoutResume } from "@beautonomi/utils";
import { useTranslation } from "@beautonomi/i18n";
import { Colors } from "@/constants/colors";
import { formatCurrency } from "@/lib/format";

type Props = {
  /** Null while the booking is loading, or when loading failed (`loadError`). */
  resume: UnpaidCheckoutResume | null;
  loadError: string | null;
  onRetryLoad: () => void;
  appointment: { when?: string; venue?: string; address?: string; providerName?: string };
  error: string | null;
  paying: boolean;
  releasing: boolean;
  onPay: () => void;
  leaveVisible: boolean;
  setLeaveVisible: (visible: boolean) => void;
  onLeaveKeep: () => void;
  onRelease: () => void;
  insets: { top: number; bottom: number };
  contentPadding: number;
};

function Row({ label, value, bold }: { label: string; value: string; bold?: boolean }) {
  return (
    <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12, marginBottom: 6 }}>
      <Text style={{ flex: 1, color: bold ? "#111827" : "#6B7280", fontWeight: bold ? "700" : "400" }}>
        {label}
      </Text>
      <Text style={{ color: "#111827", fontWeight: bold ? "800" : "500" }}>{value}</Text>
    </View>
  );
}

/** Read-only checkout for a booking that exists but is not paid. Mirrors web `unpaid-checkout-review.tsx`. */
export function UnpaidCheckoutReview({
  resume,
  loadError,
  onRetryLoad,
  appointment,
  error,
  paying,
  releasing,
  onPay,
  leaveVisible,
  setLeaveVisible,
  onLeaveKeep,
  onRelease,
  insets,
  contentPadding,
}: Props) {
  const { t } = useTranslation();
  const busy = paying || releasing;
  const closeLeave = () => {
    if (!releasing) setLeaveVisible(false);
  };

  const renderBody = () => {
    if (!resume) {
      return (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: contentPadding }}>
          {loadError ? (
            <>
              <Text accessibilityRole="alert" style={{ color: "#B91C1C", textAlign: "center", marginBottom: 16 }}>
                {loadError}
              </Text>
              <TouchableOpacity
                testID="unpaid-retry-load"
                onPress={onRetryLoad}
                accessibilityRole="button"
                style={{ backgroundColor: Colors.primary, borderRadius: 12, paddingHorizontal: 24, paddingVertical: 14 }}
              >
                <Text style={{ color: "#fff", fontWeight: "700" }}>{t("common.retry")}</Text>
              </TouchableOpacity>
            </>
          ) : (
            <ActivityIndicator testID="unpaid-loading" color={Colors.primary} />
          )}
        </View>
      );
    }

    const { totals } = resume;
    const money = (v: number) => formatCurrency(v, resume.currency);
    const optional = (label: string, value: number, sign = "") =>
      value > 0 ? <Row label={label} value={`${sign}${money(value)}`} /> : null;

    return (
      <>
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: contentPadding, paddingBottom: 24 }}>
          <View
            style={{
              backgroundColor: "#FFFBEB",
              borderRadius: 12,
              padding: 14,
              borderWidth: 1,
              borderColor: "#FDE68A",
              marginBottom: 16,
            }}
          >
            <Text style={{ fontWeight: "700", color: "#92400E", fontSize: 15 }}>
              {t("checkout.paymentNotCompletedTitle")}
            </Text>
            <Text style={{ color: "#B45309", marginTop: 4, fontSize: 13, lineHeight: 18 }}>
              {t("checkout.unpaid.body")}
            </Text>
          </View>

          <View style={{ backgroundColor: "#F9FAFB", borderRadius: 12, padding: 14, marginBottom: 16 }}>
            {appointment.providerName ? (
              <Text style={{ fontWeight: "700", color: "#111827" }}>{appointment.providerName}</Text>
            ) : null}
            {appointment.when ? (
              <Text style={{ color: "#111827", marginTop: 2 }}>{appointment.when}</Text>
            ) : null}
            {appointment.venue ? (
              <Text style={{ color: "#6B7280", marginTop: 2 }}>{appointment.venue}</Text>
            ) : null}
            {appointment.address ? (
              <Text style={{ color: "#6B7280", marginTop: 2 }}>{appointment.address}</Text>
            ) : null}
          </View>

          {resume.services.map((s, i) => {
            const people = [s.staff_name, s.guest_name].filter(Boolean).join(" · ");
            return (
              <View key={`${s.offering_id}-${i}`} style={{ marginBottom: 6 }}>
                <Row label={s.title} value={money(s.price)} bold />
                {people ? <Text style={{ color: "#6B7280", fontSize: 13 }}>{people}</Text> : null}
              </View>
            );
          })}
          {resume.addons.map((a) => (
            <Row key={a.id} label={a.title} value={money(a.price * a.quantity)} />
          ))}
          {resume.products.map((p) => (
            <Row
              key={`${p.product_id}:${p.product_variant_id ?? ""}`}
              label={`${p.name} × ${p.quantity}`}
              value={money(p.total_price)}
            />
          ))}

          <View style={{ marginTop: 12, borderTopWidth: 1, borderColor: "#E5E7EB", paddingTop: 12 }}>
            {optional(t("checkout.unpaid.travel"), totals.travel_fee)}
            {optional(t("checkout.unpaid.serviceFee"), totals.service_fee)}
            {optional(
              t(totals.tax_inclusive ? "checkout.unpaid.taxIncluded" : "checkout.unpaid.tax"),
              totals.tax,
            )}
            {optional(t("checkout.unpaid.tip"), totals.tip)}
            {optional(t("checkout.unpaid.discount"), totals.discount, "-")}
            <Row label={t("checkout.total")} value={money(totals.total)} bold />
            {optional(t("checkout.unpaid.wallet"), totals.wallet_applied, "-")}
            {optional(t("checkout.unpaid.giftCard"), totals.gift_card_applied, "-")}
            {optional(t("checkout.unpaid.credit"), totals.reschedule_credit_applied, "-")}
            {optional(
              t(resume.group?.payment_mode === "split" ? "checkout.unpaid.othersPay" : "checkout.unpaid.payLater"),
              totals.remaining_later,
            )}
          </View>
        </ScrollView>

        <View
          style={{
            paddingHorizontal: contentPadding,
            paddingTop: 12,
            paddingBottom: 12 + Math.max(insets.bottom, 8),
            borderTopWidth: 1,
            borderColor: "#E5E7EB",
            backgroundColor: "#fff",
          }}
        >
          {error ? (
            <Text accessibilityRole="alert" style={{ color: "#B91C1C", fontSize: 13, marginBottom: 10 }}>
              {error}
            </Text>
          ) : null}
          <TouchableOpacity
            testID="unpaid-pay"
            onPress={onPay}
            disabled={busy}
            accessibilityRole="button"
            accessibilityState={{ disabled: busy, busy: paying }}
            style={{
              backgroundColor: Colors.primary,
              borderRadius: 14,
              paddingVertical: 16,
              alignItems: "center",
              opacity: busy ? 0.7 : 1,
            }}
          >
            {paying ? (
              <ActivityIndicator color="#fff" />
            ) : (
              <Text style={{ color: "#fff", fontWeight: "700", fontSize: 16 }}>
                {t("checkout.unpaid.pay", { amount: money(totals.amount_due_now) })}
              </Text>
            )}
          </TouchableOpacity>
          <TouchableOpacity
            testID="unpaid-change"
            onPress={() => setLeaveVisible(true)}
            disabled={busy}
            accessibilityRole="button"
            style={{ marginTop: 4, paddingVertical: 12, alignItems: "center" }}
          >
            <Text style={{ color: "#6B7280", fontWeight: "600" }}>{t("checkout.unpaid.changeOrCancel")}</Text>
          </TouchableOpacity>
        </View>
      </>
    );
  };

  return (
    <View style={{ flex: 1, backgroundColor: "#fff" }}>
      <View style={{ paddingTop: insets.top + 8, paddingHorizontal: contentPadding, paddingBottom: 8 }}>
        <TouchableOpacity
          testID="unpaid-back"
          onPress={() => setLeaveVisible(true)}
          disabled={busy}
          accessibilityRole="button"
          accessibilityLabel={t("common.back")}
          style={{
            width: 38,
            height: 38,
            borderRadius: 19,
            backgroundColor: "#F3F4F6",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Ionicons name="arrow-back" size={20} color="#111827" />
        </TouchableOpacity>
      </View>

      {renderBody()}

      <Modal visible={leaveVisible} transparent animationType="fade" onRequestClose={closeLeave}>
        <View style={{ flex: 1, justifyContent: "flex-end", backgroundColor: "rgba(0,0,0,0.45)" }}>
          <View
            style={{
              backgroundColor: "#fff",
              borderTopLeftRadius: 20,
              borderTopRightRadius: 20,
              padding: 20,
              paddingBottom: 20 + insets.bottom,
              gap: 10,
            }}
          >
            <Text style={{ fontSize: 17, fontWeight: "700", color: "#111827" }}>
              {t("checkout.unpaid.leaveTitle")}
            </Text>
            <Text style={{ color: "#6B7280", lineHeight: 20 }}>{t("checkout.unpaid.leaveBody")}</Text>
            <TouchableOpacity
              testID="unpaid-stay"
              onPress={closeLeave}
              disabled={releasing}
              accessibilityRole="button"
              style={{ backgroundColor: Colors.primary, borderRadius: 12, paddingVertical: 14, alignItems: "center" }}
            >
              <Text style={{ color: "#fff", fontWeight: "700" }}>{t("checkout.unpaid.stay")}</Text>
            </TouchableOpacity>
            <TouchableOpacity
              testID="unpaid-leave-keep"
              onPress={onLeaveKeep}
              disabled={releasing}
              accessibilityRole="button"
              style={{
                borderWidth: 1,
                borderColor: "#D1D5DB",
                borderRadius: 12,
                paddingVertical: 14,
                alignItems: "center",
              }}
            >
              <Text style={{ color: "#111827", fontWeight: "600" }}>{t("checkout.unpaid.leaveKeep")}</Text>
            </TouchableOpacity>
            <TouchableOpacity
              testID="unpaid-release"
              onPress={onRelease}
              disabled={releasing}
              accessibilityRole="button"
              accessibilityState={{ disabled: releasing, busy: releasing }}
              style={{ paddingVertical: 14, alignItems: "center" }}
            >
              {releasing ? (
                <ActivityIndicator color="#B91C1C" />
              ) : (
                <Text style={{ color: "#B91C1C", fontWeight: "600" }}>{t("checkout.unpaid.cancelAndChange")}</Text>
              )}
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
    </View>
  );
}
