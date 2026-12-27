import { useCallback, useEffect, useState } from "react";
import {
  View,
  Text,
  TouchableOpacity,
  ScrollView,
  ActivityIndicator,
  Platform,
} from "react-native";
import { openUrlAfterSheetsHidden } from "@/lib/after-modal-settled";
import { Ionicons } from "@expo/vector-icons";
import { BeautonomiLogo } from "@/components/ui/BeautonomiLogo";
import { Colors } from "@/constants/colors";
import {
  hasAcceptedCurrentPartnerEula,
  storePartnerEulaAcceptance,
  PARTNER_EULA_VERSION,
} from "@/lib/legal-acceptance";
import { webPartnerEulaUrl, webPrivacyPolicyUrl } from "@/lib/legal-web";
import { api } from "@/lib/api-client";
import { useTranslation } from "@beautonomi/i18n";
import { useAuth } from "@/providers/AuthProvider";
import { confirmUseDifferentAccount } from "@/lib/confirm-use-different-account";

type Props = {
  children: React.ReactNode;
};

export function LegalAcceptanceGate({ children }: Props) {
  const { t } = useTranslation();
  const lg = (key: string) => t(`provider.mobile.components.legalAcceptanceGate.${key}`) as string;
  const { session, signOut } = useAuth();
  const userId = session?.user?.id ?? null;
  const [loading, setLoading] = useState(true);
  const [accepted, setAccepted] = useState(false);
  const [checked, setChecked] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const ok = await hasAcceptedCurrentPartnerEula();
      if (!cancelled) {
        setAccepted(ok);
        setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const syncServerAcceptance = useCallback(async () => {
    if (!userId) return;
    await api.post("/api/me/legal-acceptance", {
      app: "partner",
      version: PARTNER_EULA_VERSION,
    });
  }, [userId]);

  useEffect(() => {
    if (userId && accepted) {
      void syncServerAcceptance().catch(() => {});
    }
  }, [userId, accepted, syncServerAcceptance]);

  const onContinue = useCallback(async () => {
    if (!checked || submitting) return;
    setSubmitting(true);
    try {
      await storePartnerEulaAcceptance();
      setAccepted(true);
      if (userId) {
        await syncServerAcceptance();
      }
    } finally {
      setSubmitting(false);
    }
  }, [checked, submitting, userId, syncServerAcceptance]);

  if (loading) {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: "#fff" }}>
        <ActivityIndicator size="large" color={Colors.primary} />
      </View>
    );
  }

  if (accepted) {
    return <>{children}</>;
  }

  return (
    <View style={{ flex: 1, backgroundColor: "#fff" }}>
      <ScrollView
        contentContainerStyle={{
          flexGrow: 1,
          padding: 24,
          paddingTop: Platform.OS === "ios" ? 56 : 32,
          maxWidth: 520,
          width: "100%",
          alignSelf: "center",
        }}
      >
        <BeautonomiLogo size={32} />
        <Text style={{ marginTop: 24, fontSize: 24, fontWeight: "700", color: "#111827" }}>
          {lg("title")}
        </Text>
        <Text style={{ marginTop: 12, fontSize: 15, lineHeight: 22, color: "#4B5563" }}>
          {session ? lg("bodySignedIn") : lg("bodyGuest")}
        </Text>

        <TouchableOpacity
          onPress={() => openUrlAfterSheetsHidden(webPartnerEulaUrl()).catch(() => {})}
          style={{
            marginTop: 20,
            flexDirection: "row",
            alignItems: "center",
            padding: 14,
            borderRadius: 12,
            borderWidth: 1,
            borderColor: Colors.gray[200],
            backgroundColor: Colors.gray[50],
          }}
          accessibilityRole="link"
        >
          <Ionicons name="document-text-outline" size={22} color={Colors.primary} />
          <Text style={{ marginStart: 10, flex: 1, fontSize: 15, fontWeight: "600", color: "#111827" }}>
            {lg("readFullEula")}
          </Text>
          <Ionicons name="open-outline" size={18} color={Colors.gray[400]} />
        </TouchableOpacity>

        <TouchableOpacity
          onPress={() => setChecked((v) => !v)}
          style={{ marginTop: 20, flexDirection: "row", alignItems: "flex-start" }}
          accessibilityRole="checkbox"
          accessibilityState={{ checked }}
        >
          <Ionicons
            name={checked ? "checkbox" : "square-outline"}
            size={24}
            color={checked ? Colors.primary : Colors.gray[400]}
            style={{ marginTop: 2 }}
          />
          <Text style={{ marginStart: 10, flex: 1, fontSize: 14, lineHeight: 20, color: "#374151" }}>
            {lg("agreeLead")}{" "}
            <Text
              style={{ fontWeight: "600", color: Colors.primary, textDecorationLine: "underline" }}
              onPress={() => openUrlAfterSheetsHidden(webPartnerEulaUrl()).catch(() => {})}
            >
              {lg("eula")}
            </Text>{" "}
            {lg("and")}{" "}
            <Text
              style={{ fontWeight: "600", color: Colors.primary, textDecorationLine: "underline" }}
              onPress={() => openUrlAfterSheetsHidden(webPrivacyPolicyUrl()).catch(() => {})}
            >
              {lg("privacyPolicy")}
            </Text>
            .
          </Text>
        </TouchableOpacity>

        <TouchableOpacity
          onPress={() => void onContinue()}
          disabled={!checked || submitting}
          style={{
            marginTop: 24,
            minHeight: 48,
            borderRadius: 14,
            backgroundColor: !checked || submitting ? Colors.gray[300] : Colors.primary,
            alignItems: "center",
            justifyContent: "center",
            paddingHorizontal: 20,
          }}
          accessibilityRole="button"
          accessibilityState={{ disabled: !checked || submitting }}
        >
          {submitting ? (
            <ActivityIndicator color="#fff" />
          ) : (
            <Text style={{ color: "#fff", fontWeight: "700", fontSize: 16 }}>{t("common.continue") as string}</Text>
          )}
        </TouchableOpacity>

        {session ? (
          <TouchableOpacity
            onPress={() => confirmUseDifferentAccount(t, signOut)}
            style={{ marginTop: 16, alignItems: "center", paddingVertical: 12 }}
            accessibilityRole="button"
            accessibilityLabel={t("common.useDifferentAccount") as string}
          >
            <Text style={{ fontSize: 14, fontWeight: "600", color: Colors.gray[500], textDecorationLine: "underline" }}>
              {t("common.useDifferentAccount")}
            </Text>
          </TouchableOpacity>
        ) : null}
      </ScrollView>
    </View>
  );
}
