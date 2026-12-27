import { useCallback, useEffect, useMemo, useState } from "react";
import { useSuperadminPage } from "@/hooks/useSuperadminPage";
import { adminApi } from "@/lib/adminClient";
import { AdminPageHeader } from "@/components/ui/AdminPageHeader";
import { AdminPanel } from "@/components/ui/AdminPanel";
import { CpBack, CpField } from "./cpShared";

/**
 * Tenant "clean slate" — wipes a tenant's transactional data (bookings, payments, ledger, orders,
 * reviews, conversations, notifications, …) while preserving the structural spine (users,
 * providers, services, products, catalog, platform settings, tenant config).
 *
 * For full user erasure, use the sibling Compliance Purge page.
 */

const CONFIRMATION_PHRASE = "RESET TENANT TRANSACTIONS" as const;

type TenantSummary = {
  id: string;
  slug: string | null;
  name?: string | null;
  lifecycle?: string | null;
  region_code?: string | null;
};

type CountEntry = { rows?: number; rows_kept?: number; via?: string; skipped?: string };

const KEPT_NOTICES: Record<string, string> = {
  _platform_period_locks:
    "platform-wide period lock(s) exist. If one covers this tenant's money rows, the live reset will stop and roll back.",
  _unresolved_refunds:
    "unresolved refund(s) kept, including any with no tenant. These may still be owed to customers.",
  _active_payout_holds: "active payout hold(s) kept. Release them in the fraud tools if they no longer apply.",
  _unlinked_payment_transactions:
    "payment transaction(s) with no booking could not be linked to this tenant and are kept.",
  _unlinked_journal_entries: "journal entry(ies) with no tenant could not be linked to this tenant and are kept.",
};

type ResetResponse = {
  tenant_id: string;
  tenant_slug: string;
  dry_run: boolean;
  compliance_audit_id: string | null;
  compliance_audit_write_error: string | null;
  /** True when the audit row was written but without purge_after_at (schema drift). Apply migration 723 to resolve. */
  compliance_audit_degraded: boolean | null;
  storage_purge_error?: string | null;
  reporting_views_refresh_error?: string | null;
  counts: Record<string, CountEntry>;
  totals: { tables: number; rows: number };
  report?: unknown;
};

