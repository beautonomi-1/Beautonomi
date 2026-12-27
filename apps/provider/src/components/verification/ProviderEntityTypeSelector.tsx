/**
 * Provider entity type selection — plain language, maps to payee_kind.
 */
import { useCallback, useState } from "react";
import { View, Text, TouchableOpacity, TextInput, ActivityIndicator } from "react-native";
import { useTranslation } from "@beautonomi/i18n";
import { twStyle } from "@/lib/twStyle";
import { api } from "@/lib/api-client";
import { getApiErrorMessage } from "@/lib/api-error";
import { alertAfterSheetsHidden } from "@/lib/after-modal-settled";

export type PayeeKind = "individual" | "business";

export type PayeeEntityData = {
  payee_kind: PayeeKind;
  registered_business_name: string | null;
  business_registration_number: string | null;
  business_registration_country: string | null;
  verified_person_role: "owner" | "authorized_representative" | null;
};

type Props = {
  initial: PayeeEntityData;
  onSaved?: (data: PayeeEntityData) => void;
  compact?: boolean;
};

const OPTION_KEYS: Array<{ kind: PayeeKind; titleKey: "individualTitle"; subtitleKey: "individualSubtitle" } | { kind: PayeeKind; titleKey: "businessTitle"; subtitleKey: "businessSubtitle" }> = [
  { kind: "individual", titleKey: "individualTitle", subtitleKey: "individualSubtitle" },
  { kind: "business", titleKey: "businessTitle", subtitleKey: "businessSubtitle" },
];

export function ProviderEntityTypeSelector({ initial, onSaved, compact }: Props) {
  const { t } = useTranslation();
  const et = useCallback(
    (key: string, opts?: Record<string, unknown>) =>
      t(`provider.mobile.components.providerEntityTypeSelector.${key}`, opts) as string,
    [t],
  );
  const [data, setData] = useState<PayeeEntityData>(initial);
  const [saving, setSaving] = useState(false);

  const save = useCallback(
    async (next: PayeeEntityData) => {
      setSaving(true);
      try {
        const res = await api.patch<PayeeEntityData>(
          "/api/provider/settings/payee-entity",
          next,
        );
        if (res.error) throw new Error(getApiErrorMessage(res.error));
        const saved = res.data ?? next;
        setData(saved);
        onSaved?.(saved);
      } catch (err) {
        alertAfterSheetsHidden(et("couldNotSave"), getApiErrorMessage(err));
      } finally {
        setSaving(false);
      }
    },
    [onSaved, et],
  );

  const selectKind = (kind: PayeeKind) => {
    if (kind === data.payee_kind) return;
    alertAfterSheetsHidden(
      et("changeTitle"),
      kind === "individual" ? et("changeIndividual") : et("changeBusiness"),
      [
        { text: et("cancel"), style: "cancel" },
        {
          text: et("continue"),
          onPress: () => {
            if (kind === "individual") {
              void save({
                ...data,
                payee_kind: "individual",
                registered_business_name: null,
                business_registration_number: null,
                business_registration_country: null,
                verified_person_role: null,
              });
              return;
            }
            setData({
              ...data,
              payee_kind: "business",
              verified_person_role: data.verified_person_role ?? "owner",
            });
          },
        },
      ],
    );
  };

  return (
    <View style={twStyle(compact ? "gap-3" : "gap-4")}>
      <View>
        <Text style={twStyle("text-base font-semibold text-slate-900")}>
          {et("heading")}
        </Text>
        {!compact && (
          <Text style={twStyle("mt-1 text-sm text-slate-600")}>
            {et("headingHint")}
          </Text>
        )}
      </View>

      {OPTION_KEYS.map((opt) => {
        const selected = data.payee_kind === opt.kind;
        return (
          <TouchableOpacity
            key={opt.kind}
            onPress={() => selectKind(opt.kind)}
            disabled={saving}
            style={twStyle(
              selected
                ? "rounded-2xl border-2 p-4 border-[#FF0077] bg-pink-50"
                : "rounded-2xl border-2 p-4 border-slate-200 bg-white",
            )}
            accessibilityRole="radio"
            accessibilityState={{ selected }}
          >
            <Text style={twStyle("font-semibold text-slate-900")}>{et(opt.titleKey)}</Text>
            <Text style={twStyle("mt-1 text-sm text-slate-600")}>{et(opt.subtitleKey)}</Text>
          </TouchableOpacity>
        );
      })}

      {data.payee_kind === "business" && (
        <View style={twStyle("gap-3 rounded-2xl border border-slate-200 bg-slate-50 p-4")}>
          <Text style={twStyle("text-sm font-semibold text-slate-800")}>{et("companyDetails")}</Text>
          <TextInput
            value={data.registered_business_name ?? ""}
            onChangeText={(t) => setData((d) => ({ ...d, registered_business_name: t }))}
            placeholder={et("registeredNamePlaceholder")}
            style={twStyle("rounded-xl border border-slate-200 bg-white px-4 py-3 text-base")}
          />
          <TextInput
            value={data.business_registration_number ?? ""}
            onChangeText={(t) => setData((d) => ({ ...d, business_registration_number: t }))}
            placeholder={et("registrationNumberPlaceholder")}
            style={twStyle("rounded-xl border border-slate-200 bg-white px-4 py-3 text-base")}
          />
          <TextInput
            value={data.business_registration_country ?? ""}
            onChangeText={(t) => setData((d) => ({ ...d, business_registration_country: t }))}
            placeholder={et("countryPlaceholder")}
            autoCapitalize="characters"
            style={twStyle("rounded-xl border border-slate-200 bg-white px-4 py-3 text-base")}
          />
          <View style={twStyle("flex-row flex-wrap gap-2")}>
            {(
              [
                ["owner", et("roleOwner")],
                ["authorized_representative", et("roleRep")],
              ] as const
            ).map(([role, label]) => {
              const on = data.verified_person_role === role;
              return (
                <TouchableOpacity
                  key={role}
                  onPress={() => setData((d) => ({ ...d, verified_person_role: role }))}
                  style={twStyle(
                    on
                      ? "rounded-full px-3 py-2 bg-[#FF0077]"
                      : "rounded-full px-3 py-2 bg-white border border-slate-200",
                  )}
                >
                  <Text
                    style={twStyle(
                      on ? "text-sm text-white font-semibold" : "text-sm text-slate-700",
                    )}
                  >
                    {label}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>
          <TouchableOpacity
            onPress={() => {
              if (!data.registered_business_name?.trim()) {
                alertAfterSheetsHidden(et("nameRequiredTitle"), et("nameRequired"));
                return;
              }
              void save(data);
            }}
            disabled={saving}
            style={twStyle("mt-1 items-center rounded-xl bg-slate-900 py-3")}
          >
            {saving ? (
              <ActivityIndicator color="#fff" />
            ) : (
              <Text style={twStyle("font-semibold text-white")}>{et("saveCompany")}</Text>
            )}
          </TouchableOpacity>
        </View>
      )}

      {saving && data.payee_kind === "individual" && (
        <ActivityIndicator style={twStyle("mt-2")} />
      )}
    </View>
  );
}
