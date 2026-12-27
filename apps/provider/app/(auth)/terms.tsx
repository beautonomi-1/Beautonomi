import { useEffect } from "react";
import { View, ActivityIndicator } from "react-native";
import { useRouter } from "expo-router";
import { webTermsOfServiceUrl } from "@/lib/legal-web";
import { Colors } from "@/constants/colors";
import { openUrlAfterSheetsHidden } from "@/lib/after-modal-settled";

/**
 * Canonical legal text lives on the marketing site at `/terms-and-condition`.
 * This `(auth)` route can be reached before sign-in (e.g. deep link), where the
 * `(app)` in-app browser is not mounted — so open the public URL directly.
 */
export default function TermsScreen() {
  const router = useRouter();

  useEffect(() => {
    openUrlAfterSheetsHidden(webTermsOfServiceUrl()).catch(() => {});
    if (router.canGoBack()) router.back();
  }, [router]);

  return (
    <View style={{ flex: 1, justifyContent: "center", alignItems: "center", backgroundColor: "#fff" }}>
      <ActivityIndicator size="large" color={Colors.primary} />
    </View>
  );
}
