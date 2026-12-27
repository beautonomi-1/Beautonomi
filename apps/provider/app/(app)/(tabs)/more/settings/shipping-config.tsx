/**
 * Shipping & collection – configure delivery and collection options for product orders.
 * Full native implementation using provider shipping-config API.
 */
import { useCallback, useEffect, useState } from "react";
import {
  View,
  Text,
  TextInput,
  ScrollView,
  Alert,
  Switch,
  TouchableOpacity,
} from "react-native";
import { useRouter } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import * as Haptics from "expo-haptics";
import { useTranslation } from "@beautonomi/i18n";
import { Colors } from "@/constants/colors";
import { useApi } from "@/hooks/useApi";
import { api } from "@/lib/api-client";
import { ScreenContainer } from "@/components/ui/ScreenContainer";
import { ScreenHeader } from "@/components/ui/ScreenHeader";
import { LoadingState } from "@/components/ui/LoadingState";
import { ErrorState } from "@/components/ui/ErrorState";
import { ActionButton } from "@/components/ui/ActionButton";
import { twStyle } from "@/lib/twStyle";
import { getTenantDefaultCurrency } from "@/lib/config-bundle";
import { alertAfterSheetsHidden } from "@/lib/after-modal-settled";

interface ShippingConfig {
  offers_delivery: boolean;
  offers_collection: boolean;
  delivery_fee: number;
  delivery_fee_type?: "flat" | "weight_based" | "distance_based";
  free_delivery_threshold: number | null;
  delivery_radius_km: number | null;
  weight_rate_per_kg?: number | null;
  distance_rate_per_km?: number | null;
  shipping_provider_preference?: "aramex" | "courier-guy" | "bob-go" | null;
  estimated_delivery_days: number;
  delivery_notes: string | null;
  collection_notes: string | null;
}

const DEFAULTS: ShippingConfig = {
  offers_delivery: false,
  offers_collection: true,
  delivery_fee: 0,
  free_delivery_threshold: null,
  delivery_radius_km: null,
  estimated_delivery_days: 3,
  delivery_notes: null,
  collection_notes: null,
};

type ShippingResponse = { config?: ShippingConfig };

