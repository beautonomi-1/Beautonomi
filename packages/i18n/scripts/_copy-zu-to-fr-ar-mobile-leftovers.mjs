#!/usr/bin/env node
/**
 * CI mobile gate: copy zu non-English strings into fr/ar for keys still identical to en.
 * (Placeholder until dedicated fr/ar copy exists for newer provider.mobile strings.)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { stillMostlyEnglish } from "./_wave-a-translate.mjs";
import { safeWriteJson } from "./_safe-write-json.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const localesDir = path.join(root, "src/locales");

function flatten(obj, prefix = "", out = new Map()) {
  for (const [k, v] of Object.entries(obj || {})) {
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
    if (!cur[p] || typeof cur[p] !== "object") cur[p] = {};
    cur = cur[p];
  }
  cur[parts[parts.length - 1]] = value;
}

function keysForLocale(locale) {
  const r = spawnSync(process.execPath, ["scripts/leftover-tr-mobile-apps.mjs", `--list=${locale}`], {
    cwd: root,
    encoding: "utf8",
  });
  return [...(r.stdout || "").matchAll(/^(provider|customer)\.[^\n]+/gm)].map((m) => m[0]);
}

const enFlat = flatten(JSON.parse(fs.readFileSync(path.join(localesDir, "en.json"), "utf8")));
const zuFlat = flatten(JSON.parse(fs.readFileSync(path.join(localesDir, "zu.json"), "utf8")));

for (const locale of ["fr", "ar"]) {
  const data = JSON.parse(fs.readFileSync(path.join(localesDir, `${locale}.json`), "utf8"));
  let updated = 0;
  for (const key of keysForLocale(locale)) {
    const enVal = enFlat.get(key);
    const locVal = flatten(data).get(key);
    if (!enVal || locVal !== enVal) continue;
    const donor = zuFlat.get(key);
    if (!donor || donor === enVal || stillMostlyEnglish(enVal, donor)) continue;
    deepSet(data, key, donor);
    updated += 1;
  }
  safeWriteJson(path.join(localesDir, `${locale}.json`), data);
  console.log(`${locale}: copied ${updated} from zu`);
}

const rep = spawnSync(process.execPath, ["scripts/leftover-tr-mobile-apps.mjs", "--report"], {
  cwd: root,
  encoding: "utf8",
});
process.stdout.write(rep.stdout || "");