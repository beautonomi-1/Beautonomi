#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const localesDir = path.join(pkgRoot, "src/locales");
const key = "provider.mobile.screens.security.twoStepOff";
const enPhrase =
  "Add a code from an authenticator app (Google Authenticator, 1Password, Authy) when you sign in.";

const TR = {
  af: "Voeg 'n kode van 'n staaf-app (Google Authenticator, 1Password, Authy) by wanneer jy aanmeld.",
  zu: "Engeza ikhodi kusuka ku-app yokuqinisekisa (Google Authenticator, 1Password, Authy) uma ungena.",
  xh: "Yongeza ikhowudi evela ku-app yokuqinisekisa (Google Authenticator, 1Password, Authy) xa ungena.",
  st: "Kenya khoutu ho tsoa app ea netefatso (Google Authenticator, 1Password, Authy) ha u kena.",
  nso: "Tsenya khoutu go tswa go app ya netefatšo (Google Authenticator, 1Password, Authy) ge o tsena.",
  tn: "Tsenya khoutu go tswa mo app ya netefatso (Google Authenticator, 1Password, Authy) fa o tsena.",
  ts: "Engetela khodi ku suka eka app ya ku tiyisisa (Google Authenticator, 1Password, Authy) loko u nghena.",
  ve: "Dzhenisani khoutu u bva kha app ya u netefatsha (Google Authenticator, 1Password, Authy) musi ni tshi dzhena.",
  ss: "Faka ikhodi ivela ku-app yesitifikimende (Google Authenticator, 1Password, Authy) uma ungena.",
  fr: "Ajoutez un code d'une application d'authentification (Google Authenticator, 1Password, Authy) à la connexion.",
  ar: "أضِف رمزًا من تطبيق مصادقة (Google Authenticator أو 1Password أو Authy) عند تسجيل الدخول.",
};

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

for (const [locale, val] of Object.entries(TR)) {
  const fp = path.join(localesDir, `${locale}.json`);
  const data = JSON.parse(fs.readFileSync(fp, "utf8"));
  deepSet(data, key, val);
  fs.writeFileSync(fp, `${JSON.stringify(data, null, 2)}\n`);
  console.log(locale, "ok");
}

const ciMapPath = path.join(pkgRoot, "_maps/t-sa-mobile-ci-leftover.json");
const ciMap = JSON.parse(fs.readFileSync(ciMapPath, "utf8"));
ciMap[enPhrase] = { ...TR };
fs.writeFileSync(ciMapPath, `${JSON.stringify(ciMap, null, 2)}\n`);
console.log("ci-map updated");