export default function ShippingConfigScreen() {
  const { t } = useTranslation();
  const sh = useCallback(
    (key: string, opts?: Record<string, unknown>) =>
      t("provider.mobile.screens.shippingConfig." + key, opts) as string,
    [t],
  );
  const router = useRouter();
  const tenantCurrency = getTenantDefaultCurrency();
  const { data, loading, error, refresh } = useApi<ShippingResponse>("/api/provider/shipping-config");
  const [config, setConfig] = useState<ShippingConfig>(DEFAULTS);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const raw = (data as ShippingResponse)?.config;
    if (!raw) return;
    setConfig({
      offers_delivery: Boolean(raw.offers_delivery),
      offers_collection: Boolean(raw.offers_collection),
      delivery_fee: Number(raw.delivery_fee) || 0,
      delivery_fee_type: (raw.delivery_fee_type as ShippingConfig["delivery_fee_type"]) ?? "flat",
      free_delivery_threshold: raw.free_delivery_threshold != null ? Number(raw.free_delivery_threshold) : null,
      weight_rate_per_kg: raw.weight_rate_per_kg != null ? Number(raw.weight_rate_per_kg) : null,
      distance_rate_per_km: raw.distance_rate_per_km != null ? Number(raw.distance_rate_per_km) : null,
      shipping_provider_preference: raw.shipping_provider_preference ?? null,
      delivery_radius_km: raw.delivery_radius_km != null ? Number(raw.delivery_radius_km) : null,
      estimated_delivery_days: Number(raw.estimated_delivery_days) || 3,
      delivery_notes: raw.delivery_notes ?? null,
      collection_notes: raw.collection_notes ?? null,
    });
  }, [data]);

  const handleSave = useCallback(async () => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    setSaving(true);
    const res = await api.put<ShippingResponse>("/api/provider/shipping-config", {
      offers_delivery: config.offers_delivery,
      offers_collection: config.offers_collection,
      delivery_fee: config.delivery_fee,
      delivery_fee_type: config.delivery_fee_type ?? "flat",
      free_delivery_threshold: config.free_delivery_threshold,
      weight_rate_per_kg: config.weight_rate_per_kg ?? null,
      distance_rate_per_km: config.distance_rate_per_km ?? null,
      shipping_provider_preference: config.shipping_provider_preference ?? null,
      delivery_radius_km: config.delivery_radius_km,
      estimated_delivery_days: config.estimated_delivery_days,
      delivery_notes: config.delivery_notes,
      collection_notes: config.collection_notes,
    });
    setSaving(false);
    if (res.error) {
      alertAfterSheetsHidden(sh("errorTitle"), res.error.message);
      return;
    }
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    alertAfterSheetsHidden(sh("savedTitle"), sh("savedBody"));
  }, [config]);

  if (loading && !data) {
    return (
      <ScreenContainer scrollable={false}>
        <ScreenHeader title={sh("title")} onBack={() => router.back()} />
        <View style={twStyle("flex-1 items-center justify-center py-12")}>
          <LoadingState />
        </View>
      </ScreenContainer>
    );
  }

  if (error && !data) {
    return (
      <ScreenContainer scrollable={false}>
        <ScreenHeader title={sh("title")} onBack={() => router.back()} />
        <View style={twStyle("flex-1 justify-center px-4")}>
          <ErrorState message={error} onRetry={refresh} />
        </View>
      </ScreenContainer>
    );
  }

  return (
    <ScreenContainer>
      <ScreenHeader title={sh("title")} onBack={() => router.back()} />
      <ScrollView
        style={twStyle("flex-1")}
        contentContainerStyle={{ paddingBottom: 100 }}
        showsVerticalScrollIndicator={false}
      >
        {/* Collection */}
        <View style={twStyle("mx-4 mb-3 rounded-2xl border border-gray-200 bg-white p-4")}>
          <View style={twStyle("flex-row items-center justify-between mb-2")}>
            <View style={twStyle("flex-row items-center")}>
              <Ionicons name="storefront-outline" size={22} color="#111827" />
              <Text style={twStyle("ms-2 text-base font-semibold text-gray-900")}>{sh("inStoreCollection")}</Text>
            </View>
            <Switch
              value={config.offers_collection}
              onValueChange={(v) => setConfig((c) => ({ ...c, offers_collection: v }))}
              trackColor={{ true: Colors.primary, false: "#d1d5db" }}
              thumbColor="#fff"
            />
          </View>
          <Text style={twStyle("text-sm text-gray-500 mb-3")}>{sh("collectionHint")}</Text>

          {config.offers_collection && (
            <View>
              <Text style={twStyle("mb-1.5 text-sm font-medium text-gray-700")}>{sh("collectionNotes")}</Text>
              <Text style={twStyle("mb-1.5 text-xs text-gray-500")}>
                {sh("collectionNotesHint")}
              </Text>
              <TextInput
                style={twStyle("rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-base text-gray-900 min-h-[80px]")}
                value={config.collection_notes ?? ""}
                onChangeText={(t) =>
                  setConfig((c) => ({ ...c, collection_notes: t || null }))
                }
                placeholder={sh("collectionNotesPlaceholder")}
                placeholderTextColor="#9ca3af"
                multiline
                maxLength={500}
                textAlignVertical="top"
              />
            </View>
          )}
        </View>

        {/* Delivery */}
        <View style={twStyle("mx-4 mb-3 rounded-2xl border border-gray-200 bg-white p-4")}>
          <View style={twStyle("flex-row items-center justify-between mb-2")}>
            <View style={twStyle("flex-row items-center")}>
              <Ionicons name="car-outline" size={22} color="#111827" />
              <Text style={twStyle("ms-2 text-base font-semibold text-gray-900")}>{sh("delivery")}</Text>
            </View>
            <Switch
              value={config.offers_delivery}
              onValueChange={(v) => setConfig((c) => ({ ...c, offers_delivery: v }))}
              trackColor={{ true: Colors.primary, false: "#d1d5db" }}
              thumbColor="#fff"
            />
          </View>
          <Text style={twStyle("text-sm text-gray-500 mb-4")}>{sh("deliveryHint")}</Text>

          {config.offers_delivery && (
            <View>
              <View style={{ marginBottom: 12 }}>
                <Text style={twStyle("mb-1.5 text-sm font-medium text-gray-700")}>
                  {sh("deliveryFee", { currency: tenantCurrency })}
                </Text>
                <TextInput
                  style={twStyle("rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-base text-gray-900")}
                  value={String(config.delivery_fee ?? "")}
                  onChangeText={(t) => setConfig((c) => ({ ...c, delivery_fee: parseFloat(t) || 0 }))}
                  keyboardType="decimal-pad"
                  placeholder={sh("feePlaceholder")}
                  placeholderTextColor="#9ca3af"
                />
              </View>
              <View style={{ marginBottom: 12 }}>
                <Text style={twStyle("mb-1.5 text-sm font-medium text-gray-700")}>
                  {sh("freeDeliveryAbove", { currency: tenantCurrency })}
                </Text>
                <TextInput
                  style={twStyle("rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-base text-gray-900")}
                  value={config.free_delivery_threshold != null ? String(config.free_delivery_threshold) : ""}
                  onChangeText={(t) =>
                    setConfig((c) => ({
                      ...c,
                      free_delivery_threshold: t.trim() ? parseFloat(t) || null : null,
                    }))
                  }
                  keyboardType="decimal-pad"
                  placeholder={sh("optionalPlaceholder")}
                  placeholderTextColor="#9ca3af"
                />
              </View>
              <View>
                <Text style={twStyle("mb-1.5 text-sm font-medium text-gray-700")}>{sh("deliveryRadius")}</Text>
                <TextInput
                  style={twStyle("rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-base text-gray-900")}
                  value={config.delivery_radius_km != null ? String(config.delivery_radius_km) : ""}
                  onChangeText={(t) =>
                    setConfig((c) => ({
                      ...c,
                      delivery_radius_km: t.trim() ? parseFloat(t) || null : null,
                    }))
                  }
                  keyboardType="decimal-pad"
                  placeholder={sh("optionalPlaceholder")}
                  placeholderTextColor="#9ca3af"
                />
              </View>
              <View>
                <Text style={twStyle("mb-1.5 text-sm font-medium text-gray-700")}>{sh("estimatedDays")}</Text>
                <TextInput
                  style={twStyle("rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-base text-gray-900")}
                  value={String(config.estimated_delivery_days)}
                  onChangeText={(t) =>
                    setConfig((c) => ({ ...c, estimated_delivery_days: parseInt(t, 10) || 3 }))
                  }
                  keyboardType="number-pad"
                  placeholder="3"
                  placeholderTextColor="#9ca3af"
                />
              </View>
              <View style={{ marginBottom: 12 }}>
                <Text style={twStyle("mb-1.5 text-sm font-medium text-gray-700")}>{sh("courierPreference")}</Text>
                <View style={twStyle("flex-row flex-wrap gap-2")}>
                  {(
                    [
                      { value: null as ShippingConfig["shipping_provider_preference"], label: sh("courierNone") },
                      { value: "aramex" as const, label: "Aramex" },
                      { value: "courier-guy" as const, label: "Courier Guy" },
                      { value: "bob-go" as const, label: "Bob Go" },
                    ] as const
                  ).map((opt) => {
                    const selected = config.shipping_provider_preference === opt.value;
                    return (
                      <TouchableOpacity
                        key={opt.value ?? "none"}
                        onPress={() =>
                          setConfig((c) => ({ ...c, shipping_provider_preference: opt.value }))
                        }
                        style={twStyle(
                          `rounded-full border px-3 py-2 ${selected ? "border-primary bg-primary/10" : "border-gray-200 bg-gray-50"}`,
                        )}
                        accessibilityRole="button"
                        accessibilityState={{ selected }}
                      >
                        <Text
                          style={twStyle(
                            `text-sm font-medium ${selected ? "text-primary" : "text-gray-700"}`,
                          )}
                        >
                          {opt.label}
                        </Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>
                <Text style={twStyle("mt-1 text-xs text-gray-500")}>{sh("courierKeysWebHint")}</Text>
              </View>
              <View>
                <Text style={twStyle("mb-1.5 text-sm font-medium text-gray-700")}>{sh("deliveryNotes")}</Text>
                <TextInput
                  style={twStyle("rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-base text-gray-900 min-h-[80px]")}
                  value={config.delivery_notes ?? ""}
                  onChangeText={(t) => setConfig((c) => ({ ...c, delivery_notes: t || null }))}
                  placeholder={sh("deliveryNotesPlaceholder")}
                  placeholderTextColor="#9ca3af"
                  multiline
                  textAlignVertical="top"
                />
              </View>
            </View>
          )}
        </View>

        <View style={twStyle("mx-4 mb-4 rounded-2xl bg-blue-50 p-4")}>
          <View style={twStyle("flex-row items-center mb-2")}>
            <Ionicons name="information-circle-outline" size={18} color="#2563eb" />
            <Text style={twStyle("ms-2 text-sm font-semibold text-blue-800")}>{sh("howFeesWork")}</Text>
          </View>
          <Text style={twStyle("text-sm text-blue-900 leading-5")}>
            {sh("howFeesWorkBody")}
          </Text>
        </View>

        <View style={twStyle("px-4")}>
          <ActionButton
            label={sh("saveChanges")}
            variant="primary"
            onPress={handleSave}
            loading={saving}
            fullWidth
          />
        </View>
      </ScrollView>
    </ScreenContainer>
  );
}
