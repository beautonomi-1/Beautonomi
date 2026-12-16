import type { ExpoRouter } from "@/types/expo-router";
import { APP_URL } from "@/config/public-env";
import { pushInAppBrowser } from "@/lib/in-app-web";

function portalOrigin(): string {
  return APP_URL.replace(/\/$/, "");
}

export function webProviderFrontDeskUrl(): string {
  return `${portalOrigin()}/provider/front-desk`;
}

export function webProviderFinanceExportUrl(): string {
  return `${portalOrigin()}/provider/finance`;
}

export function webProviderAdvancedReportsUrl(): string {
  return `${portalOrigin()}/provider/reports`;
}

export function pushWebProviderFrontDesk(router: ExpoRouter): void {
  pushInAppBrowser(router, webProviderFrontDeskUrl(), "Front desk");
}

export function pushWebProviderFinanceExport(router: ExpoRouter): void {
  pushInAppBrowser(router, webProviderFinanceExportUrl(), "Finance export");
}

export function pushWebProviderAdvancedReports(router: ExpoRouter): void {
  pushInAppBrowser(router, webProviderAdvancedReportsUrl(), "Reports");
}