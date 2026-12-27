import { useState, useEffect, useCallback } from "react";
import { View, Text, TextInput, Switch, TouchableOpacity } from "react-native";
import Slider from "@react-native-community/slider";
import { Ionicons } from "@expo/vector-icons";
import * as Haptics from "expo-haptics";
import { useTranslation } from "@beautonomi/i18n";
import { useApi, useApiMutation } from "@/hooks/useApi";
import { ScreenContainer } from "@/components/ui/ScreenContainer";
import { ScreenHeader } from "@/components/ui/ScreenHeader";
import { ActionButton } from "@/components/ui/ActionButton";
import { LoadingState } from "@/components/ui/LoadingState";
import { ErrorState } from "@/components/ui/ErrorState";
import { twStyle } from "@/lib/twStyle";
import { alertAfterSheetsHidden } from "@/lib/after-modal-settled";

interface DistanceSettings {
  max_service_distance_km: number;
  is_distance_filter_enabled: boolean;
  at_home_distance_km?: number | null;
  in_salon_distance_km?: number | null;
  show_distance_to_clients?: boolean;
}

const PRESET_DISTANCES = [5, 10, 15, 25, 50, 100];

export default function DistanceSettingsScreen() {
  const { t } = useTranslation();
  const ds = useCallback(
    (key: string, opts?: Record<string, unknown>) =>
      t(`provider.mobile.screens.distanceSettings.${key}`, opts) as string,
    [t],
  );
  const { data: settings, loading, error: loadError, refresh } = useApi<DistanceSettings>("/api/provider/distance-settings");
  const { execute: saveSettings, loading: saving } = useApiMutation("patch");

  const [enabled, setEnabled] = useState(false);
  const [maxDistance, setMaxDistance] = useState("10");
  const [atHomeDistance, setAtHomeDistance] = useState("");
  const [showToClients, setShowToClients] = useState(true);
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    if (settings) {
      setEnabled(settings.is_distance_filter_enabled);
      setMaxDistance(String(settings.max_service_distance_km));
      setAtHomeDistance(settings.at_home_distance_km != null ? String(settings.at_home_distance_km) : "");
      setShowToClients(settings.show_distance_to_clients ?? true);
    }
  }, [settings]);

  function update(fn: () => void) {
    fn();
    setDirty(true);
  }

  async function handleSave() {
    if (enabled) {
      const dist = parseFloat(maxDistance);
      if (isNaN(dist) || dist < 1 || dist > 200) {
        alertAfterSheetsHidden(ds("invalidTitle"), ds("invalidDistance"));
        return;
      }
    }
    const payload: Record<string, unknown> = {
      is_distance_filter_enabled: enabled,
      show_distance_to_clients: showToClients,
    };
    if (enabled) {
      payload.max_service_distance_km = parseFloat(maxDistance);
    }
    if (atHomeDistance) {
      const ahDist = parseFloat(atHomeDistance);
      if (!isNaN(ahDist) && ahDist > 0) payload.at_home_distance_km = ahDist;
    }
    const { error } = await saveSettings("/api/provider/distance-settings", payload);
    if (error) alertAfterSheetsHidden(ds("errorTitle"), error);
    else {
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setDirty(false);
      refresh();
    }
  }

  if (loading && !settings && !loadError) return <LoadingState />;
  if (loadError && !settings) {
    return (
      <ScreenContainer scrollable={false}>
        <ScreenHeader title={ds("title")} showBack subtitle={ds("subtitle")} />
        <ErrorState message={loadError} onRetry={refresh} />
      </ScreenContainer>
    );
  }

  const dist = parseFloat(maxDistance) || 0;
  const sliderValue = Math.min(100, Math.max(1, dist || 10));

  return (
    <ScreenContainer>
      <ScreenHeader title={ds("title")} showBack subtitle={ds("subtitle")} />

      {enabled && dist > 0 && (
        <View style={twStyle("mb-4 items-center rounded-2xl border border-gray-100 bg-white p-6")}>
          <View style={twStyle("h-24 w-24 items-center justify-center rounded-full border-4 border-indigo-200 bg-indigo-50")}>
            <View style={twStyle("h-12 w-12 items-center justify-center rounded-full bg-indigo-100")}>
              <Ionicons name="location" size={24} color="#6366f1" />
            </View>
          </View>
          <Text style={twStyle("mt-3 text-2xl font-bold text-gray-900")}>{ds("kmValue", { km: dist })}</Text>
          <Text style={twStyle("text-xs text-gray-500")}>{ds("subtitle")}</Text>
          {atHomeDistance && parseFloat(atHomeDistance) > 0 && (
            <Text style={twStyle("mt-1 text-xs text-indigo-500")}>
              {ds("atHomeServices", { km: atHomeDistance })}
            </Text>
          )}
        </View>
      )}

      <View style={twStyle("mb-4 rounded-2xl border border-gray-100 bg-white p-4")}>
        <View style={twStyle("mb-4 flex-row items-center justify-between")}>
          <View style={twStyle("flex-1")}>
            <Text style={twStyle("text-sm font-medium text-gray-900")}>{ds("enableTitle")}</Text>
            <Text style={twStyle("text-xs text-gray-500")}>{ds("enableHint")}</Text>
          </View>
          <Switch
            value={enabled}
            onValueChange={(v) => update(() => setEnabled(v))}
            trackColor={{ false: "#d1d5db", true: "#818cf8" }}
            thumbColor={enabled ? "#6366f1" : "#f4f4f5"}
          />
        </View>

        {enabled && (
          <>
            <View style={twStyle("mb-3 border-t border-gray-100 pt-3")}>
              <Text style={twStyle("mb-1 text-sm font-medium text-gray-700")}>
                {ds("maxDistance")}
              </Text>
              <View style={twStyle("mb-3 rounded-xl border border-gray-200 bg-gray-50 p-4")}>
                <View style={twStyle("mb-2 flex-row items-baseline justify-between")}>
                  <Text style={twStyle("text-2xl font-bold text-gray-900 tabular-nums")}>
                    {ds("kmValue", { km: dist })}
                  </Text>
                  <Text style={twStyle("text-xs text-gray-500")}>{ds("dragToAdjust")}</Text>
                </View>
                <Slider
                  style={{ width: "100%", height: 40 }}
                  minimumValue={1}
                  maximumValue={100}
                  step={1}
                  value={sliderValue}
                  onValueChange={(value: number) =>
                    update(() => setMaxDistance(String(Math.round(value))))
                  }
                  onSlidingStart={() =>
                    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
                  }
                  minimumTrackTintColor="#6366f1"
                  maximumTrackTintColor="#e5e7eb"
                  thumbTintColor="#6366f1"
                  accessibilityLabel={ds("maxDistanceA11y")}
                />
                <View style={twStyle("mt-1 flex-row justify-between")}>
                  <Text style={twStyle("text-xs text-gray-400")}>{ds("sliderMin")}</Text>
                  <Text style={twStyle("text-xs text-gray-400")}>{ds("sliderMax")}</Text>
                </View>
              </View>
              <TextInput
                style={twStyle("mb-2 rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-base text-gray-900")}
                value={maxDistance}
                onChangeText={(text) => update(() => setMaxDistance(text))}
                keyboardType="decimal-pad"
                placeholder="10"
                placeholderTextColor="#9ca3af"
              />
              <View style={twStyle("flex-row flex-wrap")}>
                {PRESET_DISTANCES.map((d) => (
                  <TouchableOpacity
                    key={d}
                    style={[twStyle(`rounded-full px-3 py-1.5 ${
                      dist === d ? "bg-indigo-600" : "bg-gray-100"
                    }`), { marginEnd: 8, marginBottom: 8 }]}
                    onPress={() => update(() => setMaxDistance(String(d)))}
                  >
                    <Text
                      style={twStyle(`text-xs font-medium ${
                        dist === d ? "text-white" : "text-gray-600"
                      }`)}
                    >
                      {ds("kmValue", { km: d })}
                    </Text>
                  </TouchableOpacity>
                ))}
                <TouchableOpacity
                  style={[twStyle(`rounded-full px-3 py-1.5 ${
                    !enabled ? "bg-emerald-600" : "bg-gray-100"
                  }`), { marginEnd: 8, marginBottom: 8 }]}
                  onPress={() =>
                    update(() => {
                      setEnabled(false);
                      setMaxDistance("");
                    })
                  }
                >
                  <Text
                    style={twStyle(`text-xs font-medium ${
                      !enabled ? "text-white" : "text-gray-600"
                    }`)}
                  >
                    {ds("noLimit")}
                  </Text>
                </TouchableOpacity>
              </View>
            </View>

            <View style={twStyle("mb-3 border-t border-gray-100 pt-3")}>
              <Text style={twStyle("mb-1 text-sm font-medium text-gray-700")}>
                {ds("atHomeDistance")}
              </Text>
              <Text style={twStyle("mb-2 text-xs text-gray-400")}>
                {ds("atHomeHint")}
              </Text>
              <TextInput
                style={twStyle("rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-base text-gray-900")}
                value={atHomeDistance}
                onChangeText={(text) => update(() => setAtHomeDistance(text))}
                keyboardType="decimal-pad"
                placeholder={ds("sameAsAbove")}
                placeholderTextColor="#9ca3af"
              />
            </View>

            <View style={twStyle("border-t border-gray-100 pt-3")}>
              <View style={twStyle("flex-row items-center justify-between")}>
                <View style={twStyle("flex-1")}>
                  <Text style={twStyle("text-sm font-medium text-gray-900")}>
                    {ds("showToClients")}
                  </Text>
                  <Text style={twStyle("text-xs text-gray-500")}>
                    {ds("showToClientsHint")}
                  </Text>
                </View>
                <Switch
                  value={showToClients}
                  onValueChange={(v) => update(() => setShowToClients(v))}
                  trackColor={{ false: "#d1d5db", true: "#818cf8" }}
                  thumbColor={showToClients ? "#6366f1" : "#f4f4f5"}
                />
              </View>
            </View>
          </>
        )}
      </View>

      <ActionButton label={ds("save")} onPress={handleSave} loading={saving} disabled={!dirty} fullWidth />
      <View style={twStyle("h-8")} />
    </ScreenContainer>
  );
}
