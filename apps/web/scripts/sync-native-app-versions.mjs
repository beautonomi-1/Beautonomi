#!/usr/bin/env node
/**
 * Reads Expo `version` from apps/customer and apps/provider app.config.js
 * and writes apps/web/src/lib/store/native-app-versions.generated.json
 * for production hosts where sibling app folders are not deployed.
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const webRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const appsRoot = join(webRoot, "..");
const outPath = join(webRoot, "src", "lib", "store", "native-app-versions.generated.json");

const APP_KEYS = ["customer", "provider"];
const VERSION_PATTERN = /(?:APP_MARKETING_VERSION|version)\s*[:=]\s*["']([^"']+)["']/;

function readVersion(app) {
  const configPath = join(appsRoot, app, "app.config.js");
  if (!existsSync(configPath)) {
    console.warn(`[sync-native-app-versions] missing ${configPath}`);
    return null;
  }
  const content = readFileSync(configPath, "utf8");
  const match = content.match(VERSION_PATTERN);
  if (!match?.[1]) {
    console.warn(`[sync-native-app-versions] no version in ${configPath}`);
    return null;
  }
  return match[1];
}

/** Keep committed values when sibling native apps are absent (e.g. web-only CI hosts). */
function readExistingVersions() {
  if (!existsSync(outPath)) return { customer: null, provider: null };
  try {
    const parsed = JSON.parse(readFileSync(outPath, "utf8"));
    return {
      customer: parsed.customer ?? null,
      provider: parsed.provider ?? null,
    };
  } catch {
    return { customer: null, provider: null };
  }
}

const existing = readExistingVersions();
const payload = {
  customer: readVersion("customer") ?? existing.customer,
  provider: readVersion("provider") ?? existing.provider,
  synced_at: new Date().toISOString(),
};

function writeWithRetry(path, contents) {
  let lastError;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      writeFileSync(path, contents, "utf8");
      return;
    } catch (error) {
      lastError = error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150 * (attempt + 1));
    }
  }
  throw lastError;
}

if (existing.customer === payload.customer && existing.provider === payload.provider) {
  console.log(`[sync-native-app-versions] versions unchanged`, {
    customer: payload.customer,
    provider: payload.provider,
  });
} else {
  writeWithRetry(outPath, `${JSON.stringify(payload, null, 2)}\n`);
  console.log(`[sync-native-app-versions] wrote ${outPath}`, payload);
}
