import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { WebView } from "react-native-webview";
import { APP_URL, TURNSTILE_SITE_KEY } from "@/config/public-env";
import { SUPABASE_CAPTCHA_CHALLENGE_MESSAGE } from "@/lib/auth/supabase-captcha";
import { captureError } from "@/lib/sentry";

/**
 * Supabase Auth captcha is project-wide, so the challenge is shown up front whenever a
 * site key is configured. Turnstile tokens are single-use: call `note()` after every
 * request that sent `token`, whether it succeeded or not.
 */
export function useAuthCaptcha() {
  const siteKeyConfigured = Boolean(TURNSTILE_SITE_KEY.trim());
  const [required, setRequired] = useState(() => siteKeyConfigured);
  const [token, setTokenState] = useState<string | undefined>();
  const [resetKey, setResetKey] = useState(0);
  const [prompted, setPrompted] = useState(false);
  const configurationBlocked = required && !siteKeyConfigured;
  const setToken = useCallback((next: string | undefined) => {
    setTokenState(next);
    if (next) setPrompted(false);
  }, []);
  const note = useCallback((captchaRequired?: boolean) => {
    if (captchaRequired) setRequired(true);
    setTokenState(undefined);
    setResetKey((key) => key + 1);
  }, []);
  const retry = useCallback(() => {
    setTokenState(undefined);
    setResetKey((key) => key + 1);
  }, []);
  const blocked = required && Boolean(TURNSTILE_SITE_KEY.trim()) && !token;
  /** True when the caller must wait for the challenge; also surfaces the hint under the widget. */
  const guard = useCallback(() => {
    if (blocked) setPrompted(true);
    return blocked;
  }, [blocked]);
  return { required, token, resetKey, setToken, note, retry, blocked, guard, prompted, configurationBlocked, siteKeyConfigured };
}

/** Cloudflare Turnstile for native sign-in; posts the token (or "" on expiry/error) back to React Native. */
export function AuthTurnstile({
  onToken,
  resetKey,
  prompted = false,
  onRetry,
}: {
  onToken: (token: string | undefined) => void;
  resetKey: number;
  prompted?: boolean;
  onRetry?: () => void;
}) {
  const siteKey = TURNSTILE_SITE_KEY.trim();
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!siteKey) {
      captureError(new Error("turnstile_site_key_missing"), { scope: "auth_captcha_misconfigured" });
    }
  }, [siteKey]);
  if (!siteKey) {
    return (
      <Text accessibilityRole="alert" style={{ color: "#B91C1C", fontSize: 13, textAlign: "center", marginVertical: 8 }}>
        Sign-in security check is unavailable in this app version. Please update the app.
      </Text>
    );
  }
  const baseUrl = APP_URL.trim().startsWith("http") ? APP_URL.trim() : "https://www.beautonomi.co.za";
  const html = `<!DOCTYPE html><html><head>
<meta name="viewport" content="width=device-width, initial-scale=1" />
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
</head><body style="margin:0;display:flex;justify-content:center;background:transparent">
<div class="cf-turnstile" data-sitekey="${siteKey}" data-callback="onTurnstile" data-expired-callback="onTurnstileReset" data-error-callback="onTurnstileError"></div>
<script>
function onTurnstile(token){window.ReactNativeWebView.postMessage(JSON.stringify({type:"token",token:token}))}
function onTurnstileReset(){window.ReactNativeWebView.postMessage(JSON.stringify({type:"reset"}))}
function onTurnstileError(){window.ReactNativeWebView.postMessage(JSON.stringify({type:"error"}))}
</script>
</body></html>`;
  return (
    <View>
      {loading ? <ActivityIndicator size="small" style={{ marginVertical: 12 }} /> : null}
      <WebView
        key={resetKey}
        originWhitelist={["*"]}
        source={{ html, baseUrl }}
        onLoadEnd={() => setLoading(false)}
        onMessage={(event) => {
          const raw = event.nativeEvent.data?.trim() || "";
          try {
            const parsed = JSON.parse(raw) as { type?: string; token?: string };
            if (parsed.type === "token") {
              setFailed(false);
              onToken(parsed.token?.trim() || undefined);
              return;
            }
            if (parsed.type === "error") {
              setFailed(true);
              onToken(undefined);
              return;
            }
            onToken(undefined);
          } catch {
            onToken(raw || undefined);
          }
        }}
        style={{ height: 80, backgroundColor: "transparent" }}
        scrollEnabled={false}
        setSupportMultipleWindows={false}
      />
      {failed ? (
        <Pressable
          onPress={() => {
            setFailed(false);
            setLoading(true);
            onRetry?.();
          }}
          accessibilityRole="button"
          accessibilityLabel="Retry security check"
        >
          <Text style={{ color: "#B91C1C", fontSize: 13, textAlign: "center", marginTop: 4 }}>
            Security check failed. Tap to retry.
          </Text>
        </Pressable>
      ) : null}
      {prompted ? (
        <Text accessibilityRole="alert" style={{ color: "#B91C1C", fontSize: 13, textAlign: "center", marginTop: 4 }}>
          {SUPABASE_CAPTCHA_CHALLENGE_MESSAGE}
        </Text>
      ) : null}
    </View>
  );
}
