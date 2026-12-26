#!/usr/bin/env node
/**
 * Compare security advisor results to a committed baseline.
 * Usage:
 *   node tooling/audit/check-supabase-advisors.mjs --remote=REF
 *   node tooling/audit/check-supabase-advisors.mjs --remote=REF --write-baseline
 *
 * CI uses the Management API so scoped tokens (sbp_fc…) work. Local runs
 * without SUPABASE_ACCESS_TOKEN fall back to the Supabase CLI login.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const baselinePath = join(root, "tooling/audit/advisor-baseline.json");

function parseArgs() {
  const remote = process.argv.find((a) => a.startsWith("--remote="))?.split("=")[1];
  const writeBaseline = process.argv.includes("--write-baseline");
  if (!remote) {
    console.error("Missing --remote=<project_ref>");
    process.exit(2);
  }
  return { remote, writeBaseline };
}

function accessToken() {
  return (process.env.SUPABASE_ACCESS_TOKEN ?? "")
    .trim()
    .replace(/^Bearer\s+/i, "");
}

function decodeAdvisorOutput(buf) {
  const text = Buffer.isBuffer(buf)
    ? buf.includes(0)
      ? buf.toString("utf16le")
      : buf.toString("utf8")
    : String(buf ?? "");
  const i = text.indexOf("{");
  const j = text.indexOf("[");
  const start = i < 0 ? j : j < 0 ? i : Math.min(i, j);
  if (start < 0) {
    throw new Error(`Advisor output was not JSON: ${text.slice(0, 400)}`);
  }
  return JSON.parse(text.slice(start));
}

function resultsFromPayload(json) {
  if (json?._tag === "Error") {
    const message = json.error?.message ?? JSON.stringify(json.error ?? json);
    throw new Error(`Supabase advisors failed: ${message}`);
  }
  const results = json.results ?? json.lints ?? json;
  return Array.isArray(results) ? results : [];
}

function fingerprint(result) {
  const meta = result.metadata ?? {};
  const subject = meta.name ?? meta.table ?? result.detail ?? "";
  return `${result.level}:${result.name}:${subject}`;
}

async function runAdvisorsViaApi(remote, token) {
  const url = `https://api.supabase.com/v1/projects/${remote}/advisors/security`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    },
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Security advisors API ${res.status}: ${text.slice(0, 1500)}`);
  }
  return resultsFromPayload(JSON.parse(text));
}

function runAdvisorsViaCli(remote) {
  const cli = process.env.SUPABASE_CLI ?? "npx";
  const cliArgs =
    cli === "npx"
      ? [
          "--yes",
          "supabase@3.2.0",
          "db",
          "advisors",
          `--remote=${remote}`,
          "--type",
          "security",
          "--level",
          "info",
          "--output-format",
          "json",
          "--fail-on",
          "none",
        ]
      : [
          "db",
          "advisors",
          `--remote=${remote}`,
          "--type",
          "security",
          "--level",
          "info",
          "--output-format",
          "json",
          "--fail-on",
          "none",
        ];
  try {
    const out = execFileSync(cli, cliArgs, {
      cwd: root,
      maxBuffer: 20 * 1024 * 1024,
      shell: process.platform === "win32",
    });
    return resultsFromPayload(decodeAdvisorOutput(out));
  } catch (err) {
    const stdout = err.stdout ?? "";
    if (stdout) {
      try {
        return resultsFromPayload(decodeAdvisorOutput(stdout));
      } catch (parseErr) {
        if (parseErr instanceof Error && parseErr.message.startsWith("Supabase advisors failed:")) {
          throw parseErr;
        }
      }
    }
    const stderr = err.stderr ? String(err.stderr).trim() : "";
    throw new Error(
      `Supabase advisors CLI failed${stderr ? `: ${stderr.slice(-1500)}` : `: ${err.message}`}`,
    );
  }
}

async function runAdvisors(remote) {
  const token = accessToken();
  if (token) return runAdvisorsViaApi(remote, token);
  return runAdvisorsViaCli(remote);
}

const { remote, writeBaseline } = parseArgs();
const current = await runAdvisors(remote);
const keys = current.map(fingerprint).sort();

if (writeBaseline) {
  writeFileSync(
    baselinePath,
    JSON.stringify({ project_ref: remote, generated_at: new Date().toISOString(), fingerprints: keys }, null, 2),
  );
  console.log(`Wrote ${keys.length} fingerprints to advisor-baseline.json`);
  process.exit(0);
}

const baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
const baseSet = new Set(baseline.fingerprints ?? []);
const newWarnOrError = keys.filter((k) => {
  if (baseSet.has(k)) return false;
  return k.startsWith("ERROR:") || k.startsWith("WARN:");
});

if (newWarnOrError.length) {
  console.error("New security advisor WARN/ERROR findings:");
  for (const k of newWarnOrError) console.error("  +", k);
  process.exit(1);
}

console.log(`Advisor check OK (${keys.length} findings, no new WARN/ERROR vs baseline).`);
