import React from "react";
import { View, Text } from "react-native";
import { statusToneColors } from "@beautonomi/utils";

/** Booking payment/charge status pill. Colours come from the shared tone scale. */
export function StatusPill({
  tone,
  label,
  accessibilityLabel,
}: {
  tone: string | null | undefined;
  label: string;
  accessibilityLabel?: string;
}) {
  const c = statusToneColors(tone);
  return (
    <View
      accessible={Boolean(accessibilityLabel)}
      accessibilityLabel={accessibilityLabel}
      style={{
        alignSelf: "flex-start",
        backgroundColor: c.bg,
        borderColor: c.border,
        borderWidth: 1,
        borderRadius: 999,
        paddingHorizontal: 8,
        paddingVertical: 3,
      }}
    >
      <Text style={{ fontSize: 11, fontWeight: "600", color: c.fg }}>{label}</Text>
    </View>
  );
}
