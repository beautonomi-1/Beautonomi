import { useState, useEffect, useCallback } from "react";
import { View, Text, TextInput, Switch } from "react-native";
import { useTranslation } from "@beautonomi/i18n";
import { Ionicons } from "@expo/vector-icons";
import * as Haptics from "expo-haptics";
import { useApi, useApiMutation } from "@/hooks/useApi";
import { ScreenContainer } from "@/components/ui/ScreenContainer";
import { ScreenHeader } from "@/components/ui/ScreenHeader";
import { ActionButton } from "@/components/ui/ActionButton";
import { LoadingState } from "@/components/ui/LoadingState";
import { StatCard } from "@/components/ui/StatCard";
import { formatCurrency } from "@/lib/format";
import { getTenantDefaultCurrency } from "@/lib/config-bundle";
import { twStyle } from "@/lib/twStyle";
import { alertAfterSheetsHidden } from "@/lib/after-modal-settled";

interface GiftCardSettings {
  enabled: boolean;
  terms: string | null;
  isUsingPlatformDefault: boolean;
  min_value: number;
  max_value: number;
  default_expiry_months: number;
  custom_min_value?: number | null;
  custom_max_value?: number | null;
  custom_expiry_months?: number | null;
  stats?: {
    total_sold: number;
    total_redeemed: number;
    outstanding_balance: number;
    active_cards: number;
  };
}

