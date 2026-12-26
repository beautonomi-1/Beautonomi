import { useCallback, useEffect, useState } from "react";
import {
  View,
  Text,
  TouchableOpacity,
  ActivityIndicator,
  ScrollView,
  TextInput,
} from "react-native";
import { openUrlAfterSheetsHidden } from "@/lib/after-modal-settled";
import { useTranslation } from "@beautonomi/i18n";
import { useLocalSearchParams, useRouter } from "expo-router";
import { ScreenContainer } from "@/components/ui/ScreenContainer";
import { BeautonomiLogo } from "@/components/ui/BeautonomiLogo";
import { Colors } from "@/constants/colors";
import { useAuth } from "@/providers/AuthProvider";
import { api } from "@/lib/api-client";
import { clearPortalCache } from "@/lib/portal-cache";
import { persistActiveProviderOrgHint } from "@/lib/active-provider-api-hint";
import { useResponsive } from "@/hooks/useResponsive";

type ValidateResponse = {
  valid: boolean;
  already_accepted: boolean;
  expired: boolean;
  business_name: string | null;
  staff_name: string | null;
  email_hint: string | null;
};

type AppLinks = {
  ios: string | null;
  android: string | null;
  huawei: string | null;
};

export default function StaffJoinScreen() {
  const { t } = useTranslation();
  const sj = useCallback(
    (key: string, opts?: Record<string, unknown>) =>
      t(`provider.mobile.screens.staffJoin.${key}`, opts) as string,
    [t],
  );
  const router = useRouter();
  const params = useLocalSearchParams<{ token?: string }>();
  const token = typeof params.token === "string" ? params.token.trim() : "";
  const { user, loading: authLoading } = useAuth();
  const { contentMaxWidth, screenPadding } = useResponsive();

  const [preview, setPreview] = useState<ValidateResponse | null>(null);
  const [appLinks, setAppLinks] = useState<AppLinks | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [accepting, setAccepting] = useState(false);
  const [acceptError, setAcceptError] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [passwordConfirm, setPasswordConfirm] = useState("");
  const [settingPassword, setSettingPassword] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [passwordDone, setPasswordDone] = useState(false);

  useEffect(() => {
    if (!token) {
      setLoadError(sj("missingToken"));
      return;
    }
    let cancelled = false;
    (async () => {
      const res = await api.get<ValidateResponse>(
        `/api/provider/staff/join/validate?token=${encodeURIComponent(token)}`,
      );
      if (cancelled) return;
      if (res.error || !res.data) {
        setLoadError(res.error?.message ?? sj("loadFailed"));
        return;
      }
      setPreview(res.data);
      if (res.data.expired && !res.data.already_accepted) {
        setLoadError(sj("expired"));
      }
    })();
    (async () => {
      const res = await api.get<AppLinks>("/api/public/apps?type=provider");
      if (!cancelled && res.data) setAppLinks(res.data);
    })();
    return () => {
      cancelled = true;
    };
  }, [token, sj]);

  const goToAppHome = useCallback(() => {
    clearPortalCache();
    router.replace("/" as never);
  }, [router]);

  const acceptInvite = useCallback(async () => {
    if (!token || !user) return;
    setAccepting(true);
    setAcceptError(null);
    const res = await api.post<{
      data?: { role?: string; provider_id?: string };
      provider_id?: string;
    }>("/api/provider/staff/join/accept", {
      token,
    });
    setAccepting(false);
    if (res.error) {
      setAcceptError(res.error.message ?? sj("acceptFailed"));
      return;
    }
    const providerId = res.data?.provider_id ?? (res as { provider_id?: string }).provider_id;
    if (providerId) {
      await persistActiveProviderOrgHint(user.id, providerId);
    }
    goToAppHome();
  }, [token, user, goToAppHome]);

  useEffect(() => {
    if (authLoading || !user || !token || !preview?.valid) return;
    if (preview.expired && !preview.already_accepted) return;
    void acceptInvite();
  }, [authLoading, user, token, preview, acceptInvite]);

  const businessName = preview?.business_name ?? sj("teamFallback");

  return (
    <ScreenContainer scrollable={false} edges={["top", "bottom"]} reserveTabBarSpace={false}>
      <ScrollView
        contentContainerStyle={{
          flexGrow: 1,
          justifyContent: "center",
          paddingHorizontal: screenPadding,
          paddingVertical: 24,
        }}
        keyboardShouldPersistTaps="handled"
      >
        <View style={{ width: "100%", maxWidth: contentMaxWidth, alignSelf: "center" }}>
          <View style={{ alignItems: "center", marginBottom: 24 }}>
            <BeautonomiLogo size={40} />
          </View>

          <View
            style={{
              backgroundColor: "#fff",
              borderRadius: 16,
              padding: 24,
              borderWidth: 1,
              borderColor: "#f3f4f6",
            }}
          >
            <Text style={{ fontSize: 22, fontWeight: "700", color: "#111827", marginBottom: 8 }}>
              {sj("joinTitle", { name: businessName })}
            </Text>
            <Text style={{ fontSize: 15, color: "#4b5563", marginBottom: 20 }}>
              {preview?.staff_name
                ? sj("inviteNamed", { name: preview.staff_name })
                : sj("inviteGeneric")}
            </Text>

            {loadError ? (
              <Text style={{ color: "#dc2626", marginBottom: 12, fontSize: 14 }}>{loadError}</Text>
            ) : null}
            {acceptError ? (
              <Text style={{ color: "#dc2626", marginBottom: 12, fontSize: 14 }}>{acceptError}</Text>
            ) : null}

            {authLoading ? (
              <ActivityIndicator color={Colors.primary} />
            ) : !user ? (
              <>
                <Text style={{ fontSize: 14, fontWeight: "600", color: "#111827", marginBottom: 8 }}>
                  {sj("setPasswordTitle")}
                </Text>
                <TextInput
                  secureTextEntry
                  placeholder={sj("passwordLabel")}
                  value={password}
                  onChangeText={setPassword}
                  style={{
                    borderWidth: 1,
                    borderColor: "#e5e7eb",
                    borderRadius: 10,
                    padding: 12,
                    marginBottom: 8,
                  }}
                />
                <TextInput
                  secureTextEntry
                  placeholder={sj("passwordConfirmLabel")}
                  value={passwordConfirm}
                  onChangeText={setPasswordConfirm}
                  style={{
                    borderWidth: 1,
                    borderColor: "#e5e7eb",
                    borderRadius: 10,
                    padding: 12,
                    marginBottom: 8,
                  }}
                />
                {passwordError ? (
                  <Text style={{ color: "#dc2626", marginBottom: 8, fontSize: 13 }}>{passwordError}</Text>
                ) : null}
                {passwordDone ? (
                  <Text style={{ color: "#15803d", marginBottom: 12, fontSize: 13 }}>
                    {sj("setPasswordSuccess")}
                  </Text>
                ) : null}
                <TouchableOpacity
                  style={{
                    backgroundColor: Colors.primary,
                    paddingVertical: 12,
                    borderRadius: 12,
                    alignItems: "center",
                    marginBottom: 16,
                    opacity: settingPassword || !preview?.valid ? 0.6 : 1,
                  }}
                  disabled={settingPassword || !preview?.valid}
                  onPress={async () => {
                    setPasswordError(null);
                    if (password.length < 8) {
                      setPasswordError(sj("passwordTooShort"));
                      return;
                    }
                    if (password !== passwordConfirm) {
                      setPasswordError(sj("passwordMismatch"));
                      return;
                    }
                    setSettingPassword(true);
                    const res = await api.post("/api/provider/staff/join/set-password", {
                      token,
                      password,
                    });
                    setSettingPassword(false);
                    if (res.error) {
                      setPasswordError(res.error.message ?? sj("setPasswordFailed"));
                      return;
                    }
                    setPasswordDone(true);
                  }}
                >
                  <Text style={{ color: "#fff", fontWeight: "600" }}>{sj("setPasswordSubmit")}</Text>
                </TouchableOpacity>
                <Text style={{ fontSize: 14, color: "#4b5563", marginBottom: 16 }}>
                  {preview?.email_hint
                    ? sj("signInHintWithEmail", { email: preview.email_hint })
                    : sj("signInHint")}
                </Text>
                <TouchableOpacity
                  style={{
                    backgroundColor: Colors.primary,
                    paddingVertical: 14,
                    borderRadius: 12,
                    alignItems: "center",
                  }}
                  onPress={() => {
                    const email = preview?.email_hint?.trim();
                    const qs = new URLSearchParams({ joinToken: token });
                    if (email) qs.set("email", email);
                    router.push(`/(auth)/login?${qs.toString()}` as never);
                  }}
                >
                  <Text style={{ color: "#fff", fontWeight: "600", fontSize: 16 }}>{sj("signInContinue")}</Text>
                </TouchableOpacity>
              </>
            ) : accepting ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <ActivityIndicator color={Colors.primary} />
                <Text style={{ color: "#6b7280" }}>{sj("settingUp")}</Text>
              </View>
            ) : preview?.already_accepted ? (
              <TouchableOpacity
                style={{
                  backgroundColor: Colors.primary,
                  paddingVertical: 14,
                  borderRadius: 12,
                  alignItems: "center",
                }}
                onPress={goToAppHome}
              >
                <Text style={{ color: "#fff", fontWeight: "600", fontSize: 16 }}>{sj("openApp")}</Text>
              </TouchableOpacity>
            ) : (
              <TouchableOpacity
                style={{
                  backgroundColor: Colors.primary,
                  paddingVertical: 14,
                  borderRadius: 12,
                  alignItems: "center",
                  opacity: preview?.valid ? 1 : 0.5,
                }}
                disabled={!preview?.valid}
                onPress={acceptInvite}
              >
                <Text style={{ color: "#fff", fontWeight: "600", fontSize: 16 }}>{sj("acceptInvite")}</Text>
              </TouchableOpacity>
            )}
          </View>

          {(appLinks?.ios || appLinks?.android) && (
            <View style={{ marginTop: 24, alignItems: "center" }}>
              <Text style={{ fontWeight: "600", color: "#111827", marginBottom: 8 }}>
                {sj("getApp")}
              </Text>
              {appLinks.ios ? (
                <TouchableOpacity onPress={() => openUrlAfterSheetsHidden(appLinks.ios!)}>
                  <Text style={{ color: Colors.primary, marginBottom: 4 }}>{sj("downloadIos")}</Text>
                </TouchableOpacity>
              ) : null}
              {appLinks.android ? (
                <TouchableOpacity onPress={() => openUrlAfterSheetsHidden(appLinks.android!)}>
                  <Text style={{ color: Colors.primary }}>{sj("downloadAndroid")}</Text>
                </TouchableOpacity>
              ) : null}
            </View>
          )}
        </View>
      </ScrollView>
    </ScreenContainer>
  );
}
