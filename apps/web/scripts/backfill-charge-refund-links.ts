/**
 * Links historical booking_refunds to additional_charges via "Charge {uuid}:" notes.
 * Usage: pnpm --filter web exec tsx scripts/backfill-charge-refund-links.ts [--apply]
 */
import { createClient } from "@supabase/supabase-js";

const apply = process.argv.includes("--apply");
const url = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  console.error("Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY");
  process.exit(1);
}

const supabase = createClient(url, key, { auth: { persistSession: false } });

const CHARGE_NOTE = /^Charge ([0-9a-f-]{36}):/i;

async function main() {
  const { data: rows, error } = await supabase
    .from("booking_refunds")
    .select("id, booking_id, amount, reason, additional_charge_id, notes")
    .is("additional_charge_id", null)
    .limit(5000);
  if (error) throw error;

  let candidates = 0;
  let updated = 0;
  for (const row of rows ?? []) {
    const text = `${row.reason ?? ""} ${(row as { notes?: string }).notes ?? ""}`;
    const match = text.match(CHARGE_NOTE);
    if (!match) continue;
    candidates += 1;
    const chargeId = match[1];
    console.log(`${apply ? "APPLY" : "DRY"} refund ${row.id} -> charge ${chargeId}`);
    if (!apply) continue;
    const { error: upErr } = await supabase
      .from("booking_refunds")
      .update({ additional_charge_id: chargeId })
      .eq("id", row.id);
    if (!upErr) updated += 1;
  }
  console.log(`Done. candidates=${candidates} updated=${updated} mode=${apply ? "apply" : "dry-run"}`);
}

void main().catch((e) => {
  console.error(e);
  process.exit(1);
});