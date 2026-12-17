import { View, Text, TouchableOpacity } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import {
  chipsFromParams,
  removeChip,
  relaxations,
  type SearchIntentChipKind,
  type SearchParamsRecord,
} from "@beautonomi/utils";
import { useTranslation } from "@beautonomi/i18n";
import { Colors } from "@/constants/colors";

type Props = {
  params: SearchParamsRecord;
  total?: number;
  onParamsChange: (next: SearchParamsRecord) => void;
  showRelaxations?: boolean;
};

export function SearchIntentBar({ params, total, onParamsChange, showRelaxations }: Props) {
  const { t } = useTranslation();
  const chips = chipsFromParams(params);
  if (params.nl !== "1" && chips.length === 0) return null;
  const rel = showRelaxations ? relaxations(params) : [];

  return (
    <View style={{ marginBottom: 12, gap: 8 }}>
      {params.nlq && chips.length > 0 ? (
        <Text style={{ fontSize: 13, color: Colors.gray[600] }}>
          {t("customer.searchScreen.nl.summary", {
            summary: chips.map((c) => c.label).join(" · "),
          })}
          {total != null
            ? ` · ${t("customer.searchScreen.nl.resultCount", { count: total })}`
            : ""}
        </Text>
      ) : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {chips.map((chip) => (
          <TouchableOpacity
            key={`${chip.kind}-${chip.label}`}
            onPress={() => onParamsChange(removeChip(params, chip.kind as SearchIntentChipKind))}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              paddingHorizontal: 12,
              paddingVertical: 8,
              borderRadius: 999,
              backgroundColor: "#FFF0F6",
              borderWidth: 1,
              borderColor: "#FFD6E8",
            }}
            accessibilityLabel={t("customer.searchScreen.nl.removeChip", { label: chip.label })}
          >
            <Text style={{ fontSize: 14, color: Colors.gray[900] }}>{chip.label}</Text>
            <Ionicons name="close" size={16} color={Colors.gray[600]} />
          </TouchableOpacity>
        ))}
      </View>
      {rel.length > 0 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {rel.map((r) => (
            <TouchableOpacity
              key={r.id}
              onPress={() => onParamsChange(r.params)}
              style={{
                paddingHorizontal: 12,
                paddingVertical: 8,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: Colors.gray[300],
              }}
            >
              <Text style={{ fontSize: 13, color: Colors.gray[800] }}>
                {t(`customer.searchScreen.nl.${r.labelKey}`)}
              </Text>
            </TouchableOpacity>
          ))}
        </View>
      ) : null}
    </View>
  );
}