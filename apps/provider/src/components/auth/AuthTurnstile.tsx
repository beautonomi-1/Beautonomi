import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { WebView } from "react-native-webview";
import { SUPABASE_CAPTCHA_CHALLENGE_MESSAGE } from "@/lib/auth/supabase-captcha";
import { useTurnstileSiteKey } from "@/lib/auth/turnstile-site-key";
import { captureError } from "@/lib/sentry";

/** Hostname registered on the production Turnstile widget; preview uses the same site key. */
export const TURNSTILE_WIDGET_ORIGIN = "https://www.beautonomi.co.za";

const TURNSTILE_ORIGIN_WHITELIST = [
  "*",
  "https://*",
  "https://challenges.cloudflare.com",
  "about:blank",
  "about:srcdoc",
];

/**
 * Supabase Auth captcha is project-wide, so the challenge is shown up front.
 * Turnstile tokens are single-use: call `note()` after every request that sent
 * `token`, whether it succeeded or not.
 */
export function useAuthCaptcha() {
  const { siteKey, loading: siteKeyLoading } = useTurnstileSiteKey();
  const siteKeyConfigured = Boolean(siteKey.trim());
  const [required, setRequired] = useState(true);
  const [token, setTokenState] = useState<string | undefined>();
  const [resetKey, setResetKey] = useState(0);
  const [prompted, setPrompted] = useState(false);
  const configurationBlocked = required && !siteKeyLoading && !siteKeyConfigured;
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
  const blocked = required && (siteKeyLoading || configurationBlocked || !token);
  /** True when the caller must wait for the challenge; also surfaces the hint under the widget. */
  const guard = useCallback(() => {
    if (blocked) setPrompted(true);
    return blocked;
  }, [blocked]);
  return {
    required,
    token,
    resetKey,
    setToken,
    note,
    retry,
    blocked,
    guard,
    prompted,
    configurationBlocked,
    siteKeyConfigured,
    siteKeyLoading,
  };
}

export function turnstileBaseUrl(): string {
  return TURNSTILE_WIDGET_ORIGIN;
}

export function turnstileHtml(siteKey: string): string {
  const key = JSON.stringify(siteKey);
  return `<!DOCTYPE html><html><head>
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style>html,body{margin:0;padding:0;background:transparent}body{display:flex;justify-content:center;align-items:flex-start}</style>
</head><body>
<div id="cf-turnstile"></div>
<script>
(function(){
  function post(payload){
    if(window.ReactNativeWebView){window.ReactNativeWebView.postMessage(JSON.stringify(payload));}
  }
  function reportHeight(){
    var h=Math.max(document.body.scrollHeight||0,document.documentElement.scrollHeight||0,80);
    post({type:"height",height:h});
  }
  window.onTurnstileLoad=function(){
    try{
      if(!window.turnstile){post({type:"error"});return;}
      window.turnstile.render("#cf-turnstile",{
        sitekey:${key},
        callback:function(token){post({type:"token",token:token});reportHeight();},
        "expired-callback":function(){post({type:"reset"});},
        "error-callback":function(){post({type:"error"});},
        "timeout-callback":function(){post({type:"error"});}
      });
      setTimeout(reportHeight,250);
      setTimeout(reportHeight,1000);
    }catch(e){post({type:"error"});}
  };
})();
</script>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=onTurnstileLoad" async defer></script>
</body></html>`;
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
  const { siteKey, loading: siteKeyLoading } = useTurnstileSiteKey();
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [widgetHeight, setWidgetHeight] = useState(80);
  useEffect(() => {
    if (!siteKeyLoading && !siteKey) {
      captureError(new Error("turnstile_site_key_missing"), { scope: "auth_captcha_misconfigured" });
    }
  }, [siteKey, siteKeyLoading]);
  if (siteKeyLoading) {
    return <ActivityIndicator size="small" style={{ marginVertical: 12 }} />;
  }
  if (!siteKey) {
    return (
      <Text accessibilityRole="alert" style={{ color: "#B91C1C", fontSize: 13, textAlign: "center", marginVertical: 8 }}>
        Sign-in security check is unavailable in this app version. Please update the app.
      </Text>
    );
  }
  return (
    <View collapsable={false}>
      {loading ? <ActivityIndicator size="small" style={{ marginVertical: 12 }} /> : null}
      <WebView
        key={resetKey}
        originWhitelist={TURNSTILE_ORIGIN_WHITELIST}
        source={{ html: turnstileHtml(siteKey), baseUrl: turnstileBaseUrl() }}
        onLoadEnd={() => setLoading(false)}
        javaScriptEnabled
        domStorageEnabled
        thirdPartyCookiesEnabled
        sharedCookiesEnabled
        mixedContentMode="always"
        allowsInlineMediaPlayback
        mediaPlaybackRequiresUserAction={false}
        nestedScrollEnabled
        androidLayerType="hardware"
        onMessage={(event) => {
          const raw = event.nativeEvent.data?.trim() || "";
          try {
            const parsed = JSON.parse(raw) as { type?: string; token?: string; height?: number };
            if (parsed.type === "height") {
              const next = Number(parsed.height);
              if (Number.isFinite(next)) setWidgetHeight(Math.min(Math.max(next, 80), 520));
              return;
            }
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
        style={{ height: widgetHeight, backgroundColor: "transparent" }}
        scrollEnabled={widgetHeight > 80}
        setSupportMultipleWindows={false}
        javaScriptCanOpenWindowsAutomatically={false}
      />
      {failed ? (
        <Pressable
          onPress={() => {
            setFailed(false);
            setLoading(true);
            setWidgetHeight(80);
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