export default function GiftCardsSettingsScreen() {
  const { t } = useTranslation();
  const gc = useCallback(
    (key: string, opts?: Record<string, unknown>) =>
      t(`provider.mobile.screens.giftCardsSettings.${key}`, opts) as string,
    [t],
  );
  const { data: settings, loading, refresh } = useApi<GiftCardSettings>(
    "/api/provider/settings/sales/gift-cards"
  );
  const { execute: saveSettings, loading: saving } = useApiMutation("patch");

  const [enabled, setEnabled] = useState(false);
  const [useCustom, setUseCustom] = useState(false);
  const [customMin, setCustomMin] = useState("");
  const [customMax, setCustomMax] = useState("");
  const [customExpiry, setCustomExpiry] = useState("");
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    if (settings) {
      setEnabled(settings.enabled);
      const hasCustom =
        settings.custom_min_value != null ||
        settings.custom_max_value != null ||
        settings.custom_expiry_months != null;
      setUseCustom(hasCustom);
      setCustomMin(
        settings.custom_min_value != null
          ? String(settings.custom_min_value)
          : ""
      );
      setCustomMax(
        settings.custom_max_value != null
          ? String(settings.custom_max_value)
          : ""
      );
      setCustomExpiry(
        settings.custom_expiry_months != null
          ? String(settings.custom_expiry_months)
          : ""
      );
    }
  }, [settings]);

  function update(fn: () => void) {
    fn();
    setDirty(true);
  }

  async function handleSave() {
    const payload: Record<string, unknown> = {
      gift_cards_enabled: enabled,
    };
    if (useCustom) {
      if (customMin) payload.custom_min_value = Number(customMin);
      if (customMax) payload.custom_max_value = Number(customMax);
      if (customExpiry) payload.custom_expiry_months = Number(customExpiry);
    } else {
      payload.custom_min_value = null;
      payload.custom_max_value = null;
      payload.custom_expiry_months = null;
    }
    const { error } = await saveSettings(
      "/api/provider/settings/sales/gift-cards",
      payload
    );
    if (error) {
      alertAfterSheetsHidden(gc("errorTitle"), error);
      return;
    }
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    setDirty(false);
    refresh();
  }

  if (loading && !settings) {
    return (
      <ScreenContainer>
        <ScreenHeader title={gc("title")} showBack />
        <LoadingState message={gc("loading")} />
      </ScreenContainer>
    );
  }

  const stats = settings?.stats;

  return (
    <ScreenContainer>
      <ScreenHeader
        title={gc("title")}
        showBack
        subtitle={gc("subtitle")}
      />

      {stats && (
        <View style={twStyle("mb-4")}>
          <View style={twStyle("flex-row")}>
            <View style={[twStyle("flex-1"), { marginEnd: 8 }]}>
              <StatCard
                title={gc("statSold")}
                value={formatCurrency(stats.total_sold)}
                icon="card-outline"
                iconColor="#22c55e"
                iconBg="bg-green-50"
                compact
              />
            </View>
            <View style={twStyle("flex-1")}>
              <StatCard
                title={gc("statActive")}
                value={String(stats.active_cards)}
                icon="gift-outline"
                iconColor="#a855f7"
                iconBg="bg-purple-50"
                compact
              />
            </View>
          </View>
          <View style={twStyle("mt-2 flex-row")}>
            <View style={[twStyle("flex-1"), { marginEnd: 8 }]}>
              <StatCard
                title={gc("statRedeemed")}
                value={formatCurrency(stats.total_redeemed)}
                icon="checkmark-circle-outline"
                iconColor="#6366f1"
                iconBg="bg-indigo-50"
                compact
              />
            </View>
            <View style={twStyle("flex-1")}>
              <StatCard
                title={gc("statOutstanding")}
                value={formatCurrency(stats.outstanding_balance)}
                icon="wallet-outline"
                iconColor="#f59e0b"
                iconBg="bg-amber-50"
                compact
              />
            </View>
          </View>
        </View>
      )}

      {settings?.isUsingPlatformDefault && !useCustom && (
        <View style={twStyle("mb-4 flex-row rounded-xl border border-amber-100 bg-amber-50 p-3")}>
          <Ionicons
            name="information-circle"
            size={16}
            color="#f59e0b"
            style={{ marginTop: 1 }}
          />
          <Text style={twStyle("ms-2 flex-1 text-xs leading-4 text-amber-700")}>
            {gc("platformDefaultsBanner")}
          </Text>
        </View>
      )}

      <View style={twStyle("mb-4 rounded-2xl border border-gray-100 bg-white p-4")}>
        <View style={twStyle("flex-row items-center justify-between")}>
          <View style={twStyle("flex-row flex-1 items-center")}>
            <View style={twStyle("h-11 w-11 items-center justify-center rounded-xl bg-purple-50")}>
              <Ionicons name="gift" size={22} color="#a855f7" />
            </View>
            <View style={twStyle("ms-3 flex-1")}>
              <Text style={twStyle("text-[15px] font-semibold text-gray-900")}>
                {gc("enableTitle")}
              </Text>
              <Text style={twStyle("text-xs text-gray-500")}>
                {gc("enableHint")}
              </Text>
            </View>
          </View>
          <Switch
            value={enabled}
            onValueChange={(v) => update(() => setEnabled(v))}
            trackColor={{ false: "#d1d5db", true: "#818cf8" }}
            thumbColor={enabled ? "#6366f1" : "#f4f4f5"}
          />
        </View>
      </View>

      {enabled && (
        <>
          {/* Platform defaults display */}
          <Text style={twStyle("mb-2 text-xs font-semibold uppercase tracking-wider text-gray-400")}>
            {gc("platformDefaults")}
          </Text>
          <View style={twStyle("mb-4 rounded-xl bg-gray-50 p-4")}>
            <View style={twStyle("mb-2 flex-row justify-between")}>
              <Text style={twStyle("text-xs text-gray-500")}>{gc("minValue")}</Text>
              <Text style={twStyle("text-sm font-medium text-gray-900")}>
                {`${getTenantDefaultCurrency()} ${settings?.min_value ?? 50}`}
              </Text>
            </View>
            <View style={twStyle("mb-2 flex-row justify-between")}>
              <Text style={twStyle("text-xs text-gray-500")}>{gc("maxValue")}</Text>
              <Text style={twStyle("text-sm font-medium text-gray-900")}>
                {`${getTenantDefaultCurrency()} ${settings?.max_value ?? 10000}`}
              </Text>
            </View>
            <View style={twStyle("flex-row justify-between")}>
              <Text style={twStyle("text-xs text-gray-500")}>{gc("defaultExpiry")}</Text>
              <Text style={twStyle("text-sm font-medium text-gray-900")}>
                {gc("monthsCount", { count: settings?.default_expiry_months ?? 12 })}
              </Text>
            </View>
          </View>

          {/* Custom overrides */}
          <View style={twStyle("mb-4 rounded-2xl border border-gray-100 bg-white p-4")}>
            <View style={twStyle("mb-3 flex-row items-center justify-between")}>
              <View style={twStyle("flex-1")}>
                <Text style={twStyle("text-sm font-medium text-gray-900")}>
                  {gc("customValues")}
                </Text>
                <Text style={twStyle("text-xs text-gray-500")}>
                  {gc("customValuesHint")}
                </Text>
              </View>
              <Switch
                value={useCustom}
                onValueChange={(v) => update(() => setUseCustom(v))}
                trackColor={{ false: "#d1d5db", true: "#818cf8" }}
                thumbColor={useCustom ? "#6366f1" : "#f4f4f5"}
              />
            </View>

            {useCustom && (
              <>
                <View style={twStyle("border-t border-gray-100 pt-3")}>
                  <Text style={twStyle("mb-1 text-sm font-medium text-gray-700")}>
                    {gc("minValueCurrency", { currency: getTenantDefaultCurrency() })}
                  </Text>
                  <TextInput
                    style={twStyle("mb-3 rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-base text-gray-900")}
                    value={customMin}
                    onChangeText={(text) => update(() => setCustomMin(text))}
                    keyboardType="decimal-pad"
                    placeholder={gc("defaultPlaceholder", { value: settings?.min_value ?? 50 })}
                    placeholderTextColor="#9ca3af"
                  />
                  <Text style={twStyle("mb-1 text-sm font-medium text-gray-700")}>
                    {gc("maxValueCurrency", { currency: getTenantDefaultCurrency() })}
                  </Text>
                  <TextInput
                    style={twStyle("mb-3 rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-base text-gray-900")}
                    value={customMax}
                    onChangeText={(text) => update(() => setCustomMax(text))}
                    keyboardType="decimal-pad"
                    placeholder={gc("defaultPlaceholder", { value: settings?.max_value ?? 10000 })}
                    placeholderTextColor="#9ca3af"
                  />
                  <Text style={twStyle("mb-1 text-sm font-medium text-gray-700")}>
                    {gc("expiryMonths")}
                  </Text>
                  <TextInput
                    style={twStyle("rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-base text-gray-900")}
                    value={customExpiry}
                    onChangeText={(text) => update(() => setCustomExpiry(text))}
                    keyboardType="number-pad"
                    placeholder={gc("defaultPlaceholder", { value: settings?.default_expiry_months ?? 12 })}
                    placeholderTextColor="#9ca3af"
                  />
                </View>
              </>
            )}
          </View>

          {/* How it works */}
          <View style={twStyle("mb-4 rounded-xl bg-indigo-50 p-4")}>
            <Text style={twStyle("mb-2 text-sm font-semibold text-indigo-900")}>
              {gc("howTitle")}
            </Text>
            <View>
              {[gc("howStep1"), gc("howStep2"), gc("howStep3")].map((step, idx) => (
                <View key={idx} style={[twStyle("flex-row items-start"), idx > 0 ? { marginTop: 8 } : undefined]}>
                  <View style={twStyle("mt-0.5 h-4 w-4 items-center justify-center rounded-full bg-indigo-200")}>
                    <Text style={twStyle("text-[9px] font-bold text-indigo-700")}>
                      {idx + 1}
                    </Text>
                  </View>
                  <Text style={twStyle("ms-2 flex-1 text-xs text-indigo-700")}>
                    {step}
                  </Text>
                </View>
              ))}
            </View>
          </View>

          {settings?.terms && (
            <View style={twStyle("mb-4 rounded-xl border border-gray-100 bg-white p-4")}>
              <Text style={twStyle("mb-1 text-xs font-medium text-gray-500")}>
                {gc("terms")}
              </Text>
              <Text style={twStyle("text-sm leading-5 text-gray-700")}>
                {settings.terms}
              </Text>
            </View>
          )}
        </>
      )}

      <ActionButton
        label={gc("saveCta")}
        onPress={handleSave}
        loading={saving}
        disabled={!dirty}
        fullWidth
      />
      <View style={twStyle("h-8")} />
    </ScreenContainer>
  );
}
