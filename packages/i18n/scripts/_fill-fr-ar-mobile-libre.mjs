#!/usr/bin/env node
/**
 * Fill fr/ar mobile leftovers via LibreTranslate (public instance).
 * One-off CI helper when MyMemory is unavailable.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { stillMostlyEnglish } from "./_wave-a-translate.mjs";
import { safeWriteJson } from "./_safe-write-json.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const localesDir = path.join(root, "src/locales");
const ENDPOINT = "https://libretranslate.com/translate";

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

function extractVars(str) {
  const vars = new Set();
  for (const m of String(str).matchAll(/\{\{(\w+)\}\}/g)) vars.add(m[1]);
  return vars;
}

function varsOk(en, out) {
  for (const v of extractVars(en)) if (!extractVars(out).has(v)) return false;
  return true;
}

const cache = new Map();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function libreTranslate(text, target) {
  const ck = `${target}\0${text}`;
  if (cache.has(ck)) return cache.get(ck);
  const body = new URLSearchParams({ q: text, source: "en", target, format: "text" });
  const res = await fetch(ENDPOINT, { method: "POST", body, headers: { "Content-Type": "application/x-www-form-urlencoded" } });
  if (!res.ok) {
    cache.set(ck, null);
    return null;
  }
  const json = await res.json();
  const tr = json?.translatedText ?? null;
  cache.set(ck, tr);
  await sleep(350);
  return tr;
}

const enFlat = flatten(JSON.parse(fs.readFileSync(path.join(localesDir, "en.json"), "utf8")));

for (const locale of ["fr", "ar"]) {
  const keys = keysForLocale(locale);
  const unique = [...new Set(keys.map((k) => enFlat.get(k)).filter((s) => typeof s === "string" && s.length > 2))];
  console.log(`${locale}: translating ${unique.length} phrases…`);
  for (let i = 0; i < unique.length; i++) {
    if (i % 5 === 0) process.stdout.write(`${locale} ${i}/${unique.length}\n`);
    await libreTranslate(unique[i], locale);
  }

  const data = JSON.parse(fs.readFileSync(path.join(localesDir, `${locale}.json`), "utf8"));
  let updated = 0;
  for (const key of keys) {
    const enVal = enFlat.get(key);
    if (!enVal) continue;
    const tr = cache.get(`${locale}\0${enVal}`);
    if (!tr || tr === enVal || !varsOk(enVal, tr)) continue;
    if (locale === "ar" && !/[\u0600-\u06FF]/.test(tr)) continue;
    if (locale === "fr" && !/[àâäéèêëïîôùûüç]|(\b(la|le|les|des|une|votre|pour)\b)/i.test(tr)) continue;
    deepSet(data, key, tr);
    updated += 1;
  }
  safeWriteJson(path.join(localesDir, `${locale}.json`), data);
  console.log(`${locale}: updated ${updated}`);
}

const rep = spawnSync(process.execPath, ["scripts/leftover-tr-mobile-apps.mjs", "--report"], {
  cwd: root,
  encoding: "utf8",
});
process.stdout.write(rep.stdout || "");