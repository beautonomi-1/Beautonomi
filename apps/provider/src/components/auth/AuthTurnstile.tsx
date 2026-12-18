import { useCallback, useState } from "react";
import { Text, View } from "react-native";
import { WebView } from "react-native-webview";
import { APP_URL, TURNSTILE_SITE_KEY } from "@/config/public-env";
import { SUPABASE_CAPTCHA_CHALLENGE_MESSAGE } from "@/lib/auth/supabase-captcha";

/**
 * Supabase Auth captcha is project-wide, so the challenge is shown up front whenever a
 * site key is configured. Turnstile tokens are single-use: call `note()` after every
 * request that sent `token`, whether it succeeded or not.
 */
export function useAuthCaptcha() {
  const [required, setRequired] = useState(() => Boolean(TURNSTILE_SITE_KEY.trim()));
  const [token, setTokenState] = useState<string | undefined>();
  const [resetKey, setResetKey] = useState(0);
  const [prompted, setPrompted] = useState(false);
  const setToken = useCallback((next: string | undefined) => {
    setTokenState(next);
    if (next) setPrompted(false);
  }, []);
  const note = useCallback((captchaRequired?: boolean) => {
    if (captchaRequired) setRequired(true);
    setTokenState(undefined);
    setResetKey((key) => key + 1);
  }, []);
  const blocked = required && Boolean(TURNSTILE_SITE_KEY.trim()) && !token;
  /** True when the caller must wait for the challenge; also surfaces the hint under the widget. */
  const guard = useCallback(() => {
    if (blocked) setPrompted(true);
    return blocked;
  }, [blocked]);
  return { required, token, resetKey, setToken, note, blocked, guard, prompted };
}

/** Cloudflare Turnstile for native sign-in; posts the token (or "" on expiry/error) back to React Native. */
export function AuthTurnstile({
  onToken,
  resetKey,
  prompted = false,
}: {
  onToken: (token: string | undefined) => void;
  resetKey: number;
  prompted?: boolean;
}) {
  const siteKey = TURNSTILE_SITE_KEY.trim();
  if (!siteKey) return null;
  const baseUrl = APP_URL.trim().startsWith("http") ? APP_URL.trim() : "https://www.beautonomi.co.za";
  const html = `<!DOCTYPE html><html><head>
<meta name="viewport" content="width=device-width, initial-scale=1" />
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
</head><body style="margin:0;display:flex;justify-content:center;background:transparent">
<div class="cf-turnstile" data-sitekey="${siteKey}" data-callback="onTurnstile" data-expired-callback="onTurnstileReset" data-error-callback="onTurnstileReset"></div>
<script>function onTurnstile(token){window.ReactNativeWebView.postMessage(token)}function onTurnstileReset(){window.ReactNativeWebView.postMessage("")}</script>
</body></html>`;
  return (
    <View>
      <WebView
        key={resetKey}
        originWhitelist={["*"]}
        source={{ html, baseUrl }}
        onMessage={(event) => {
          onToken(event.nativeEvent.data?.trim() || undefined);
        }}
        style={{ height: 80, backgroundColor: "transparent" }}
        scrollEnabled={false}
        setSupportMultipleWindows={false}
      />
      {prompted ? (
        <Text accessibilityRole="alert" style={{ color: "#B91C1C", fontSize: 13, textAlign: "center", marginTop: 4 }}>
          {SUPABASE_CAPTCHA_CHALLENGE_MESSAGE}
        </Text>
      ) : null}
    </View>
  );
}