export function TenantResetPage() {
  const { allowed, denied } = useSuperadminPage(
    "Tenant transactional reset is superadmin-only and maps to POST /api/admin/compliance/reset-tenant."
  );

  const [tenants, setTenants] = useState<TenantSummary[]>([]);
  const [tenantsLoading, setTenantsLoading] = useState(true);
  const [tenantsError, setTenantsError] = useState<string | null>(null);

  const [tenantId, setTenantId] = useState("");
  const [slugConfirmation, setSlugConfirmation] = useState("");
  const [reason, setReason] = useState("");
  const [phrase, setPhrase] = useState("");
  const [ack, setAck] = useState(false);
  const [allowDefaultTenant, setAllowDefaultTenant] = useState(false);

  const [previewBusy, setPreviewBusy] = useState(false);
  const [executeBusy, setExecuteBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [msgTone, setMsgTone] = useState<"info" | "error" | "success">("info");
  const [preview, setPreview] = useState<ResetResponse | null>(null);
  const [liveReport, setLiveReport] = useState<ResetResponse | null>(null);

  const selectedTenant = useMemo(
    () => tenants.find((t) => t.id === tenantId.trim()) ?? null,
    [tenants, tenantId]
  );

  const loadTenants = useCallback(async () => {
    if (!allowed) return;
    setTenantsLoading(true);
    setTenantsError(null);
    try {
      // `successResponse(data ?? [])` on the server → getJson unwraps to TenantSummary[].
      const list = await adminApi.getJson<TenantSummary[]>("/api/admin/tenants?include_inactive=true");
      setTenants(Array.isArray(list) ? list : []);
    } catch (e) {
      setTenantsError(e instanceof Error ? e.message : "Failed to load tenants");
      setTenants([]);
    } finally {
      setTenantsLoading(false);
    }
  }, [allowed]);

  useEffect(() => {
    void loadTenants();
  }, [loadTenants]);

  const resetFlow = () => {
    setPreview(null);
    setLiveReport(null);
    setMsg(null);
  };

  const validateShared = (): string | null => {
    if (!tenantId.trim()) return "Tenant is required.";
    if (reason.trim().length < 20) return "Reason must be at least 20 characters (audit requirement).";
    if (!ack) return "Confirm that you understand this is irreversible.";
    if (phrase.trim() !== CONFIRMATION_PHRASE) return `Type exactly: ${CONFIRMATION_PHRASE}`;
    if (!selectedTenant) return "Select a tenant from the list (unknown tenant id).";
    if ((selectedTenant.slug ?? "").toLowerCase() !== slugConfirmation.trim().toLowerCase()) {
      return "Tenant slug confirmation must match the selected tenant's slug.";
    }
    return null;
  };

  const runReset = async (dryRun: boolean) => {
    setMsg(null);
    setLiveReport(null);
    if (dryRun) setPreview(null);

    const err = validateShared();
    if (err) {
      setMsgTone("error");
      setMsg(err);
      return;
    }

    (dryRun ? setPreviewBusy : setExecuteBusy)(true);
    try {
      const body = {
        tenant_id: tenantId.trim(),
        tenant_slug_confirmation: slugConfirmation.trim(),
        reason: reason.trim(),
        confirmation_phrase: CONFIRMATION_PHRASE,
        acknowledge_irreversible: true,
        dry_run: dryRun,
        allow_default_tenant: allowDefaultTenant,
      };
      const resp = await adminApi.postJson<ResetResponse>(
        "/api/admin/compliance/reset-tenant",
        body
      );
      if (dryRun) {
        setPreview(resp);
        setMsg(
          `Dry run complete — ${resp.totals.rows.toLocaleString()} row${
            resp.totals.rows === 1 ? "" : "s"
          } across ${resp.totals.tables} table${resp.totals.tables === 1 ? "" : "s"} would be deleted. No data changed.`
        );
        setMsgTone("info");
      } else {
        setLiveReport(resp);
        setMsg(
          `Reset complete — ${resp.totals.rows.toLocaleString()} row${
            resp.totals.rows === 1 ? "" : "s"
          } deleted. Compliance audit id: ${resp.compliance_audit_id ?? "(not written)"}.`
        );
        setMsgTone("success");
      }
    } catch (e) {
      setMsgTone("error");
      setMsg(e instanceof Error ? e.message : "Tenant reset failed");
    } finally {
      (dryRun ? setPreviewBusy : setExecuteBusy)(false);
    }
  };

  if (denied) return denied;

  const slugMismatch =
    !!selectedTenant &&
    slugConfirmation.trim().length > 0 &&
    (selectedTenant.slug ?? "").toLowerCase() !== slugConfirmation.trim().toLowerCase();

  return (
    <div className="space-y-8">
      <CpBack />
      <AdminPageHeader
        title="Tenant transactional reset"
        description={
          <>
            <strong>Clean slate for a tenant.</strong> Atomically wipes bookings and children, checkout payments,
            payment transactions, disputes, wallet bank-refund requests, payroll, ad budget/events, product reviews,
            carts, travel routes, location events, content reports, WhatsApp booking messages, delivery-queue rows,
            transactional stock movements (with quantity reversal), brand desk transactional rows, and the existing
            terminal/PayCloud/Yoco/membership/explore/support/ledger scope — then recomputes provider, client,
            ops-case, wallet, and PayCloud counters. Files are purged only after the database commit. Preserves
            mailboxes, bank accounts, brand settings/strategy/plans, manual stock, platform Explore sounds, user
            blocks, Apple settlements, retention ops cases, referral rows, catalog/spine, and platform memberships
            with null <code>provider_id</code>.
          </>
        }
      />

      <AdminPanel className="space-y-2 border-amber-200 bg-amber-50/50">
        <p className="text-sm font-medium text-amber-900">Before you run this:</p>
        <ul className="list-disc space-y-1 pl-5 text-sm text-amber-900/90">
          <li>
            Terminal commerce (764/765):{" "}
            <code className="rounded bg-amber-100/80 px-1 text-xs">terminal_campaigns</code> (+ recipients),{" "}
            <code className="rounded bg-amber-100/80 px-1 text-xs">terminal_admin_notes</code>,{" "}
            <code className="rounded bg-amber-100/80 px-1 text-xs">terminal_orders</code>,{" "}
            <code className="rounded bg-amber-100/80 px-1 text-xs">terminal_assets</code>,{" "}
            <code className="rounded bg-amber-100/80 px-1 text-xs">provider_paystack_terminal_payments</code> (+ allocations / VT setup),{" "}
            <code className="rounded bg-amber-100/80 px-1 text-xs">fee_reconciliations</code>.
          </li>
          <li>
            Added in migration 815:{" "}
            <code className="rounded bg-amber-100/80 px-1 text-xs">provider_paycloud_payments</code>,{" "}
            <code className="rounded bg-amber-100/80 px-1 text-xs">paycloud_webhook_events</code>,{" "}
            <code className="rounded bg-amber-100/80 px-1 text-xs">provider_yoco_payments</code>,{" "}
            <code className="rounded bg-amber-100/80 px-1 text-xs">provider_yoco_refunds</code>,{" "}
            <code className="rounded bg-amber-100/80 px-1 text-xs">provider_yoco_webhook_events</code>,{" "}
            <code className="rounded bg-amber-100/80 px-1 text-xs">terminal_merchant_applications</code> (+ documents/events),{" "}
            <code className="rounded bg-amber-100/80 px-1 text-xs">user_memberships</code>,{" "}
            provider-linked <code className="rounded bg-amber-100/80 px-1 text-xs">customer_memberships</code>.
            Catalog/config preserved: <code className="rounded bg-amber-100/80 px-1 text-xs">terminal_products</code>, PayCloud merchants/terminals/settings, Yoco devices/integrations/webhook config, membership plans.
            Platform memberships (<code className="rounded bg-amber-100/80 px-1 text-xs">customer_memberships.provider_id IS NULL</code>) stay. Live runs purge transactional storage (explore media, message attachments, brand assets, merchant onboarding docs, consent PDFs, custom-request files, review images) after the database commit.
          </li>
          <li>
            Also clears scoped notifications (payload keys only), unlinks <code>user_referrals.booking_id</code>{" "}
            (row kept), and zeros support mailbox import counters without deleting mailboxes.
          </li>
          <li>
            Also deletes tenant period locks, reconciliation exceptions, ledger repair records, settled or expired
            checkouts, subscription orders, prepaid package sessions, marketing campaigns, search and analytics
            history, staff time cards, and terminal upsell leads.
          </li>
          <li>
            <strong>Providers lose marketing credit, including credit they paid for.</strong>
          </li>
          <li>
            Kept: unresolved refunds, active payout holds, open fraud cases, identity checks, Apple purchase records,
            AI usage, and invoice numbering. Paystack and bank balances are never changed.
          </li>
          <li>
            Pause checkouts for this tenant first. A payment that completes after the reset has no booking or order to
            attach to.
          </li>
          <li>
            Removing accounts too? Run this reset <strong>first</strong>, then use Compliance Purge.
          </li>
          <li>Use the <em>Preview (dry run)</em> button first — it returns per-table counts without deleting anything.</li>
          <li>The default ZA tenant is blocked unless you explicitly tick <em>Allow default tenant</em>. Do not tick it unless you are truly wiping production.</li>
          <li>Every live run writes an immutable row to <code>compliance_purge_audit_log</code> with your user id, reason, and the per-table report.</li>
          <li>For <strong>full user erasure</strong> (DSAR / legal right-to-be-forgotten), use the Compliance Purge page instead.</li>
        </ul>
      </AdminPanel>

      <AdminPanel className="space-y-4 border-red-100 bg-red-50/30">
        <h2 className="text-lg font-semibold text-red-900">Target tenant</h2>

        <CpField label="Tenant">
          {tenantsLoading ? (
            <p className="text-sm text-gray-600">Loading tenants…</p>
          ) : tenantsError ? (
            <div className="flex flex-wrap items-center gap-2 text-sm text-red-700">
              <span>{tenantsError}</span>
              <button
                type="button"
                className="rounded border border-red-300 bg-white px-2 py-1 text-xs"
                onClick={() => void loadTenants()}
              >
                Retry
              </button>
            </div>
          ) : (
            <select
              className="w-full max-w-xl rounded-lg border border-gray-200 px-2 py-1.5 font-mono text-sm"
              value={tenantId}
              onChange={(e) => {
                setTenantId(e.target.value);
                resetFlow();
              }}
            >
              <option value="">— Select tenant —</option>
              {tenants.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name ? `${t.name} · ` : ""}
                  {t.slug ?? "(no slug)"} · {t.id}
                </option>
              ))}
            </select>
          )}
        </CpField>

        {selectedTenant ? (
          <p className="text-sm text-gray-700">
            Selected: <span className="font-medium">{selectedTenant.name ?? selectedTenant.slug ?? "(unnamed)"}</span>
            <span className="ml-2 rounded bg-gray-100 px-2 py-0.5 font-mono text-xs text-gray-700">
              slug: {selectedTenant.slug ?? "—"}
            </span>
          </p>
        ) : null}

        <CpField label={`Type the tenant slug to confirm${selectedTenant ? ` (expected: ${selectedTenant.slug ?? ""})` : ""}`}>
          <input
            className="w-full max-w-md rounded-lg border border-gray-200 px-2 py-1.5 font-mono text-sm"
            value={slugConfirmation}
            onChange={(e) => setSlugConfirmation(e.target.value)}
            autoComplete="off"
          />
          {slugMismatch ? (
            <p className="mt-1 text-xs text-red-700">Does not match the selected tenant's slug.</p>
          ) : null}
        </CpField>

        <CpField label="Reason (min. 20 characters)">
          <textarea
            className="mt-1 w-full max-w-xl rounded-lg border border-gray-200 px-2 py-1.5 text-sm"
            rows={4}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Ticket ID, reset approval, or test-environment preparation context…"
          />
        </CpField>

        <CpField label={`Confirmation phrase (exactly: ${CONFIRMATION_PHRASE})`}>
          <input
            className="w-full max-w-md rounded-lg border border-gray-200 px-2 py-1.5 font-mono text-sm"
            value={phrase}
            onChange={(e) => setPhrase(e.target.value)}
            autoComplete="off"
          />
        </CpField>

        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
          <span>I understand this is irreversible and authorized under our reset process.</span>
        </label>

        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            checked={allowDefaultTenant}
            onChange={(e) => setAllowDefaultTenant(e.target.checked)}
          />
          <span>
            Allow default tenant (only tick if you are intentionally wiping the production ZA tenant).
          </span>
        </label>

        {msg ? (
          <p
            className={
              msgTone === "error"
                ? "text-sm text-red-800"
                : msgTone === "success"
                  ? "text-sm text-emerald-800"
                  : "text-sm text-gray-800"
            }
          >
            {msg}
          </p>
        ) : null}

        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={previewBusy || executeBusy}
            className="rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-900 disabled:opacity-50"
            onClick={() => void runReset(true)}
          >
            {previewBusy ? "Previewing…" : "Preview (dry run)"}
          </button>
          <button
            type="button"
            disabled={previewBusy || executeBusy || !preview || preview.tenant_id !== tenantId.trim()}
            className="rounded-lg bg-red-700 px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
            onClick={() => void runReset(false)}
            title={
              !preview
                ? "Run a preview first"
                : preview.tenant_id !== tenantId.trim()
                  ? "Preview is for a different tenant — re-preview before executing"
                  : undefined
            }
          >
            {executeBusy ? "Resetting…" : "Execute reset"}
          </button>
        </div>
      </AdminPanel>

      {(preview || liveReport) && (
        <AdminPanel className="space-y-3">
          <h2 className="text-lg font-semibold text-gray-900">
            {liveReport ? "Reset result" : "Dry-run preview"}
          </h2>
          <p className="text-sm text-gray-600">
            Tenant <code className="rounded bg-gray-100 px-1">{(liveReport ?? preview)?.tenant_slug}</code>
            {" · "}
            <span className="font-medium">
              {(liveReport ?? preview)?.totals.rows.toLocaleString()} rows
            </span>
            {" across "}
            {(liveReport ?? preview)?.totals.tables} tables
            {liveReport?.compliance_audit_id ? (
              <>
                {" · audit "}
                <code className="rounded bg-gray-100 px-1 font-mono">{liveReport.compliance_audit_id}</code>
              </>
            ) : null}
          </p>
          {Object.entries(KEPT_NOTICES).some(
            ([key]) => ((liveReport ?? preview)!.counts[key]?.rows_kept ?? 0) > 0
          ) ? (
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
              <p className="font-medium">Check before you continue</p>
              <ul className="mt-1 list-disc space-y-1 pl-5">
                {Object.entries(KEPT_NOTICES).map(([key, text]) => {
                  const kept = (liveReport ?? preview)!.counts[key]?.rows_kept ?? 0;
                  return kept > 0 ? (
                    <li key={key}>
                      {kept.toLocaleString()} {text}
                    </li>
                  ) : null;
                })}
              </ul>
            </div>
          ) : null}
          <div className="overflow-x-auto">
            <table className="w-full min-w-[480px] border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-gray-200 text-xs uppercase text-gray-500">
                  <th className="py-2 pr-2 font-medium">Table</th>
                  <th className="py-2 pr-2 font-medium">Rows</th>
                  <th className="py-2 font-medium">Via</th>
                </tr>
              </thead>
              <tbody>
                {Object.entries((liveReport ?? preview)!.counts)
                  .sort((a, b) => (b[1].rows ?? 0) - (a[1].rows ?? 0))
                  .map(([table, entry]) => (
                    <tr key={table} className="border-b border-gray-100">
                      <td className="py-1.5 pr-2 font-mono text-xs text-gray-800">{table}</td>
                      <td className="py-1.5 pr-2 text-gray-800">
                        {entry.skipped ? (
                          <em className="text-gray-400">{entry.skipped}</em>
                        ) : entry.rows_kept != null ? (
                          `${entry.rows_kept} kept`
                        ) : (
                          entry.rows ?? 0
                        )}
                      </td>
                      <td className="py-1.5 text-xs text-gray-500">{entry.via ?? "—"}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
          {liveReport?.compliance_audit_write_error ? (
            <p className="text-xs text-red-700">
              Audit row write failed: {liveReport.compliance_audit_write_error}
            </p>
          ) : null}
          {liveReport?.compliance_audit_degraded ? (
            <p className="text-xs text-amber-700">
              Audit row written without retention date (schema drift — apply migration 723 to resolve).
            </p>
          ) : null}
          {liveReport?.storage_purge_error ? (
            <p className="text-xs text-amber-800">
              Storage purge reported an error (database reset already committed): {liveReport.storage_purge_error}
            </p>
          ) : null}
          {liveReport?.reporting_views_refresh_error ? (
            <p className="text-xs text-amber-800">
              Reporting materialized views could not be refreshed: {liveReport.reporting_views_refresh_error}
            </p>
          ) : null}
        </AdminPanel>
      )}
    </div>
  );
}
