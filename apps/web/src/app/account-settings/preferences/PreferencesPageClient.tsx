"use client";

import React, { useState, useEffect, useRef } from "react";
import Breadcrumb from "@/components/ui/breadcrumb";
import BackButton from "@/components/ui/back-button";
import BottomNav from "@/components/layout/bottom-nav";
import { useAuth } from "@/providers/AuthProvider";
import { useCookieConsent } from "@/providers/CookieConsentProvider";
import { useConfigBundle } from "@/providers/ConfigBundleProvider";
import { useRouter } from "next/navigation";
import { fetcher } from "@/lib/http/fetcher";
import { toast } from "sonner";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Edit, Check, X, Globe } from "lucide-react";
import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";
import type { PreferenceOption, Preferences, PreferencesPageInitial } from "./preferences-initial-types";
import { expandLanguagePreferenceOptions } from "./expand-language-options";
import { useTranslation } from "@beautonomi/i18n";

type PreferenceField = "language" | "currency" | "timezone" | null;

const GlobalPreferences: React.FC<{
  initial: PreferencesPageInitial | null;
  accountHomeHref?: string;
  accountHomeLabel?: string;
  showBottomNav?: boolean;
}> = ({
  initial,
  accountHomeHref = "/account-settings",
  accountHomeLabel: accountHomeLabelProp,
  showBottomNav = true,
}) => {
  const { t } = useTranslation();
  const accountHomeLabel = accountHomeLabelProp ?? t("web.accountSettings.preferences.accountSettings");
  const { bundle } = useConfigBundle();
  const tenantCurrency = bundle?.meta?.tenant_region?.default_currency ?? LAST_RESORT_CURRENCY;
  const tenantTimezone =
    bundle?.meta?.tenant_region?.timezone?.trim() || "Africa/Johannesburg";
  const marketSupportedLanguages = bundle?.meta?.tenant_region?.supported_languages ?? [];
  const { user } = useAuth();
  const { allowsFunctional } = useCookieConsent();
  const isProviderUser =
    user?.role === "provider_owner" || user?.role === "provider_staff";
  const [editingField, setEditingField] = useState<PreferenceField>(null);
  const [preferences, setPreferences] = useState<Preferences>(
    () => initial?.preferences ?? { language: null, currency: null, timezone: null },
  );
  const [tempValue, setTempValue] = useState<string>("");
  const [options, setOptions] = useState<{
    languages: PreferenceOption[];
    currencies: PreferenceOption[];
    timezones: PreferenceOption[];
  }>(() => initial?.options ?? { languages: [], currencies: [], timezones: [] });
  const [isLoading, setIsLoading] = useState(() => !initial);
  const [isSaving, setIsSaving] = useState(false);
  const router = useRouter();
  const skipHydrateLoadOnce = useRef(!!initial);

  useEffect(() => {
    if (!user) return;
    if (skipHydrateLoadOnce.current && initial) {
      skipHydrateLoadOnce.current = false;
      return;
    }
    void loadOptionsAndPreferences();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `initial` is stable for this navigation
  }, [user]);

  const loadOptionsAndPreferences = async () => {
    if (!user) return;
    
    try {
      setIsLoading(true);
      
      // Load options and preferences in parallel
      const [langsRes, currenciesRes, timezonesRes, profileRes] = await Promise.all([
        fetcher.get<{ data: PreferenceOption[] }>("/api/public/preference-options?type=language"),
        fetcher.get<{ data: PreferenceOption[] }>("/api/public/preference-options?type=currency"),
        fetcher.get<{ data: PreferenceOption[] }>("/api/public/preference-options?type=timezone"),
        fetcher.get<{ 
          data: { 
            preferred_language: string | null; 
            preferred_currency: string | null; 
            timezone: string | null;
          } 
        }>("/api/me/profile", { cache: "no-store" }),
      ]);

      const loadedOptions = {
        languages: expandLanguagePreferenceOptions(langsRes.data || [], marketSupportedLanguages),
        currencies: currenciesRes.data || [],
        timezones: timezonesRes.data || [],
      };
      
      setOptions(loadedOptions);

      // Now load preferences with the loaded options
      const data = profileRes.data;
      const languageCode = data?.preferred_language || "en";
      const currencyCode = data?.preferred_currency || tenantCurrency;
      const storedTimezone = data?.timezone?.trim() || "";

      const languageOption = loadedOptions.languages.find(l => l.code === languageCode) || 
        loadedOptions.languages.find(l => l.code === "en") || 
        { code: "en", name: t("web.accountSettings.preferences.english") };
      const currencyOption = loadedOptions.currencies.find(c => c.code === currencyCode) || 
        loadedOptions.currencies.find(c => c.code === tenantCurrency) || 
        loadedOptions.currencies.find(c => c.code === LAST_RESORT_CURRENCY) || 
        { code: tenantCurrency, name: tenantCurrency };
      // A stored offset code stays on screen until the customer picks a city zone.
      const timezoneOption = loadedOptions.timezones.find((tz) => tz.code === storedTimezone) ||
        (storedTimezone
          ? { code: storedTimezone, name: storedTimezone }
          : loadedOptions.timezones.find((tz) => tz.code === tenantTimezone) ||
            loadedOptions.timezones.find((tz) => tz.code === "Africa/Johannesburg") ||
            { code: tenantTimezone, name: tenantTimezone });

      setPreferences({
        language: { code: languageOption.code || "en", name: languageOption.name },
        currency: { code: currencyOption.code || tenantCurrency, name: currencyOption.name },
        timezone: { code: timezoneOption.code || tenantTimezone, name: timezoneOption.name },
      });
    } catch (error) {
      console.error("Failed to load preferences:", error);
      toast.error(t("web.accountSettings.preferences.loadFailed"));
    } finally {
      setIsLoading(false);
    }
  };

  const handleEdit = (field: PreferenceField) => {
    if (!field) return;
    
    if (editingField === field) {
      // Cancel edit
      setEditingField(null);
      setTempValue("");
    } else {
      // Start editing
      const currentValue = preferences[field]?.code || "";
      setTempValue(currentValue);
      setEditingField(field);
    }
  };

  const handleSave = async (field: PreferenceField) => {
    if (!field || !tempValue) return;

    try {
      setIsSaving(true);
      const updateData: Record<string, string> = {};
      
      if (field === "language") {
        updateData.preferred_language = tempValue;
      } else if (field === "currency") {
        updateData.preferred_currency = tempValue;
      } else if (field === "timezone") {
        updateData.timezone = tempValue;
      }

      if (field === "language") {
        await fetcher.post("/api/me/preferences", { language: tempValue });
        const { persistClientLanguage } = await import("@/lib/locale/persist-client-language");
        persistClientLanguage(tempValue);
      } else {
        await fetcher.patch("/api/me/profile", updateData);
      }

      if (field === "currency") {
        const code = tempValue.trim().toUpperCase();
        if (allowsFunctional) {
          const { persistClientDisplayCurrency } = await import(
            "@/lib/locale/persist-client-display-currency"
          );
          persistClientDisplayCurrency(code);
        } else if (typeof window !== "undefined") {
          window.dispatchEvent(
            new CustomEvent("beautonomi:preferred-display-currency-changed", {
              detail: { currency: code },
            }),
          );
        }
      }
      
      // Find the option to get the name
      const optionList = field === "language" ? options.languages : 
                        field === "currency" ? options.currencies : 
                        options.timezones;
      const selectedOption = optionList.find(o => o.code === tempValue);
      
      // Update preferences state
      setPreferences({
        ...preferences,
        [field]: {
          code: tempValue,
          name: selectedOption?.name || tempValue,
        },
      });
      
      toast.success(
        field === "language"
          ? t("web.accountSettings.preferences.languageUpdated")
          : field === "currency"
            ? t("web.accountSettings.preferences.currencyUpdated")
            : t("web.accountSettings.preferences.timezoneUpdated"),
      );
      setEditingField(null);
      setTempValue("");
      router.refresh();
    } catch (error: unknown) {
      console.error("Failed to save preference:", error);
      toast.error(error instanceof Error ? error.message : t("web.accountSettings.preferences.saveFailed"));
    } finally {
      setIsSaving(false);
    }
  };

  const getCurrentOptions = (field: PreferenceField): PreferenceOption[] => {
    if (field === "language") return options.languages;
    if (field === "currency") return options.currencies;
    return options.timezones;
  };

  const renderField = (
    label: string, 
    field: PreferenceField,
    icon: React.ReactNode
  ) => {
    if (!field) return null;
    
    const isEditing = editingField === field;
    const currentPreference = preferences[field];
    const currentOptions = getCurrentOptions(field);
    
    return (
      <div className="backdrop-blur-2xl bg-white/60 border border-white/40 shadow-2xl rounded-2xl p-6 mb-6">
        <div className="flex items-center justify-between mb-4">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-gradient-to-br from-[#FF0077]/10 to-[#E6006A]/10 rounded-lg">
              {icon}
            </div>
            <div>
              <h2 className="text-lg font-semibold tracking-tighter text-gray-900">{label}</h2>
              {!isEditing && currentPreference && (
                <p className="text-sm font-light text-gray-600 mt-1">{currentPreference.name}</p>
              )}
            </div>
          </div>
          
          {!isEditing ? (
            <button
              type="button"
              onClick={() => handleEdit(field)}
              className="flex items-center gap-2 px-4 py-2 text-[#FF0077] hover:bg-[#FF0077]/10 rounded-lg transition-colors font-medium"
            >
              <Edit className="w-4 h-4" />
              <span>{t("web.accountSettings.preferences.edit")}</span>
            </button>
          ) : (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => handleEdit(field)}
                className="p-2 text-gray-600 hover:bg-gray-100 rounded-lg transition-colors"
                disabled={isSaving}
              >
                <X className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => handleSave(field)}
                className="p-2 text-[#FF0077] hover:bg-[#FF0077]/10 rounded-lg transition-colors disabled:opacity-50"
                disabled={isSaving || !tempValue}
              >
                {isSaving ? (
                  <span className="text-xs text-gray-500">{t("web.accountSettings.preferences.saving")}</span>
                ) : (
                  <Check className="w-4 h-4" />
                )}
              </button>
            </div>
          )}
        </div>

        {isEditing && (
          <div className="mt-4">
            <Select
              value={tempValue}
              onValueChange={setTempValue}
            >
              <SelectTrigger className="w-full backdrop-blur-sm bg-white/60 border-white/40">
                <SelectValue placeholder={field === "language" ? t("web.accountSettings.preferences.selectLanguage") : field === "currency" ? t("web.accountSettings.preferences.selectCurrency") : t("web.accountSettings.preferences.selectTimezone")} />
              </SelectTrigger>
              <SelectContent>
                {currentOptions.map((option) => (
                  <SelectItem key={option.id} value={option.code || option.name}>
                    {option.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="min-h-screen bg-zinc-50/50 pb-20 md:pb-0">
        <div className="w-full max-w-7xl mx-auto px-4 md:px-6 lg:px-8 py-6 md:py-8">
          <Breadcrumb 
            items={[
              { label: t("web.accountSettings.preferences.breadcrumbHome"), href: "/" },
              { label: accountHomeLabel, href: accountHomeHref },
              { label: t("web.accountSettings.preferences.title") }
            ]} 
          />
          <BackButton href={accountHomeHref} />

          <div className="mt-6">
            <h1 className="text-3xl md:text-4xl font-semibold tracking-tighter text-gray-900 mb-8">
              {t("web.accountSettings.preferences.title")}
            </h1>

            {isLoading ? (
              <div className="flex items-center justify-center py-20">
                <p className="text-sm text-gray-500">{t("web.accountSettings.preferences.loading")}</p>
              </div>
            ) : (
              <div className="flex flex-col lg:flex-row gap-6">
                {/* Main Content */}
                <div className="w-full lg:w-2/3">
                  {renderField(t("web.accountSettings.preferences.preferredLanguage"), "language", <Globe className="w-5 h-5 text-[#FF0077]" />)}
                  {!isProviderUser &&
                    renderField(t("web.accountSettings.preferences.preferredCurrency"), "currency", <Globe className="w-5 h-5 text-[#FF0077]" />)}
                  {renderField(t("web.accountSettings.preferences.timeZone"), "timezone", <Globe className="w-5 h-5 text-[#FF0077]" />)}
                </div>

                {/* Sidebar */}
                <div className="w-full lg:w-1/3">
                  <div className="backdrop-blur-2xl bg-white/60 border border-white/40 shadow-2xl rounded-2xl p-6 sticky top-6">
                    <div className="flex items-center gap-3 mb-4">
                      <div className="p-3 bg-gradient-to-br from-[#FF0077]/10 to-[#E6006A]/10 rounded-xl">
                        <Globe className="w-6 h-6 text-[#FF0077]" />
                      </div>
                      <h2 className="text-lg font-semibold tracking-tighter text-gray-900">
                        {t("web.accountSettings.preferences.sidebarTitle")}
                      </h2>
                    </div>
                    <p className="text-sm font-light text-gray-600 leading-relaxed">
                      {isProviderUser
                        ? t("web.accountSettings.preferences.sidebarProvider")
                        : t("web.accountSettings.preferences.sidebarCustomer")}
                    </p>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
        {showBottomNav ? <BottomNav /> : null}
      </div>
  );
};

export default GlobalPreferences;
