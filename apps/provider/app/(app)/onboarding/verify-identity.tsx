/**
 * Legacy identity-only route. Canonical verification is the full hub
 * (person KYC + KYB). Keep this path registered so old links do not 404.
 */
import { Redirect } from "expo-router";

export default function OnboardingVerifyIdentityScreen() {
  return <Redirect href={"/(app)/(tabs)/more/settings/verification" as never} />;
}
