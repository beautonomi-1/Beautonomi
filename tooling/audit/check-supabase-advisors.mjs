#!/usr/bin/env node
/**
 * Compare security advisor results to a committed baseline.
 * Usage:
 *   node tooling/audit/check-supabase-advisors.mjs --remote=REF
 *   node tooling/audit/check-supabase-advisors.mjs --remote=REF --write-baseline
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

function decodeAdvisorOutput(buf) {
  const text = buf.includes(0) ? buf.toString("utf16le") : buf.toString("utf8");
  const i = text.indexOf("{");
  return JSON.parse(text.slice(i));
}

function fingerprint(result) {
  const meta = result.metadata ?? {};
  const subject = meta.name ?? meta.table ?? result.detail ?? "";
  return `${result.level}:${result.name}:${subject}`;
}

function runAdvisors(remote) {
  const cli = process.env.SUPABASE_CLI ?? "npx";
  const cliArgs =
    cli === "npx"
      ? ["--yes", "supabase@3.2.0", "db", "advisors", `--remote=${remote}`, "--type", "security", "--level", "info", "--output-format", "json"]
      : ["db", "advisors", `--remote=${remote}`, "--type", "security", "--level", "info", "--output-format", "json"];
  const out = execFileSync(cli, cliArgs, {
    cwd: root,
    maxBuffer: 20 * 1024 * 1024,
    shell: process.platform === "win32",
  });
  const json = decodeAdvisorOutput(out);
  const results = json.results ?? json.lints ?? json;
  return Array.isArray(results) ? results : [];
}

const { remote, writeBaseline } = parseArgs();
const current = runAdvisors(remote);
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