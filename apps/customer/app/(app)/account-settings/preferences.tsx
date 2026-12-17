/**
 * **Language & region** — primary Account entry for language, currency, and timezone.
 *
 * Saves `preferred_language`, `preferred_currency`, and `timezone` on the user (via `/api/me/profile` PATCH
 * and the same DB columns as `POST /api/me/preferences`).
 *
 * **Currency display expectation:** `useFormatCurrency` converts browse prices into the saved
 * currency with the indicative FX rate and leaves the charge amount unchanged until that rate exists.
 * Checkout still uses the market currency. Screens that format with `getTenantDefaultCurrency()` directly
 * keep showing the market price.
 */
import { useEffect, useState, useCallback, useMemo } from "react";
import {
  View,
  Text,
  TouchableOpacity,
  Modal,
  ScrollView,
  Pressable,
  Alert,
  ActivityIndicator,
  DeviceEventEmitter,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { api } from "@/lib/api-client";
import { invalidateMeProfileCache } from "@/lib/api-response-cache";
import { ScreenFrame } from "@/components/ScreenFrame";
import { Colors } from "@/constants/colors";
import { useTheme } from "@/providers/ThemeProvider";
import { useThemedColors } from "@/hooks/useThemedColors";
import {
  DEFAULT_MARKET_HOST,
  GLOBAL_ENTRY_HOST,
  MARKET_HOST_OPTIONS,
  getRuntimeMarketHost,
  setRuntimeMarketHost,
} from "@/config/public-env";
import { useConfigBundle } from "@/providers/ConfigBundleProvider";
import {
  clearConfigBundleCache,
  fetchConfigBundle,
  getTenantDefaultCurrency,
} from "@/lib/config-bundle";
import { changeLanguage } from "@/lib/i18n";
import { getApiErrorMessage } from "@/lib/api-error";
import { currencySelectLabel, LAST_RESORT_CURRENCY } from "@beautonomi/utils";
import {
  coerceMobileUiLanguage,
  getLanguageMeta,
  isRegistryLanguage,
  normalizeLanguageCode,
  resolveLanguage,
  formatLanguageOptionLabel,
  reviewedUiLanguageOptions,
  useTranslation,
} from "@beautonomi/i18n";

/* ------------------------------------------------------------------ */
/*  Types                                                              */
/* ------------------------------------------------------------------ */

interface UserProfile {
  preferred_language: string | null;
  preferred_currency: string | null;
  timezone: string | null;
}

interface PickerOption {
  value: string;
  label: string;
}

interface MarketOption {
  host: string;
  label: string;
}

type PreferenceField = "preferred_language" | "preferred_currency" | "timezone";

/** Matches `/api/public/preference-options` rows (same source as web account preferences). */
interface PreferenceOptionRow {
  id: string;
  type: "language" | "currency" | "timezone";
  code: string | null;
  name: string;
  display_order?: number;
}

/* ------------------------------------------------------------------ */
/*  Fallback lists (used when API empty or unavailable — mirrors web resilience) */
/* ------------------------------------------------------------------ */

/** Every bundled catalog. Saving uses the same code the picker shows. */
const LANGUAGE_OPTIONS: PickerOption[] = reviewedUiLanguageOptions().map((lang) => ({
  value: lang.code,
  label: formatLanguageOptionLabel(lang),
}));

/** Only when the API is unreachable — single tenant default code (no invented ISO list). */
function buildMinimalCurrencyFallback(tenantDefault: string | null | undefined): PickerOption[] {
  const td = (tenantDefault?.trim() || LAST_RESORT_CURRENCY).toUpperCase();
  return [{ value: td, label: currencySelectLabel(td) }];
}

function isSelectableIanaTimeZone(raw: string): boolean {
  const tz = raw.trim();
  if (!tz || tz.startsWith("Etc/")) return false;
  if (tz !== "UTC" && !/^[A-Za-z]+(?:\/[A-Za-z0-9_+-]+)+$/.test(tz)) return false;
  try {
    Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const TIMEZONE_OPTIONS: PickerOption[] = [
  { value: "Africa/Johannesburg", label: "Africa/Johannesburg (SAST)" },
  { value: "Africa/Nairobi", label: "Africa/Nairobi (EAT)" },
  { value: "Africa/Lagos", label: "Africa/Lagos (WAT)" },
  { value: "Africa/Accra", label: "Africa/Accra (GMT)" },
  { value: "Africa/Cairo", label: "Africa/Cairo (EET)" },
  { value: "UTC", label: "UTC" },
  { value: "America/New_York", label: "America/New_York (EST)" },
  { value: "Europe/London", label: "Europe/London (GMT)" },
];

/** Some proxies return `{ data: [...] }` inside an already-unwrapped body — normalise to an array. */
function coercePreferenceOptionRows(raw: unknown): PreferenceOptionRow[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw as PreferenceOptionRow[];
  if (typeof raw === "object" && raw !== null && "data" in raw && Array.isArray((raw as { data: unknown }).data)) {
    return (raw as { data: PreferenceOptionRow[] }).data;
  }
  return [];
}

function mapPreferenceRowsToPicker(rows: PreferenceOptionRow[] | null | undefined): PickerOption[] {
  if (!rows?.length) return [];
  const out: PickerOption[] = [];
  for (const r of rows) {
    const code = r.code?.trim();
    if (!code) continue;
    const label = (r.name?.trim() || code) as string;
    out.push({ value: code, label });
  }
  return out;
}

function preferApiOrFallback(api: PickerOption[], fallback: PickerOption[]): PickerOption[] {
  return api.length > 0 ? api : fallback;
}

/* ------------------------------------------------------------------ */
/*  Helper                                                             */
/* ------------------------------------------------------------------ */

function displayLabel(
  options: PickerOption[],
  value: string | null,
  fallback: string,
): string {
  if (!value) return fallback;
  const exact = options.find((o) => o.value === value);
  if (exact) return exact.label;
  if (!isRegistryLanguage(value)) return value;
  const normalized = normalizeLanguageCode(value);
  const match = options.find((o) => o.value === normalized);
  if (match) return match.label;
  const meta = getLanguageMeta(normalized);
  return `${meta.nativeName} (${meta.name})`;
}

function normalizeHost(value: string | null | undefined): string {
  if (!value) return "";
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return "";
  const withProtocol = trimmed.includes("://") ? trimmed : `https://${trimmed}`;
  try {
    return new URL(withProtocol).hostname.toLowerCase();
  } catch {
    return trimmed.replace(/^https?:\/\//, "").split("/")[0]?.split(":")[0] ?? "";
  }
}

function buildMarketOptions(): MarketOption[] {
  const fromEnv = MARKET_HOST_OPTIONS.split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [rawHost, rawLabel] = entry.includes("|") ? entry.split("|", 2) : [entry, entry];
      const host = normalizeHost(rawHost);
      const label = (rawLabel || rawHost || "").trim();
      return host ? { host, label } : null;
    })
    .filter(Boolean) as MarketOption[];

  if (fromEnv.length > 0) return fromEnv;

  const defaults: MarketOption[] = [];
  const global = normalizeHost(GLOBAL_ENTRY_HOST);
  const fallback = normalizeHost(DEFAULT_MARKET_HOST);
  if (global) defaults.push({ host: global, label: `${global} (Global entry)` });
  if (fallback && fallback !== global) defaults.push({ host: fallback, label: `${fallback} (Default market)` });
  if (defaults.length === 0) defaults.push({ host: "beautonomi.co.za", label: "beautonomi.co.za (SA)" });
  return defaults;
}

/* ------------------------------------------------------------------ */
/*  Screen                                                             */
/* ------------------------------------------------------------------ */

function AppearanceSection() {
  const { themeMode, setThemeMode, isDark } = useTheme();
  const themed = useThemedColors();
  const { t } = useTranslation();
  const modes = [
    { key: "light" as const, label: t("customer.preferencesScreen.appearanceLight"), icon: "sunny-outline" as const },
    { key: "dark" as const, label: t("customer.preferencesScreen.appearanceDark"), icon: "moon-outline" as const },
    { key: "system" as const, label: t("customer.preferencesScreen.appearanceSystem"), icon: "phone-portrait-outline" as const },
  ];

  return (
    <View>
      <Text style={{ fontSize: 18, fontWeight: "700", color: themed.textPrimary, marginBottom: 4 }}>
        {t("customer.preferencesScreen.appearanceTitle")}
      </Text>
      <Text style={{ fontSize: 14, color: themed.textSecondary, marginBottom: 12 }}>
        {t("customer.preferencesScreen.appearanceSubtitle")}
      </Text>
      <View>
        {modes.map((m, index) => {
          const selected = themeMode === m.key;
          return (
            <TouchableOpacity
              key={m.key}
              onPress={() => setThemeMode(m.key)}
              style={{
                backgroundColor: selected ? themed.primarySoft : themed.surface,
                borderRadius: 12,
                padding: 16,
                borderWidth: 1,
                borderColor: selected ? Colors.primary : themed.border,
                flexDirection: "row",
                alignItems: "center",
                marginTop: index === 0 ? 0 : 8,
              }}
              activeOpacity={0.7}
              accessibilityRole="radio"
              accessibilityState={{ selected }}
            >
              <Ionicons name={m.icon} size={20} color={selected ? Colors.primary : themed.textMuted} />
              <Text style={{ marginStart: 12, flex: 1, fontWeight: "500", color: themed.textPrimary }}>{m.label}</Text>
              {selected && (
                <Ionicons name="checkmark-circle" size={22} color={Colors.primary} />
              )}
            </TouchableOpacity>
          );
        })}
      </View>
      <Text style={{ fontSize: 12, color: themed.textMuted, marginTop: 8 }}>
        {isDark
          ? t("customer.preferencesScreen.appearanceHintDark")
          : themeMode === "system"
            ? t("customer.preferencesScreen.appearanceHintSystem")
            : t("customer.preferencesScreen.appearanceHintLight")}
      </Text>
    </View>
  );
}

export default function PreferencesScreen() {
  const { bundle, refresh: refreshConfigBundle } = useConfigBundle();
  const { t } = useTranslation();

  const [currencyOptions, setCurrencyOptions] = useState<PickerOption[]>(() =>
    buildMinimalCurrencyFallback(getTenantDefaultCurrency()),
  );
  const [timezoneOptions, setTimezoneOptions] = useState<PickerOption[]>(TIMEZONE_OPTIONS);

  const fieldConfig = useMemo(() => {
    const tenantCur =
      bundle?.meta?.tenant_region?.default_currency ?? getTenantDefaultCurrency();
    const defaultTz =
      bundle?.meta?.tenant_region?.timezone?.trim() || "Africa/Johannesburg";
    return [
      {
        field: "preferred_language" as const,
        label: t("customer.preferencesScreen.languageLabel"),
        options: LANGUAGE_OPTIONS,
        defaultValue: "en",
        modalTitle: t("customer.preferencesScreen.languageModal"),
      },
      {
        field: "preferred_currency" as const,
        label: t("customer.preferencesScreen.currencyLabel"),
        options: currencyOptions,
        defaultValue: tenantCur,
        modalTitle: t("customer.preferencesScreen.currencyModal"),
      },
      {
        field: "timezone" as const,
        label: t("customer.preferencesScreen.timezoneLabel"),
        options: timezoneOptions,
        defaultValue: defaultTz,
        modalTitle: t("customer.preferencesScreen.timezoneModal"),
      },
    ];
  }, [
    bundle?.meta?.tenant_region?.default_currency,
    bundle?.meta?.tenant_region?.timezone,
    currencyOptions,
    timezoneOptions,
    t,
  ]);

  const [profile, setProfile] = useState<UserProfile>({
    preferred_language: null,
    preferred_currency: null,
    timezone: null,
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [currentMarketHost, setCurrentMarketHost] = useState<string>(
    normalizeHost(getRuntimeMarketHost()),
  );

  const [pickerField, setPickerField] = useState<PreferenceField | null>(null);
  const pickerConfig = fieldConfig.find((c) => c.field === pickerField) ?? null;
  const marketOptions = buildMarketOptions();

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [curRes, tzRes, profileRes] = await Promise.all([
        api.get<PreferenceOptionRow[]>("/api/public/preference-options?type=currency"),
        api.get<PreferenceOptionRow[]>("/api/public/preference-options?type=timezone"),
        api.get<UserProfile>("/api/me/profile"),
      ]);

      const curFromApi = mapPreferenceRowsToPicker(coercePreferenceOptionRows(curRes.data));
      const tenantDefault =
        bundle?.meta?.tenant_region?.default_currency ?? getTenantDefaultCurrency();
      const mappedCur = curFromApi.map((o) => ({
        value: o.value,
        label: o.label || currencySelectLabel(o.value),
      }));
      setCurrencyOptions(
        mappedCur.length > 0 ? mappedCur : buildMinimalCurrencyFallback(tenantDefault),
      );

      const apiZones = mapPreferenceRowsToPicker(coercePreferenceOptionRows(tzRes.data)).filter((row) =>
        isSelectableIanaTimeZone(row.value),
      );
      setTimezoneOptions(preferApiOrFallback(apiZones, TIMEZONE_OPTIONS));

      if (profileRes.error) {
        setError(getApiErrorMessage(profileRes.error, t("customer.preferencesScreen.loadFailed")));
        return;
      }
      const rawProfile = profileRes.data as UserProfile | { data?: UserProfile } | null | undefined;
      const profilePayload =
        rawProfile && typeof rawProfile === "object" && "data" in rawProfile && rawProfile.data
          ? rawProfile.data
          : rawProfile;
      if (profilePayload && typeof profilePayload === "object" && "preferred_language" in profilePayload) {
        setProfile({
          preferred_language: profilePayload.preferred_language
            ? coerceMobileUiLanguage(profilePayload.preferred_language)
            : null,
          preferred_currency: profilePayload.preferred_currency ?? null,
          timezone: profilePayload.timezone ?? null,
        });
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : t("customer.preferencesScreen.loadFailed"));
    } finally {
      setLoading(false);
    }
  }, [bundle?.meta?.tenant_region?.default_currency, bundle?.meta?.tenant_region?.supported_languages, t]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    // Keep local state in sync with any deep-link based runtime switch.
    setCurrentMarketHost(normalizeHost(getRuntimeMarketHost()));
  }, []);

  // When profile loads with a saved language, align i18n (same DB field as /api/me/preferences).
  useEffect(() => {
    const raw = profile.preferred_language?.trim();
    if (!raw) return;
    const code = coerceMobileUiLanguage(raw);
    void import("@beautonomi/i18n").then(({ i18n }) => {
      const cur = normalizeLanguageCode(i18n.language || "en");
      if (cur !== code) void changeLanguage(code);
    });
  }, [profile.preferred_language]);

  const selectOption = useCallback(
    async (field: PreferenceField, value: string) => {
      const previous = { ...profile };
      const next = { ...profile, [field]: value };
      setProfile(next);
      setPickerField(null);
      setSaving(true);

      try {
        const storedValue =
          field === "preferred_language" ? coerceMobileUiLanguage(value) : value;
        const res = await api.patch<UserProfile>("/api/me/profile", {
          [field]: storedValue,
        });
        if (res.error) {
          setProfile(previous);
          Alert.alert(
            t("common.error"),
            getApiErrorMessage(res.error, t("customer.preferencesScreen.savePrefError")),
          );
        } else {
          invalidateMeProfileCache();
          DeviceEventEmitter.emit("beautonomi:profile-preferences-changed");
        }
        if (!res.error && field === "preferred_language") {
          const { directionChanged } = await changeLanguage(coerceMobileUiLanguage(storedValue));
          if (directionChanged) {
            const { promptReloadIfDirectionChanged } = await import("@/lib/i18n");
            promptReloadIfDirectionChanged(directionChanged, Alert.alert, {
              title: t("customer.mobile.screens.languageScreen.restartRequiredTitle"),
              body: t("customer.mobile.screens.languageScreen.restartRequiredBody"),
              reload: t("customer.mobile.screens.languageScreen.restartNow"),
            });
          }
        }
      } catch {
        setProfile(previous);
        Alert.alert(t("common.error"), t("customer.preferencesScreen.savePrefRetry"));
      } finally {
        setSaving(false);
      }
    },
    [profile, t],
  );

  const selectMarketHost = useCallback(async (host: string) => {
    const normalized = normalizeHost(host);
    if (!normalized || normalized === currentMarketHost) return;
    const previousLanguage = profile.preferred_language
      ? normalizeLanguageCode(profile.preferred_language)
      : null;
    await setRuntimeMarketHost(normalized);
    setCurrentMarketHost(normalized);
    let marketSupported = bundle?.meta?.tenant_region?.supported_languages ?? [];
    try {
      clearConfigBundleCache();
      const refreshedBundle = await fetchConfigBundle({
        platform: "customer",
        environment: __DEV__ ? "development" : "production",
      });
      marketSupported = refreshedBundle?.meta?.tenant_region?.supported_languages ?? [];
      await refreshConfigBundle();
    } catch {
      // Non-fatal: tenant metadata may refresh on next app launch.
    }
    const resolvedLanguage = resolveLanguage(previousLanguage, marketSupported);
    const languageChanged =
      Boolean(previousLanguage) &&
      marketSupported.length > 0 &&
      resolvedLanguage.toLowerCase() !== previousLanguage!.toLowerCase();

    if (languageChanged) {
      setProfile((prev) => ({ ...prev, preferred_language: resolvedLanguage }));
      try {
        await api.patch<UserProfile>("/api/me/profile", {
          preferred_language: resolvedLanguage,
        });
      } catch {
        // Non-fatal: UI language still updates locally.
      }
      await changeLanguage(resolvedLanguage);
    }

    const previousLanguageLabel =
      displayLabel(LANGUAGE_OPTIONS, previousLanguage, previousLanguage ?? "") ||
      previousLanguage ||
      "";
    const resolvedLanguageLabel =
      displayLabel(LANGUAGE_OPTIONS, resolvedLanguage, resolvedLanguage) || resolvedLanguage;

    const bodyLines = [
      t("customer.preferencesScreen.marketUpdatedBody", { host: normalized }),
      ...(languageChanged
        ? [
            t("customer.preferencesScreen.marketLanguageFallbackBody", {
              language: resolvedLanguageLabel,
              previousLanguage: previousLanguageLabel,
            }),
          ]
        : []),
    ];

    Alert.alert(t("customer.preferencesScreen.marketUpdatedTitle"), bodyLines.join("\n\n"));
  }, [
    bundle,
    currentMarketHost,
    profile.preferred_language,
    refreshConfigBundle,
    t,
  ]);

  const themed = useThemedColors();

  return (
    <>
      <ScreenFrame loading={loading} error={error} onRetry={load}>
        <View>
          <View>
            <Text style={{ fontSize: 18, fontWeight: "700", color: themed.textPrimary }}>
              {t("customer.preferencesScreen.title")}
            </Text>
            <Text style={{ fontSize: 14, color: themed.textSecondary, marginTop: 4 }}>
              {t("customer.preferencesScreen.subtitle")}
            </Text>
          </View>

          <View style={{ marginTop: 24 }}>
            {fieldConfig.map((config, index) => (
              <TouchableOpacity
                key={config.field}
                onPress={() => setPickerField(config.field)}
                disabled={saving}
                style={{ backgroundColor: themed.surface, borderRadius: 12, padding: 16, borderWidth: 1, borderColor: themed.border, marginTop: index === 0 ? 0 : 12 }}
                activeOpacity={0.7}
              >
                <Text style={{ fontSize: 14, color: themed.textSecondary, marginBottom: 4 }}>{config.label}</Text>
                <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                  <Text style={{ fontWeight: "500", color: themed.textPrimary }}>
                    {displayLabel(
                      config.options,
                      profile[config.field],
                      config.options.find((o) => o.value === config.defaultValue)?.label ??
                        config.defaultValue,
                    )}
                  </Text>
                  <Text style={{ color: themed.textMuted, fontSize: 18 }}>›</Text>
                </View>
              </TouchableOpacity>
            ))}
          </View>

          {saving && (
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", paddingVertical: 8, marginTop: 24 }}>
              <ActivityIndicator size="small" color={Colors.primary} />
              <Text style={{ fontSize: 14, color: themed.textSecondary, marginStart: 8 }}>
                {t("customer.preferencesScreen.saving")}
              </Text>
            </View>
          )}

          <View style={{ marginTop: 24 }}>
            <AppearanceSection />
          </View>

          <View style={{ marginTop: 24 }}>
            <Text style={{ fontSize: 18, fontWeight: "700", color: themed.textPrimary, marginBottom: 4 }}>
              {t("customer.preferencesScreen.marketTitle")}
            </Text>
            <Text style={{ fontSize: 14, color: themed.textSecondary, marginBottom: 12 }}>
              {t("customer.preferencesScreen.marketSubtitle")}
            </Text>
            {marketOptions.map((option, index) => {
              const selected = currentMarketHost === option.host;
              return (
                <TouchableOpacity
                  key={option.host}
                  onPress={() => selectMarketHost(option.host)}
                  style={{
                    backgroundColor: themed.surface,
                    borderRadius: 16,
                    padding: 16,
                    borderWidth: 2,
                    borderColor: selected ? "#222222" : "transparent",
                    marginTop: index === 0 ? 0 : 8,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                  }}
                  activeOpacity={0.7}
                  accessibilityRole="radio"
                  accessibilityState={{ selected }}
                >
                  <View style={{ flex: 1 }}>
                    <Text style={{ fontWeight: "500", color: themed.textPrimary }}>{option.label}</Text>
                    <Text style={{ marginTop: 2, fontSize: 12, color: themed.textSecondary }}>{option.host}</Text>
                  </View>
                  {selected ? <Ionicons name="checkmark-circle" size={22} color={Colors.primary} /> : null}
                </TouchableOpacity>
              );
            })}
          </View>
        </View>
      </ScreenFrame>

      <Modal
        visible={pickerField !== null}
        transparent
        animationType="slide"
        onRequestClose={() => setPickerField(null)}
      >
        <Pressable style={{ flex: 1, justifyContent: "flex-end", backgroundColor: "rgba(0,0,0,0.4)" }} onPress={() => setPickerField(null)}>
          <Pressable style={{ backgroundColor: themed.surface, borderTopLeftRadius: 24, borderTopRightRadius: 24, maxHeight: "70%" }} onPress={(e) => e.stopPropagation()}>
            <View style={{ alignItems: "center", paddingTop: 8 }}>
              <View style={{ width: 40, height: 5, borderRadius: 999, backgroundColor: themed.border }} />
            </View>
            <View style={{ paddingVertical: 14, paddingHorizontal: 20 }}>
              <Text style={{ fontWeight: "700", fontSize: 18, color: themed.textPrimary }}>
                {pickerConfig?.modalTitle ?? t("customer.preferencesScreen.selectFallback")}
              </Text>
            </View>
            <ScrollView style={{ paddingHorizontal: 14, paddingBottom: 24 }} keyboardShouldPersistTaps="handled">
              <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
              {pickerConfig?.options.map((option) => {
                const stored = pickerField ? profile[pickerField] : null;
                const resolved =
                  stored ?? (pickerConfig ? String(pickerConfig.defaultValue ?? "") : "");
                const isSelected = resolved === option.value;
                return (
                  <TouchableOpacity
                    key={option.value}
                    style={{ width: "50%", padding: 6 }}
                    onPress={() => {
                      if (pickerField) selectOption(pickerField, option.value);
                    }}
                  >
                    <View
                      style={{
                        borderRadius: 16,
                        borderWidth: 2,
                        borderColor: isSelected ? "#222222" : "transparent",
                        backgroundColor: isSelected ? themed.surface : themed.background,
                        paddingVertical: 14,
                        paddingHorizontal: 12,
                        minHeight: 68,
                        justifyContent: "center",
                      }}
                    >
                      <Text style={{ fontSize: 16, fontWeight: "600", color: themed.textPrimary }}>
                        {option.label}
                      </Text>
                    </View>
                  </TouchableOpacity>
                );
              })}
              </View>
            </ScrollView>
          </Pressable>
        </Pressable>
      </Modal>
    </>
  );
}
