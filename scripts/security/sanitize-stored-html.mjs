#!/usr/bin/env node
/**
 * One-off sanitizer for stored HTML in learning_articles (html format) and about_us_content.
 *
 * Default: --dry-run (no writes). Pass --apply to persist changes.
 *
 * Before --apply, originals for changed rows are written to:
 *   scripts/security/sanitize-stored-html_<ISO>_html_backup.json
 *
 * Run from repo root (Node 22+):
 *   node --experimental-strip-types scripts/security/sanitize-stored-html.mjs
 *   node --experimental-strip-types scripts/security/sanitize-stored-html.mjs --apply
 */
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const requireFromWeb = createRequire(join(dirname(fileURLToPath(import.meta.url)), "../../apps/web/package.json"));
const { createClient } = requireFromWeb("@supabase/supabase-js");

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const { sanitizeLearnArticleHtml } = await import(
  new URL("../../apps/web/src/lib/html/learn-article-html.ts", import.meta.url).href
);
const { sanitizeRichPageHtml } = await import(
  new URL("../../apps/web/src/lib/html/rich-page-html.ts", import.meta.url).href
);

const args = process.argv.slice(2);
const dryRun = !args.includes("--apply");

const url =
  process.env.SUPABASE_SERVICE_URL?.trim() ||
  process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() ||
  "";
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() || "";

if (!url || !serviceKey) {
  console.error("[sanitize-stored-html] Set NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY");
  process.exit(1);
}

const admin = createClient(url, serviceKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});

/**
 * @typedef {{ table: string; id: string; field: string; before: string; after: string }} PendingChange
 */

/** @param {PendingChange[]} pending */
async function writeBackup(pending) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = join(root, "scripts/security", `sanitize-stored-html_${stamp}_html_backup.json`);
  await mkdir(dirname(backupPath), { recursive: true });
  await writeFile(
    backupPath,
    JSON.stringify(
      {
        created_at: new Date().toISOString(),
        rows: pending.map(({ table, id, field, before }) => ({ table, id, field, before })),
      },
      null,
      2,
    ),
    "utf8",
  );
  console.log(`[sanitize-stored-html] backup written: ${backupPath} (${pending.length} rows)`);
  return backupPath;
}

async function collectLearningChanges() {
  const { data: rows, error } = await admin
    .from("learning_articles")
    .select("id, body, content_format")
    .eq("content_format", "html");
  if (error) throw error;

  /** @type {PendingChange[]} */
  const pending = [];
  for (const row of rows ?? []) {
    const before = typeof row.body === "string" ? row.body : "";
    const after = sanitizeLearnArticleHtml(before);
    if (after !== before) {
      pending.push({ table: "learning_articles", id: row.id, field: "body", before, after });
    }
  }
  console.log(`[learning_articles] html rows scanned=${rows?.length ?? 0} would_change=${pending.length}`);
  return pending;
}

async function collectAboutUsChanges() {
  const { data: rows, error } = await admin.from("about_us_content").select("id, content");
  if (error) throw error;

  /** @type {PendingChange[]} */
  const pending = [];
  for (const row of rows ?? []) {
    const before = typeof row.content === "string" ? row.content : "";
    const after = sanitizeRichPageHtml(before);
    if (after !== before) {
      pending.push({ table: "about_us_content", id: row.id, field: "content", before, after });
    }
  }
  console.log(`[about_us_content] rows scanned=${rows?.length ?? 0} would_change=${pending.length}`);
  return pending;
}

async function applyChanges(pending) {
  for (const change of pending) {
    const payload = change.field === "body" ? { body: change.after } : { content: change.after };
    const { error: upErr } = await admin.from(change.table).update(payload).eq("id", change.id);
    if (upErr) throw upErr;
  }
}

async function main() {
  console.log(`[sanitize-stored-html] mode=${dryRun ? "dry-run" : "apply"}`);
  const pending = [...(await collectLearningChanges()), ...(await collectAboutUsChanges())];

  if (pending.length === 0) {
    console.log("[sanitize-stored-html] no changes needed");
    return;
  }

  if (!dryRun) {
    await writeBackup(pending);
    await applyChanges(pending);
    console.log(`[sanitize-stored-html] applied ${pending.length} updates`);
  } else {
    console.log("[sanitize-stored-html] Re-run with --apply to persist after reviewing counts.");
  }
}

main().catch((err) => {
  console.error("[sanitize-stored-html] failed", err);
  process.exit(1);
});