#!/usr/bin/env node
/** Offline wave-A / fr-ar-sw fill for mobile-scope leftover keys (no network). */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  loadSaExternalMaps,
  translate as translateWaveA,
  translateBestEffort,
  stillMostlyEnglish,
} from "./_wave-a-translate.mjs";
import {
  loadExternalMaps,
  loadFrArMobileMaps,
  translate as translateFrArSw,
} from "./_wave-a-fr-ar-sw.mjs";
import { safeWriteJson } from "./_safe-write-json.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const localesDir = path.join(root, "src/locales");
loadExternalMaps(path.join(root, "_maps"), fs, path);
loadFrArMobileMaps(path.join(root, "_maps"), fs, path);
loadSaExternalMaps(path.join(root, "_maps"), fs, path);

const TARGET = ["af", "zu", "xh", "st", "nso", "tn", "ts", "ve", "ss", "fr", "ar"];
const SA = new Set(["af", "zu", "xh", "st", "nso", "tn", "ts", "ve", "ss"]);

function flatten(obj, prefix = "", out = new Map()) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return out;
  for (const [k, v] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) flatten(v, full, out);
    else if (typeof v === "string") out.set(full, v);
  }
  return out;
}

function deepSet(obj, dotted, value) {
  const parts = dotted.split(".");
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    if (!cur[p] || typeof cur[p] !== "object" || Array.isArray(cur[p])) cur[p] = {};
    cur = cur[p];
  }
  cur[parts[parts.length - 1]] = value;
}

function isLeftover(en, loc) {
  if (loc == null || loc === "") return true;
  return en.trim() === loc.trim() || stillMostlyEnglish(en, loc);
}

function propose(en, locale) {
  if (["fr", "ar", "sw"].includes(locale)) {
    return translateFrArSw(en, locale);
  }
  if (SA.has(locale)) {
    return translateWaveA(en, locale) ?? translateBestEffort(en, locale);
  }
  return null;
}

function keysForLocale(locale) {
  const r = spawnSync(process.execPath, ["scripts/leftover-tr-mobile-apps.mjs", `--list=${locale}`], {
    cwd: root,
    encoding: "utf8",
  });
  const keys = [];
  for (const line of (r.stdout || "").split("\n")) {
    const t = line.trim();
    if (/^(provider|customer)\./.test(t)) keys.push(t);
  }
  return keys;
}

const enFlat = flatten(JSON.parse(fs.readFileSync(path.join(localesDir, "en.json"), "utf8")));

for (const locale of TARGET) {
  const keys = keysForLocale(locale);
  const localePath = path.join(localesDir, `${locale}.json`);
  const data = JSON.parse(fs.readFileSync(localePath, "utf8"));
  const locFlat = flatten(data);
  let updated = 0;
  for (const key of keys) {
    const enVal = enFlat.get(key);
    const locVal = locFlat.get(key);
    if (!enVal || typeof locVal !== "string" || !isLeftover(enVal, locVal)) continue;
    const tr = propose(enVal, locale);
    if (!tr || tr === enVal || isLeftover(enVal, tr)) continue;
    deepSet(data, key, tr);
    locFlat.set(key, tr);
    updated += 1;
  }
  if (updated) safeWriteJson(localePath, data);
  console.log(`${locale}: wave-local updated=${updated} (pool=${keys.length})`);
}

const rep = spawnSync(process.execPath, ["scripts/leftover-tr-mobile-apps.mjs", "--report"], {
  cwd: root,
  encoding: "utf8",
});
process.stdout.write(rep.stdout || "");