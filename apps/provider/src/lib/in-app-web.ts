import type { Href } from "expo-router";
import type { ExpoRouter } from "@/types/expo-router";
import { isAllowedInAppWebViewUrl } from "@/lib/webview-allowlist";
import { navigateAfterSheetHidden, openUrlAfterSheetsHidden } from "@/lib/after-modal-settled";

/** Route registered in `app/(app)/(tabs)/more/in-app-browser.tsx`. */
export const IN_APP_BROWSER_PATH = "/(app)/(tabs)/more/in-app-browser" as const;

/**
 * Navigate to the in-app WebView screen (http/https). Prefer this over
 * `Linking.openURL` / `WebBrowser.openBrowserAsync` so users stay inside the app.
 * Non-allowlisted URLs should be opened with Linking instead.
 */
export function hrefInAppBrowser(url: string, title: string): Href {
  return {
    pathname: IN_APP_BROWSER_PATH,
    params: {
      url: encodeURIComponent(url),
      title: encodeURIComponent(title),
    },
  } as Href;
}

export function pushInAppBrowser(router: ExpoRouter, url: string, title: string): void {
  if (!isAllowedInAppWebViewUrl(url)) {
    openUrlAfterSheetsHidden(url).catch(() => {});
    return;
  }
  navigateAfterSheetHidden(() => {
    router.push(hrefInAppBrowser(url, title) as never);
  });
}

export function replaceInAppBrowser(router: ExpoRouter, url: string, title: string): void {
  if (!isAllowedInAppWebViewUrl(url)) {
    openUrlAfterSheetsHidden(url).catch(() => {});
    return;
  }
  navigateAfterSheetHidden(() => {
    router.replace(hrefInAppBrowser(url, title) as never);
  });
}
