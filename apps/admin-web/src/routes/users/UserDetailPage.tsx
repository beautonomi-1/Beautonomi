import { addMoney, subtractMoney } from "@beautonomi/utils";
import { useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ADMIN_SECTION_FINANCE, ADMIN_SECTION_PROVIDER_OPS, ADMIN_SECTION_USERS_TRUST } from "@beautonomi/admin-access";
import { adminApi } from "@/lib/adminClient";
import { adminQueryKeys } from "@/lib/adminQueryKeys";
import { invalidateAdminShellCounts } from "@/lib/invalidateAdminShellCounts";
import { isAdminApiAuthFailure } from "@/lib/adminApiError";
import { useAdminSectionPage } from "@/hooks/useAdminSectionPage";
import { useAdminSession } from "@/providers/AdminSessionProvider";
import { useAdminBreadcrumbLeaf } from "@/providers/AdminBreadcrumbProvider";
import { publicEnv } from "@/config/publicEnv";
import { downloadAdminBlob } from "@/lib/adminCsvDownload";
import { AdminPageHeader } from "@/components/ui/AdminPageHeader";
import { AdminPanel } from "@/components/ui/AdminPanel";
import { PermissionDenied } from "@/components/ui/PermissionDenied";
import { AdminPageSkeleton } from "@/components/admin/AdminPageSkeleton";
import { AdminRetryBlock } from "@/components/admin/AdminRetryBlock";
import { AdminMutationAlert } from "@/components/admin/AdminMutationAlert";
import { adminSpaTo } from "@/lib/adminSpaPath";
import { adminToolbarButtonClass } from "@/lib/adminUi";
import { formatAdminCurrency } from "@/lib/adminFormatCurrency";
import { adminToast } from "@/lib/adminToast";
import { useAdminConfirmAction } from "@/hooks/useAdminConfirmAction";
import { DomainCopilotDock } from "@/components/agent-assist/DomainCopilotDock";
import {
  AdminDataTable,
  AdminTableBody,
  AdminTableHead,
  AdminTd,
  AdminTh,
} from "@/components/admin/AdminDataTable";
import { Entity360CompactLink, Entity360PanelsGrid } from "@/components/admin/Entity360Layout";
import { AdminAuditTrailLink } from "@/components/admin/AdminAuditTrailLink";

const SIGNUP_SOURCE_LABELS: Record<string, string> = {
  google: "Google",
  social_instagram: "Instagram",
  social_facebook: "Facebook",
  social_twitter: "X",
  friend_or_family: "Friend or family",
  blog_or_article: "Blog or article",
  app_store: "App Store",
  provider_referral: "Provider referral",
  other: "Other",
};

const SAFETY_SETTING_LABELS: Record<string, string> = {
  restricted_mode: "Restricted mode",
  hide_social_feed: "Hide social feed",
  disable_comments_likes: "Disable comments & likes",
  disable_direct_messaging: "Disable direct messaging",
  sensitive_content_filter: "Sensitive content filter",
  require_device_auth: "Require device auth",
};

type UserReportSummary = {
  total_reports?: number;
  adverse_finding_count?: number;
  unique_adverse_reporters?: number;
  is_flagged?: boolean;
  flag_threshold?: number;
  last_adverse_finding_at?: string | null;
  pending_count?: number;
  dismissed_count?: number;
  actions_taken?: string[];
};

/** Must match `MANAGEABLE_USER_ROLES` in apps/web `api/admin/users/[id]/role/route.ts`. */
const MANAGEABLE_USER_ROLES = [
  "customer",
  "provider_owner",
  "provider_staff",
  "support_agent",
  "admin_support",
  "admin_finance",
  "admin_trust",
  "admin_content",
  "admin_ecommerce",
  "admin_marketing",
  "admin_integrations",
  "admin_operations",
  "admin_platform_config",
  "superadmin",
  "admin_sales",
  "admin_onboarding",
  "admin_retention",
] as const;

type ManageableUserRole = (typeof MANAGEABLE_USER_ROLES)[number];

type UserBookingRow = {
  id: string;
  status?: string;
  service_name?: string;
  provider_name?: string;
  scheduled_at?: string;
  total_amount?: number;
  created_at?: string;
};

type UserSecuritySummary = {
  has_verified_totp?: boolean;
  totp_factor_count?: number;
  trusted_device_count?: number;
  mfa_factors?: Array<{ id: string; factor_type: string; status: string }>;
  recent_events?: Array<{ id: string; event_type: string; created_at: string }>;
};

type WalletTxRow = {
  id: string;
  type?: string;
  amount?: number;
  description?: string | null;
  reference_id?: string | null;
  reference_type?: string | null;
  created_at?: string;
};

type WalletTxResponse = {
  wallet?: { balance: number; currency: string } | null;
  data?: WalletTxRow[];
  meta?: { page: number; limit: number; total: number; has_more: boolean };
};

type ProviderFinanceSummary = {
  provider_id: string;
  provider_name?: string | null;
  gross: number;
  fees: number;
  commission: number;
  net: number;
  refunds: number;
  completed_payouts: number;
  available_payout: number;
  pending_payouts: number;
};

type UserDetail = Record<string, unknown> & {
  stats?: Record<string, unknown> & {
    provider_finance_summary?: ProviderFinanceSummary | null;
  };
  addresses?: Record<string, unknown>[];
  payment_methods?: Record<string, unknown>[];
  wallet?: Record<string, unknown> | null;
  bank_accounts?: {
    id?: string;
    bank_name?: string | null;
    account_name?: string | null;
    account_number_last4?: string | null;
    verified?: boolean;
    name_match?: string | null;
    is_primary?: boolean;
  }[];
  open_bank_refund?: {
    id?: string;
    request_number?: string | null;
    status?: string | null;
    amount?: number;
    currency?: string | null;
  } | null;
  support_tickets?: Record<string, unknown>[];
  recent_product_orders?: Record<string, unknown>[];
  trust_safety?: {
    age_band?: string;
    age_source?: string;
    safety_settings?: Record<string, boolean>;
    safety_locked?: Record<string, boolean>;
    blocks_initiated_count?: number;
    blocks_received_count?: number;
    user_reports_count?: number;
    safety_support_tickets_count?: number;
  };
  signup_source?: string | null;
  is_shadow?: boolean;
  claimed_at?: string | null;
  last_sign_in_at?: string | null;
  last_active_at?: string | null;
  phone?: string | null;
  preferred_name?: string | null;
  handle?: string | null;
  full_name?: string | null;
  verification?: {
    email_verified?: boolean;
    phone_verified?: boolean;
    identity_verified?: boolean;
    identity_verification_status?: string | null;
  };
  legal_acceptance?: {
    partner_eula_version?: string | null;
    partner_eula_accepted_at?: string | null;
    customer_eula_version?: string | null;
    customer_eula_accepted_at?: string | null;
  };
  whatsapp?: {
    opted_out_at?: string | null;
    opt_in_at?: string | null;
    notifications_enabled?: boolean;
    shared_phone_account_count?: number;
  };
  whatsapp_opted_out_at?: string | null;
};

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

function bool(v: unknown): boolean {
  return v === true;
}

function fmt(n: number, currency = "ZAR"): string {
  return formatAdminCurrency(n, currency);
}

function ProviderFinanceSummaryCard({
  summary,
  providerId,
}: {
  summary: ProviderFinanceSummary;
  providerId?: string;
}) {
  const tiles = [
    { label: "Gross revenue", value: fmt(summary.gross), hint: "Total charged to customers" },
    { label: "Platform fees", value: fmt(addMoney(summary.fees, summary.commission)), hint: "Fees + commission deducted by platform" },
    { label: "Net earnings", value: fmt(summary.net), hint: "Gross minus platform fees" },
    { label: "Refunds issued", value: fmt(summary.refunds), hint: "Total refunded to customers" },
    { label: "Completed payouts", value: fmt(summary.completed_payouts), hint: "Already transferred to provider bank" },
    { label: "Available to pay out", value: fmt(summary.available_payout), hint: "Ready to be withdrawn now" },
    { label: "Pending payouts", value: fmt(summary.pending_payouts), hint: "Payout requests in progress" },
  ];
  return (
    <AdminPanel>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-gray-900">Primary salon (finance)</h2>
          {summary.provider_name ? (
            <p className="mt-0.5 text-sm text-gray-500">{summary.provider_name} — all-time ledger</p>
          ) : null}
        </div>
        <Link
          to={adminSpaTo(`/admin/providers/${encodeURIComponent(summary.provider_id)}`)}
          className="inline-flex items-center rounded-lg border border-gray-200 bg-white px-3 py-1.5 text-sm font-medium text-gray-900 shadow-sm ring-1 ring-gray-950/[0.04] hover:bg-gray-50"
        >
          View provider transactions →
        </Link>
      </div>
      <dl className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {tiles.map(({ label, value, hint }) => (
          <div key={label} className="rounded-xl border border-gray-100 bg-gray-50/60 p-4">
            <dt className="text-xs font-medium text-gray-500 uppercase tracking-wide">{label}</dt>
            <dd className="mt-1 text-xl font-semibold tabular-nums text-gray-900">{value}</dd>
            {hint ? <p className="mt-1 text-xs text-gray-400">{hint}</p> : null}
          </div>
        ))}
      </dl>
    </AdminPanel>
  );
}

function formatSavedAddress(a: Record<string, unknown>): string {
  const parts = [
    a.address_line1,
    a.address_line2,
    [a.city, a.state, a.postal_code].filter(Boolean).join(", "),
    a.country,
  ].filter(Boolean);
  const line = parts.map((p) => str(p)).join(" · ");
  const label = str(a.label);
  return label ? `${label} — ${line || "—"}` : line || "—";
}

export function UserDetailPage() {
  const { id = "" } = useParams<{ id: string }>();
  const qc = useQueryClient();
  const { bootstrap, canAccess } = useAdminSession();
  const canAccessProviderOps = canAccess(ADMIN_SECTION_PROVIDER_OPS);
  const canAccessFinance = canAccess(ADMIN_SECTION_FINANCE);
  const isSuperadmin = bootstrap?.isSuperadmin === true;
  const { allowed, denied } = useAdminSectionPage(ADMIN_SECTION_USERS_TRUST, "Users & trust access is required.");
  const [suspendReason, setSuspendReason] = useState("");
  const { requestConfirm, ConfirmDialog } = useAdminConfirmAction();
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [impersonateReason, setImpersonateReason] = useState("");
  const [roleDraft, setRoleDraft] = useState<ManageableUserRole | "">("");
  const [exportErr, setExportErr] = useState<string | null>(null);
  const [topUpAmount, setTopUpAmount] = useState("");
  const [topUpReason, setTopUpReason] = useState("");
  const [showTopUp, setShowTopUp] = useState(false);
  const [warnReason, setWarnReason] = useState("");
  const [whatsappClearReason, setWhatsappClearReason] = useState("");

  const q = useQuery({
    queryKey: adminQueryKeys.userDetail(id),
    queryFn: () => adminApi.getJson<UserDetail>(`/api/admin/users/${encodeURIComponent(id)}`, { timeoutMs: 60_000 }),
    enabled: allowed && !!id,
  });

  useAdminBreadcrumbLeaf(
    typeof q.data?.full_name === "string"
      ? q.data.full_name
      : typeof q.data?.email === "string"
        ? q.data.email
        : undefined,
  );

  const bookingsQ = useQuery({
    queryKey: adminQueryKeys.userBookings(id),
    queryFn: () =>
      adminApi.getJson<UserBookingRow[]>(`/api/admin/users/${encodeURIComponent(id)}/bookings`, {
        timeoutMs: 60_000,
      }),
    enabled: allowed && !!id,
  });

  const walletTxQ = useQuery({
    queryKey: adminQueryKeys.userWalletTransactions(id),
    queryFn: () =>
      adminApi.getJson<WalletTxResponse>(`/api/admin/users/${encodeURIComponent(id)}/wallet-transactions`, {
        timeoutMs: 60_000,
      }),
    enabled: allowed && !!id,
  });

  const securityQ = useQuery({
    queryKey: [...adminQueryKeys.userDetail(id), "security"],
    queryFn: () =>
      adminApi.getJson<UserSecuritySummary>(`/api/admin/users/${encodeURIComponent(id)}/security`, {
        timeoutMs: 30_000,
      }),
    enabled: allowed && !!id,
  });

  const patch = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      adminApi.patchJson(`/api/admin/users/${encodeURIComponent(id)}`, body),
    onSuccess: (_data, vars) => {
      void qc.invalidateQueries({ queryKey: adminQueryKeys.userDetail(id) });
      void qc.invalidateQueries({ queryKey: adminQueryKeys.users.all() });
      invalidateAdminShellCounts(qc);
      if ("is_active" in vars) {
        adminToast.success((vars as Record<string, unknown>).is_active ? "User activated" : "User deactivated");
      } else {
        adminToast.success("User updated");
      }
    },
    onError: (e: Error) => adminToast.error(`Failed to update user: ${e.message}`),
  });

  const passwordPut = useMutation({
    mutationFn: (new_password: string) =>
      adminApi.putJson<{ success?: boolean }>(`/api/admin/users/${encodeURIComponent(id)}/password`, {
        new_password,
      }),
    onSuccess: () => {
      setNewPassword("");
      setConfirmPassword("");
      adminToast.success("Password updated successfully");
    },
    onError: (e: Error) => adminToast.error(`Failed to update password: ${e.message}`),
  });

  const rolePut = useMutation({
    mutationFn: (role: ManageableUserRole) =>
      adminApi.putJson<Record<string, unknown>>(`/api/admin/users/${encodeURIComponent(id)}/role`, { role }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: adminQueryKeys.userDetail(id) });
      void qc.invalidateQueries({ queryKey: adminQueryKeys.users.all() });
      adminToast.success("User role updated");
    },
    onError: (e: Error) => adminToast.error(`Failed to update role: ${e.message}`),
  });

  const impersonatePost = useMutation({
    mutationFn: (reason: string) =>
      adminApi.postJson<{ success?: boolean; url?: string }>(
        `/api/admin/users/${encodeURIComponent(id)}/impersonate`,
        { reason }
      ),
    onSuccess: () => adminToast.info("Impersonation session started"),
    onError: (e: Error) => adminToast.error(`Impersonation failed: ${e.message}`),
  });

  const claimInvitePost = useMutation({
    mutationFn: () =>
      adminApi.postJson(`/api/admin/users/${encodeURIComponent(id)}/send-claim-invite`, {}),
    onSuccess: () => adminToast.success("Claim invite sent"),
    onError: (e: Error) => adminToast.error(`Failed to send claim invite: ${e.message}`),
  });

  const guestLinkPost = useMutation({
    mutationFn: () =>
      adminApi.postJson<{ portal_url?: string; booking_number?: string | null }>(
        `/api/admin/users/${encodeURIComponent(id)}/guest-booking-link`,
        {}
      ),
    onSuccess: async (res) => {
      const url = res?.portal_url;
      if (!url) {
        adminToast.error("No portal link returned");
        return;
      }
      try {
        await navigator.clipboard.writeText(url);
        adminToast.success(
          `Guest booking link copied${res.booking_number ? ` (booking ${res.booking_number})` : ""}`
        );
      } catch {
        adminToast.info(`Copy guest booking link: ${url}`);
      }
    },
    onError: (e: Error) => adminToast.error(`Failed to create guest link: ${e.message}`),
  });

  const identityResetPost = useMutation({
    mutationFn: () =>
      adminApi.postJson(`/api/admin/users/${encodeURIComponent(id)}/identity-verification/reset`, {}),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: adminQueryKeys.userDetail(id) });
      adminToast.success("Identity verification reset — user can submit again");
    },
    onError: (e: Error) => adminToast.error(`Failed to reset identity verification: ${e.message}`),
  });

  const clearWhatsappStop = useMutation({
    mutationFn: (reason: string) =>
      adminApi.postJson(`/api/admin/users/${encodeURIComponent(id)}/whatsapp-opt-out`, {
        action: "clear_stop",
        reason,
      }),
    onSuccess: () => {
      setWhatsappClearReason("");
      void qc.invalidateQueries({ queryKey: adminQueryKeys.userDetail(id) });
      adminToast.success("WhatsApp STOP cleared — transactional messages can send again if phone is present");
    },
    onError: (e: Error) => adminToast.error(`Failed to clear WhatsApp STOP: ${e.message}`),
  });

  const warnPost = useMutation({
    mutationFn: (reason: string) =>
      adminApi.postJson(`/api/admin/users/${encodeURIComponent(id)}/warn`, {
        reason,
        send_notification: true,
      }),
    onSuccess: () => {
      setWarnReason("");
      adminToast.success("Warning issued and logged");
    },
    onError: (e: Error) => adminToast.error(`Failed to issue warning: ${e.message}`),
  });

  const reportSummaryQ = useQuery({
    queryKey: adminQueryKeys.userReportSummary(id),
    queryFn: () =>
      adminApi.getJson<UserReportSummary>(
        `/api/admin/user-reports/summary?user_id=${encodeURIComponent(id)}`,
        { timeoutMs: 30_000 },
      ),
    enabled: allowed && !!id,
  });

  const fraudCasesQ = useQuery({
    queryKey: [...adminQueryKeys.root, "user-fraud-cases-count", id],
    queryFn: () =>
      adminApi.getJson<{ total?: number }>(
        `/api/admin/fraud-cases?subject_user_id=${encodeURIComponent(id)}&limit=1&offset=0`,
        { timeoutMs: 30_000 },
      ),
    enabled: allowed && !!id,
  });

  const disputesQ = useQuery({
    queryKey: [...adminQueryKeys.root, "user-disputes-count", id],
    queryFn: () =>
      adminApi.getJson<{ pagination?: { total?: number } }>(
        `/api/admin/disputes?customer_id=${encodeURIComponent(id)}&limit=1&page=1`,
        { timeoutMs: 30_000 },
      ),
    enabled: allowed && !!id,
  });

  const authorContentReportsQ = useQuery({
    queryKey: [...adminQueryKeys.root, "user-content-reports-count", id],
    queryFn: () =>
      adminApi.getJson<{ total?: number }>(
        `/api/admin/content-reports?author_user_id=${encodeURIComponent(id)}&limit=1&offset=0`,
        { timeoutMs: 30_000 },
      ),
    enabled: allowed && !!id,
  });

  const walletTopUp = useMutation({
    mutationFn: (payload: { amount: number; reason: string }) =>
      adminApi.postJson(`/api/admin/users/${encodeURIComponent(id)}/wallet-transactions`, {
        type: "credit",
        amount: payload.amount,
        description: payload.reason,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: adminQueryKeys.userWalletTransactions(id) });
      void qc.invalidateQueries({ queryKey: adminQueryKeys.userDetail(id) });
      setTopUpAmount("");
      setTopUpReason("");
      setShowTopUp(false);
      adminToast.success("Wallet topped up successfully");
    },
    onError: (e: Error) => adminToast.error(`Wallet top-up failed: ${e.message}`),
  });

  const loyaltyQ = useQuery({
    queryKey: adminQueryKeys.userLoyalty(id),
    queryFn: () => adminApi.getJson<Record<string, unknown>>(`/api/admin/users/${encodeURIComponent(id)}/loyalty`, { timeoutMs: 30_000 }),
    enabled: allowed && !!id,
  });

  const onboardingDraftQ = useQuery({
    queryKey: ["admin", "provider-ops", "tracker", id, "draft-check"],
    queryFn: () =>
      adminApi.getJson<{ draft?: { id: string } | null }>(
        `/api/admin/provider-ops/tracker/${encodeURIComponent(id)}`,
        { timeoutMs: 30_000 },
      ),
    enabled: allowed && !!id && canAccessProviderOps,
    retry: false,
  });

  const hasOnboardingDraft = Boolean(onboardingDraftQ.data?.draft?.id);

  const data = q.data;
  const stats = data?.stats ?? {};
  const isSuspended = data?.deactivated_at != null && String(data.deactivated_at).length > 0;
  const currentRole = str(data?.role);
  const whatsappOptedOutAt =
    data?.whatsapp?.opted_out_at ?? data?.whatsapp_opted_out_at ?? null;
  const whatsappSharedPhoneCount = data?.whatsapp?.shared_phone_account_count ?? 0;

  useEffect(() => {
    if (!isSuspended) setSuspendReason("");
  }, [isSuspended]);

  useEffect(() => {
    if (!data?.role) {
      setRoleDraft("");
      return;
    }
    const r = str(data.role);
    if (MANAGEABLE_USER_ROLES.includes(r as ManageableUserRole)) {
      setRoleDraft(r as ManageableUserRole);
    } else {
      setRoleDraft("");
    }
  }, [data?.role]);

  const customerRatingRows = useMemo(() => {
    if (!data || str(data.role) !== "customer") return [];
    const keys: [string, string][] = [
      ["customer_review_rating_avg", "Avg from written reviews (providers rating customer)"],
      ["customer_review_rating_count", "Written review count"],
      ["customer_booking_rating_avg", "Avg from booking ratings"],
      ["customer_booking_rating_count", "Booking rating count"],
    ];
    return keys.map(([k, label]) => ({ k, label, v: data[k] }));
  }, [data]);

  if (denied) return denied;
  if (!id) return <AdminRetryBlock message="Missing user id" onRetry={() => {}} />;

  if (q.isLoading) {
    return (
      <div className="space-y-6">
        <AdminPageHeader title="User" />
        <AdminPanel>
          <AdminPageSkeleton rows={4} />
        </AdminPanel>
      </div>
    );
  }

  if (q.error) {
    if (isAdminApiAuthFailure(q.error)) return <PermissionDenied />;
    return <AdminRetryBlock message={q.error.message} onRetry={() => void q.refetch()} />;
  }

  if (!data) {
    return (
      <div className="space-y-6">
        <AdminPageHeader title="User" />
        <AdminPanel>
          <p className="text-sm text-gray-600">User not found.</p>
          <p className="mt-2 text-sm text-gray-500">
            The account may be outside your current tenant scope, or the link contains an invalid user ID.
          </p>
        </AdminPanel>
      </div>
    );
  }

  const displayName = str(data.full_name) || str(data.email) || id;
  const role = str(data.role);

  return (
    <div className="space-y-6">
      <AdminPageHeader
        title={displayName}
        description={str(data.email)}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {hasOnboardingDraft ? (
              <Link
                to={adminSpaTo(`/admin/provider-ops/tracker/${encodeURIComponent(id)}`)}
                className="inline-flex min-h-11 items-center rounded-xl border border-violet-200 bg-violet-50 px-4 text-sm font-medium text-violet-900 shadow-sm hover:bg-violet-100"
              >
                Onboarding tracker →
              </Link>
            ) : null}
            <Link
              to={adminSpaTo("/admin/users")}
              className="inline-flex min-h-11 items-center rounded-xl border border-gray-200 bg-white px-4 text-sm font-medium text-gray-900 shadow-sm ring-1 ring-gray-950/[0.04] hover:bg-gray-50"
            >
              ← Users
            </Link>
          </div>
        }
      />

      <AdminMutationAlert
        errors={[
          patch.error instanceof Error ? patch.error : null,
          passwordPut.error instanceof Error ? passwordPut.error : null,
          rolePut.error instanceof Error ? rolePut.error : null,
          impersonatePost.error instanceof Error ? impersonatePost.error : null,
          identityResetPost.error instanceof Error ? identityResetPost.error : null,
          warnPost.error instanceof Error ? warnPost.error : null,
          bookingsQ.error instanceof Error ? bookingsQ.error : null,
          walletTxQ.error instanceof Error ? walletTxQ.error : null,
          loyaltyQ.error instanceof Error ? loyaltyQ.error : null,
          exportErr ? new Error(exportErr) : null,
        ]}
      />

      <AdminPanel title="Copilot">
        <DomainCopilotDock
          section={ADMIN_SECTION_USERS_TRUST}
          pageContext={{
            entityType: "user",
            entityId: id,
            label: typeof q.data?.full_name === "string" ? q.data.full_name : undefined,
          }}
          starters={[
            "How is this customer doing?",
            "How much have they spent?",
            "What are their recent bookings?",
            "Any open support tickets or fraud flags?",
          ]}
        />
      </AdminPanel>

      <Entity360PanelsGrid
        panels={{
          risk: (
            <div className="space-y-2">
              <Entity360CompactLink
                href={adminSpaTo(`/admin/fraud-cases?subject_user_id=${encodeURIComponent(id)}`)}
                label="Fraud cases"
                count={fraudCasesQ.data?.total ?? 0}
                hint="Subject user matches this account"
              />
              <Entity360CompactLink
                href={adminSpaTo(`/admin/disputes?customer_id=${encodeURIComponent(id)}`)}
                label="Disputes"
                count={disputesQ.data?.pagination?.total ?? 0}
                hint="Bookings where this user is the customer"
              />
              <Entity360CompactLink
                href={adminSpaTo(`/admin/content-reports?author_user_id=${encodeURIComponent(id)}`)}
                label="Content reports (as author)"
                count={authorContentReportsQ.data?.total ?? 0}
                hint="Reports on content this user posted"
              />
            </div>
          ),
          audit: <AdminAuditTrailLink entityType="user" entityId={id} label="Audit trail" />,
        }}
      />

      <div className="grid gap-6 lg:grid-cols-2">
        <AdminPanel>
          <h2 className="text-lg font-semibold text-gray-900">Profile</h2>
          <dl className="mt-4 grid gap-3 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-gray-500">User ID</dt>
              <dd className="font-mono text-xs break-all">{id}</dd>
            </div>
            <div>
              <dt className="text-gray-500">Role</dt>
              <dd className="font-medium">{role || "—"}</dd>
            </div>
            {(data.preferred_name || data.handle) ? (
              <>
                {data.preferred_name ? (
                  <div>
                    <dt className="text-gray-500">Preferred name</dt>
                    <dd>{str(data.preferred_name)}</dd>
                  </div>
                ) : null}
                {data.handle ? (
                  <div>
                    <dt className="text-gray-500">Handle</dt>
                    <dd className="font-mono text-xs">@{str(data.handle)}</dd>
                  </div>
                ) : null}
              </>
            ) : null}
            <div>
              <dt className="text-gray-500">Phone</dt>
              <dd>{str(data.phone) || "—"}</dd>
            </div>
            <div>
              <dt className="text-gray-500">Status</dt>
              <dd>{isSuspended ? <span className="text-red-700">Suspended</span> : "Active"}</dd>
            </div>
            <div>
              <dt className="text-gray-500">Created</dt>
              <dd>{data.created_at ? new Date(String(data.created_at)).toLocaleString() : "—"}</dd>
            </div>
            <div>
              <dt className="text-gray-500">Signup source</dt>
              <dd>
                {data.signup_source
                  ? SIGNUP_SOURCE_LABELS[str(data.signup_source)] ?? str(data.signup_source)
                  : "—"}
              </dd>
            </div>
            <div>
              <dt className="text-gray-500">Last sign-in (auth)</dt>
              <dd>{data.last_sign_in_at ? new Date(String(data.last_sign_in_at)).toLocaleString() : "—"}</dd>
            </div>
            <div>
              <dt className="text-gray-500">Last active</dt>
              <dd>
                {data.last_active_at
                  ? new Date(String(data.last_active_at)).toLocaleString()
                  : data.last_login_at
                    ? new Date(String(data.last_login_at)).toLocaleString()
                    : "—"}
              </dd>
            </div>
            <div>
              <dt className="text-gray-500">Date of birth</dt>
              <dd>{str(data.date_of_birth) || "—"}</dd>
            </div>
            <div>
              <dt className="text-gray-500">Timezone</dt>
              <dd className="font-mono text-xs">{str(data.timezone) || "—"}</dd>
            </div>
            <div>
              <dt className="text-gray-500">Language / currency</dt>
              <dd>
                {str(data.preferred_language) || "—"} · {str(data.preferred_currency) || "—"}
              </dd>
            </div>
            <div className="sm:col-span-2">
              <dt className="text-gray-500">Emergency contact</dt>
              <dd>
                {str(data.emergency_contact_name) || "—"}
                {data.emergency_contact_phone ? ` · ${str(data.emergency_contact_phone)}` : ""}
                {data.emergency_contact_relationship ? ` (${str(data.emergency_contact_relationship)})` : ""}
              </dd>
            </div>
          </dl>
        </AdminPanel>

        <AdminPanel>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <h2 className="text-lg font-semibold text-gray-900">Verification</h2>
            <Link
              className="text-sm font-medium text-primary underline"
              to={adminSpaTo("/admin/identity-trust/sessions?status=pending_review#verification")}
            >
              Open verification queue
            </Link>
          </div>
          <dl className="mt-4 grid gap-3 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-gray-500">Email</dt>
              <dd className={data.verification?.email_verified ? "text-green-700 font-medium" : "text-gray-700"}>
                {data.verification?.email_verified ? "Verified" : "Not verified"}
              </dd>
            </div>
            <div>
              <dt className="text-gray-500">Phone</dt>
              <dd className={data.verification?.phone_verified ? "text-green-700 font-medium" : "text-gray-700"}>
                {data.verification?.phone_verified ? "Verified" : "Not verified"}
              </dd>
            </div>
            <div>
              <dt className="text-gray-500">Identity</dt>
              <dd className="font-medium">
                {data.verification?.identity_verified
                  ? "Verified"
                  : str(data.verification?.identity_verification_status) || "Not submitted"}
              </dd>
            </div>
            <div>
              <dt className="text-gray-500">Identity status</dt>
              <dd>{str(data.verification?.identity_verification_status) || "—"}</dd>
            </div>
          </dl>
          <div className="mt-4">
            <button
              type="button"
              className={adminToolbarButtonClass(identityResetPost.isPending)}
              disabled={identityResetPost.isPending}
              onClick={() => {
                requestConfirm({
                  title: "Reset identity verification",
                  consequence:
                    "Reset identity verification for this user? They can submit new documents; history is kept.",
                  confirmLabel: "Reset verification",
                  onConfirm: async () => {
                    await identityResetPost.mutateAsync();
                  },
                });
              }}
            >
              {identityResetPost.isPending ? "Resetting…" : "Reset identity verification"}
            </button>
          </div>
        </AdminPanel>

        <AdminPanel>
          <h2 className="text-lg font-semibold text-gray-900">Legal acceptance</h2>
          <p className="mt-1 text-sm text-gray-600">
            App EULA acceptance recorded in profile privacy settings.
          </p>
          <dl className="mt-4 grid gap-3 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-gray-500">Partner EULA version</dt>
              <dd>{str(data.legal_acceptance?.partner_eula_version) || "Not accepted"}</dd>
            </div>
            <div>
              <dt className="text-gray-500">Partner EULA accepted</dt>
              <dd>
                {data.legal_acceptance?.partner_eula_accepted_at
                  ? new Date(String(data.legal_acceptance.partner_eula_accepted_at)).toLocaleString()
                  : "—"}
              </dd>
            </div>
            <div>
              <dt className="text-gray-500">Customer EULA version</dt>
              <dd>{str(data.legal_acceptance?.customer_eula_version) || "Not accepted"}</dd>
            </div>
            <div>
              <dt className="text-gray-500">Customer EULA accepted</dt>
              <dd>
                {data.legal_acceptance?.customer_eula_accepted_at
                  ? new Date(String(data.legal_acceptance.customer_eula_accepted_at)).toLocaleString()
                  : "—"}
              </dd>
            </div>
          </dl>
        </AdminPanel>

        <AdminPanel>
          <h2 className="text-lg font-semibold text-gray-900">Booking activity</h2>
          {role === "customer" && Object.keys(stats).length > 0 ? (
            <dl className="mt-4 grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
              <div className="rounded-lg border border-gray-100 bg-gray-50/80 p-3">
                <dt className="text-xs font-medium uppercase text-gray-500">All bookings</dt>
                <dd className="mt-1 font-semibold tabular-nums">{String(stats.total_bookings ?? "—")}</dd>
                <p className="mt-1 text-xs text-gray-500">Every status in this tenant</p>
              </div>
              <div className="rounded-lg border border-gray-100 bg-gray-50/80 p-3">
                <dt className="text-xs font-medium uppercase text-gray-500">Completed visits</dt>
                <dd className="mt-1 font-semibold tabular-nums">
                  {String(stats.completed_visits_lifetime ?? "—")}
                  <span className="text-sm font-normal text-gray-500">
                    {" "}
                    · {String(stats.completed_visits_30d ?? 0)} last 30d
                  </span>
                </dd>
              </div>
              <div className="rounded-lg border border-gray-100 bg-gray-50/80 p-3">
                <dt className="text-xs font-medium uppercase text-gray-500">Customer spend</dt>
                <dd className="mt-1 font-semibold tabular-nums">{fmt(Number(stats.total_spent ?? 0))}</dd>
                <p className="mt-1 text-xs text-gray-500">Confirmed and completed booking totals</p>
              </div>
              <div className="rounded-lg border border-gray-100 bg-gray-50/80 p-3">
                <dt className="text-xs font-medium uppercase text-gray-500">Last scheduled visit</dt>
                <dd className="mt-1 font-semibold">
                  {stats.last_booking_date
                    ? new Date(String(stats.last_booking_date)).toLocaleDateString()
                    : "—"}
                </dd>
              </div>
              <div className="rounded-lg border border-gray-100 bg-gray-50/80 p-3">
                <dt className="text-xs font-medium uppercase text-gray-500">Days since last completed</dt>
                <dd className="mt-1 font-semibold tabular-nums">
                  {stats.days_since_last_completed != null ? String(stats.days_since_last_completed) : "—"}
                </dd>
              </div>
              <div className="rounded-lg border border-gray-100 bg-gray-50/80 p-3">
                <dt className="text-xs font-medium uppercase text-gray-500">Repeat customer</dt>
                <dd className="mt-1 font-semibold">{stats.is_repeat_customer ? "Yes" : "No"}</dd>
                {stats.median_days_between_completed_visits != null ? (
                  <p className="mt-1 text-xs text-gray-500">
                    Median {String(stats.median_days_between_completed_visits)} days between completed visits
                  </p>
                ) : null}
              </div>
              <div className="rounded-lg border border-gray-100 bg-gray-50/80 p-3 sm:col-span-2">
                <dt className="text-xs font-medium uppercase text-gray-500">Contribution to date</dt>
                <dd className="mt-1 font-semibold tabular-nums">{fmt(Number(stats.contribution_to_date ?? 0))}</dd>
                <p className="mt-1 text-xs text-gray-500">Platform take on their bookings, not salon spend</p>
              </div>
              <div className="rounded-lg border border-gray-100 bg-gray-50/80 p-3">
                <dt className="text-xs font-medium uppercase text-gray-500">Product orders</dt>
                <dd className="mt-1 font-semibold tabular-nums">
                  {String(stats.product_orders_count ?? 0)} · {fmt(Number(stats.product_orders_paid_total ?? 0))} paid
                </dd>
              </div>
            </dl>
          ) : Object.keys(stats).length === 0 ? (
            <p className="mt-4 text-gray-500">No stats for this role.</p>
          ) : (
            <dl className="mt-4 grid gap-3 text-sm">
              {Object.entries(stats)
                .filter(([k, v]) => k !== "provider_finance_summary" && v !== null && typeof v !== "object")
                .map(([k, v]) => (
                  <div key={k}>
                    <dt className="text-gray-500">{k.replace(/_/g, " ")}</dt>
                    <dd className="font-medium">{String(v)}</dd>
                  </div>
                ))}
            </dl>
          )}
        </AdminPanel>
      </div>

      {data.trust_safety ? (
        <AdminPanel>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <h2 className="text-lg font-semibold text-gray-900">Trust &amp; safety</h2>
            <div className="flex flex-wrap gap-3 text-sm">
              <Link
                className="font-medium text-primary underline"
                to={adminSpaTo(`/admin/user-reports?reported_user_id=${encodeURIComponent(id)}`)}
              >
                User reports ({data.trust_safety.user_reports_count ?? 0})
              </Link>
              <Link
                className="font-medium text-primary underline"
                to={adminSpaTo(`/admin/user-blocks?user_id=${encodeURIComponent(id)}`)}
              >
                Blocks ({(data.trust_safety.blocks_initiated_count ?? 0) + (data.trust_safety.blocks_received_count ?? 0)})
              </Link>
              <Link
                className="font-medium text-primary underline"
                to={adminSpaTo("/admin/content-reports?status=pending")}
              >
                Content reports queue
              </Link>
            </div>
          </div>

          <dl className="mt-4 grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
            <div>
              <dt className="text-gray-500">Age band</dt>
              <dd className="font-medium capitalize">
                {str(data.trust_safety.age_band) || "—"}
                {data.trust_safety.age_source ? (
                  <span className="ml-1 text-xs font-normal text-gray-500">
                    ({str(data.trust_safety.age_source)})
                  </span>
                ) : null}
              </dd>
            </div>
            <div>
              <dt className="text-gray-500">Blocks initiated</dt>
              <dd className="font-medium tabular-nums">{data.trust_safety.blocks_initiated_count ?? 0}</dd>
            </div>
            <div>
              <dt className="text-gray-500">Blocks received</dt>
              <dd className="font-medium tabular-nums">{data.trust_safety.blocks_received_count ?? 0}</dd>
            </div>
            <div>
              <dt className="text-gray-500">Open user reports</dt>
              <dd className="font-medium tabular-nums">{data.trust_safety.user_reports_count ?? 0}</dd>
            </div>
            <div>
              <dt className="text-gray-500">Safety support tickets</dt>
              <dd className="font-medium tabular-nums">
                {data.trust_safety.safety_support_tickets_count ?? 0}
              </dd>
            </div>
            {reportSummaryQ.data ? (
              <>
                <div>
                  <dt className="text-gray-500">Adverse findings</dt>
                  <dd className="font-medium tabular-nums">
                    {reportSummaryQ.data.adverse_finding_count ?? 0}
                  </dd>
                </div>
                <div>
                  <dt className="text-gray-500">Flag status</dt>
                  <dd className={reportSummaryQ.data.is_flagged ? "font-medium text-red-700" : "font-medium text-green-700"}>
                    {reportSummaryQ.data.is_flagged
                      ? `Flagged (${reportSummaryQ.data.unique_adverse_reporters ?? 0} unique reporters ≥ ${reportSummaryQ.data.flag_threshold ?? 3})`
                      : "Not flagged"}
                  </dd>
                </div>
                <div>
                  <dt className="text-gray-500">Pending reports</dt>
                  <dd className="font-medium tabular-nums">{reportSummaryQ.data.pending_count ?? 0}</dd>
                </div>
              </>
            ) : reportSummaryQ.isLoading ? (
              <div className="sm:col-span-2 lg:col-span-3">
                <p className="text-sm text-gray-500">Loading report summary…</p>
              </div>
            ) : null}
          </dl>

          {data.trust_safety.safety_settings ? (
            <div className="mt-4">
              <h3 className="text-sm font-medium text-gray-700">Effective safety settings</h3>
              <ul className="mt-2 grid gap-2 text-sm sm:grid-cols-2 lg:grid-cols-3">
                {Object.entries(data.trust_safety.safety_settings).map(([key, enabled]) => {
                  const locked = data.trust_safety?.safety_locked?.[key] === true;
                  return (
                    <li key={key} className="flex items-center gap-2">
                      <span
                        className={
                          enabled ? "inline-block h-2 w-2 rounded-full bg-amber-500" : "inline-block h-2 w-2 rounded-full bg-gray-300"
                        }
                        aria-hidden
                      />
                      <span>
                        {SAFETY_SETTING_LABELS[key] ?? key.replace(/_/g, " ")}
                        {locked ? " (locked)" : ""}
                        {enabled ? " · on" : " · off"}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}

          <p className="mt-4 text-xs text-gray-500">
            Safety-hub user reports are filed via <span className="font-mono">user_reports</span> (
            <span className="font-mono">safety_report_user</span>). Urgent concerns may still use support
            tickets (<span className="font-mono">safety_emergency</span>).
          </p>

          <div className="mt-6 border-t border-gray-100 pt-4">
            <h3 className="text-sm font-medium text-gray-900">Issue formal warning</h3>
            <p className="mt-1 text-sm text-gray-600">
              Sends an in-app notification and records an audit entry. Use for policy violations before suspension.
            </p>
            <textarea
              className="mt-3 w-full max-w-xl rounded-lg border border-gray-300 px-3 py-2 text-sm"
              rows={3}
              value={warnReason}
              onChange={(e) => setWarnReason(e.target.value)}
              placeholder="Describe the violation and expected behavior…"
            />
            <div className="mt-2">
              <button
                type="button"
                className={adminToolbarButtonClass(warnPost.isPending)}
                disabled={warnPost.isPending || !warnReason.trim()}
                onClick={() => {
                  const reason = warnReason.trim();
                  requestConfirm({
                    title: "Issue formal warning",
                    consequence:
                      "Issue a formal warning to this user? They will receive an in-app notification.",
                    confirmLabel: "Issue warning",
                    onConfirm: async () => {
                      await warnPost.mutateAsync(reason);
                    },
                  });
                }}
              >
                {warnPost.isPending ? "Sending…" : "Issue warning"}
              </button>
            </div>
          </div>
        </AdminPanel>
      ) : null}

      {stats.provider_finance_summary ? (
        <ProviderFinanceSummaryCard
          summary={stats.provider_finance_summary as ProviderFinanceSummary}
        />
      ) : null}

      {role === "customer" ? (
        <AdminPanel>
          <h2 className="text-lg font-semibold text-gray-900">Customer ratings (provider → customer)</h2>
          <p className="mt-1 text-sm text-gray-600">
            Aggregates from review follow-ups and per-booking ratings.{" "}
            <Link className="font-medium text-primary underline" to={adminSpaTo(`/admin/reviews?customer_id=${encodeURIComponent(id)}`)}>
              Reviews mentioning this customer
            </Link>
          </p>
          <dl className="mt-4 grid gap-3 text-sm sm:grid-cols-2">
            {customerRatingRows.map(({ k, label, v }) => (
              <div key={k}>
                <dt className="text-gray-500">{label}</dt>
                <dd className="font-medium tabular-nums">{v != null && v !== "" ? String(v) : "—"}</dd>
              </div>
            ))}
          </dl>
        </AdminPanel>
      ) : null}

      <AdminPanel>
        <h2 className="text-lg font-semibold text-gray-900">Saved addresses</h2>
        {(data.addresses ?? []).length === 0 ? (
          <p className="mt-2 text-sm text-gray-500">No saved addresses.</p>
        ) : (
          <ul className="mt-4 space-y-4 text-sm">
            {(data.addresses ?? []).map((a) => (
              <li key={str(a.id)} className="rounded-lg border border-gray-100 bg-gray-50/80 p-3">
                <p className="font-medium text-gray-900">
                  {a.is_default ? "Default · " : ""}
                  {formatSavedAddress(a)}
                </p>
                <dl className="mt-2 grid gap-1 text-xs text-gray-600 sm:grid-cols-2">
                  <div>
                    <dt className="inline text-gray-500">Lat: </dt>
                    <dd className="inline font-mono">{a.latitude != null ? str(a.latitude) : "—"}</dd>
                  </div>
                  <div>
                    <dt className="inline text-gray-500">Lng: </dt>
                    <dd className="inline font-mono">{a.longitude != null ? str(a.longitude) : "—"}</dd>
                  </div>
                </dl>
              </li>
            ))}
          </ul>
        )}
      </AdminPanel>

      <AdminPanel>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <h2 className="text-lg font-semibold text-gray-900">Bookings</h2>
          {role === "customer" && (bookingsQ.data ?? []).length > 0 ? (
            <button
              type="button"
              className={adminToolbarButtonClass(guestLinkPost.isPending)}
              disabled={guestLinkPost.isPending}
              title="Mints a tokenized guest portal link for the next upcoming (or most recent) booking and copies it. No login required to open it."
              onClick={() => void guestLinkPost.mutateAsync()}
            >
              {guestLinkPost.isPending ? "Creating link…" : "Copy guest booking link"}
            </button>
          ) : null}
        </div>
        <p className="mt-1 text-sm text-gray-600">
          Up to 100 bookings in the current tenant scope (customer or linked user id).
        </p>
        {bookingsQ.isLoading ? (
          <p className="mt-4 text-sm text-gray-500">Loading bookings…</p>
        ) : (bookingsQ.data ?? []).length === 0 ? (
          <p className="mt-4 text-sm text-gray-500">No bookings found.</p>
        ) : (
          <AdminDataTable className="mt-4">
            <AdminTableHead>
              <tr>
                <AdminTh>When</AdminTh>
                <AdminTh>Service</AdminTh>
                <AdminTh>Provider</AdminTh>
                <AdminTh>Status</AdminTh>
                <AdminTh className="text-right">Total</AdminTh>
              </tr>
            </AdminTableHead>
            <AdminTableBody>
              {(bookingsQ.data ?? []).map((b) => (
                <tr key={str(b.id)}>
                  <AdminTd>
                    {b.scheduled_at ? new Date(String(b.scheduled_at)).toLocaleString() : "—"}
                  </AdminTd>
                  <AdminTd>{str(b.service_name)}</AdminTd>
                  <AdminTd>{str(b.provider_name)}</AdminTd>
                  <AdminTd>{str(b.status)}</AdminTd>
                  <AdminTd className="text-right tabular-nums">
                    <Link
                      className="font-mono text-xs text-primary underline"
                      to={adminSpaTo(`/admin/bookings/${encodeURIComponent(str(b.id))}`)}
                    >
                      {Number(b.total_amount ?? 0).toFixed(2)}
                    </Link>
                  </AdminTd>
                </tr>
              ))}
            </AdminTableBody>
          </AdminDataTable>
        )}
      </AdminPanel>

      <AdminPanel>
        <h2 className="text-lg font-semibold text-gray-900">Account security</h2>
        {securityQ.isLoading ? (
          <p className="mt-2 text-sm text-gray-500">Loading security summary…</p>
        ) : securityQ.error ? (
          <p className="mt-2 text-sm text-red-600">{securityQ.error.message}</p>
        ) : (
          <div className="mt-3 space-y-3 text-sm text-gray-700">
            <div className="flex flex-wrap gap-4">
              <span>
                2FA:{" "}
                <strong>{securityQ.data?.has_verified_totp ? "Enrolled" : "Not enrolled"}</strong>
                {typeof securityQ.data?.totp_factor_count === "number"
                  ? ` (${securityQ.data.totp_factor_count} factor(s))`
                  : null}
              </span>
              <span>
                Trusted devices: <strong>{securityQ.data?.trusted_device_count ?? 0}</strong>
              </span>
            </div>
            {(securityQ.data?.recent_events ?? []).length > 0 && (
              <ul className="list-disc pl-5 text-xs text-gray-600">
                {(securityQ.data?.recent_events ?? []).slice(0, 3).map((ev) => (
                  <li key={ev.id}>
                    {ev.event_type}{" "}
                    {ev.created_at ? new Date(ev.created_at).toLocaleString() : ""}
                  </li>
                ))}
              </ul>
            )}
            <div className="flex flex-wrap gap-2 pt-1">
              {bootstrap?.isSuperadmin === true && securityQ.data?.has_verified_totp ? (
                <button
                  type="button"
                  className={adminToolbarButtonClass(false)}
                  onClick={() => {
                    void requestConfirm({
                      title: "Reset two-step verification",
                      consequence:
                        "Removes the user's authenticator app and recovery codes, signs them out on every device, and emails them. Only do this after verifying their identity.",
                      confirmLabel: "Reset 2FA",
                      variant: "danger",
                      reasonField: {
                        label: "How was the user's identity verified?",
                        placeholder: "e.g. Video call + ID check, ticket #1234",
                        required: true,
                      },
                      onConfirm: async ({ reason }) => {
                        try {
                          await adminApi.postJson(
                            `/api/admin/users/${encodeURIComponent(id)}/security/reset-mfa`,
                            { reason },
                          );
                          adminToast.success("Two-step verification reset. The user was signed out and notified.");
                          void securityQ.refetch();
                        } catch (e) {
                          adminToast.error(e instanceof Error ? e.message : "Couldn't reset two-step verification");
                        }
                      },
                    });
                  }}
                >
                  Reset 2FA
                </button>
              ) : null}
              <button
                type="button"
                className={adminToolbarButtonClass(false)}
                onClick={() => {
                  void requestConfirm({
                    title: "Sign out everywhere",
                    consequence:
                      "Ends every session and forgets all trusted devices for this user. Already-issued access tokens expire within the hour.",
                    confirmLabel: "Sign out everywhere",
                    variant: "danger",
                    reasonField: { label: "Reason", required: true },
                    onConfirm: async ({ reason }) => {
                      try {
                        await adminApi.postJson(
                          `/api/admin/users/${encodeURIComponent(id)}/security/sign-out-all`,
                          { reason },
                        );
                        adminToast.success("User signed out on all devices and notified.");
                        void securityQ.refetch();
                      } catch (e) {
                        adminToast.error(e instanceof Error ? e.message : "Couldn't sign the user out");
                      }
                    },
                  });
                }}
              >
                Sign out everywhere
              </button>
            </div>
          </div>
        )}
      </AdminPanel>

      <AdminPanel>
        <h2 className="text-lg font-semibold text-gray-900">Security & export</h2>
        <p className="mt-1 text-sm text-gray-600">
          Set a new password (Supabase Auth). User receives no email from this action.
        </p>
        <div className="mt-4 grid max-w-md gap-3">
          <label className="block text-sm">
            <span className="text-gray-600">New password (must meet the platform password policy)</span>
            <input
              type="password"
              autoComplete="new-password"
              className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
            />
          </label>
          <label className="block text-sm">
            <span className="text-gray-600">Confirm password</span>
            <input
              type="password"
              autoComplete="new-password"
              className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
            />
          </label>
          <button
            type="button"
            className={`self-start ${adminToolbarButtonClass(passwordPut.isPending || patch.isPending)}`}
            disabled={passwordPut.isPending || newPassword.length < 6 || newPassword !== confirmPassword}
            onClick={() => {
              void passwordPut.mutateAsync(newPassword);
            }}
          >
            {passwordPut.isPending ? "Updating…" : "Update password"}
          </button>
        </div>
        <div className="mt-8 border-t border-gray-100 pt-6">
          <h3 className="text-sm font-semibold text-gray-900">Data export</h3>
          <p className="mt-1 text-sm text-gray-600">Download CSV (profile fields and bookings in this tenant).</p>
          <button
            type="button"
            className={`mt-3 ${adminToolbarButtonClass(false)}`}
            onClick={() => {
              setExportErr(null);
              const safe = id.replace(/[^a-zA-Z0-9-]/g, "_").slice(0, 40);
              void downloadAdminBlob(
                `/api/admin/users/${encodeURIComponent(id)}/export`,
                `user-${safe}-export.csv`
              ).catch((e: unknown) => {
                setExportErr(e instanceof Error ? e.message : "Export failed");
              });
            }}
          >
            Download CSV
          </button>
        </div>
      </AdminPanel>

      {isSuperadmin ? (
        <AdminPanel>
          <h2 className="text-lg font-semibold text-gray-900">Superadmin</h2>
          <p className="mt-1 text-sm text-gray-600">
            Role changes and impersonation are audited. Impersonation is rate-limited per hour.
          </p>
          <div className="mt-4 grid gap-4 sm:max-w-md">
            <label className="block text-sm">
              <span className="text-gray-600">Platform role</span>
              <select
                className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
                value={roleDraft}
                disabled={rolePut.isPending}
                onChange={(e) => setRoleDraft(e.target.value as ManageableUserRole | "")}
              >
                {!MANAGEABLE_USER_ROLES.includes(currentRole as ManageableUserRole) ? (
                  <option value="">Select new role…</option>
                ) : null}
                {MANAGEABLE_USER_ROLES.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
            </label>
            {currentRole && !MANAGEABLE_USER_ROLES.includes(currentRole as ManageableUserRole) ? (
              <p className="text-xs text-amber-800">
                Current role <span className="font-mono">{currentRole}</span> is not in the manageable list — choose a
                replacement to save.
              </p>
            ) : null}
            <button
              type="button"
              className={`self-start ${adminToolbarButtonClass(rolePut.isPending)}`}
              disabled={rolePut.isPending || !roleDraft || roleDraft === (currentRole as ManageableUserRole)}
              onClick={() => void rolePut.mutateAsync(roleDraft as ManageableUserRole)}
            >
              {rolePut.isPending ? "Saving role…" : "Save role"}
            </button>
            {data?.is_shadow ? (
              <button
                type="button"
                className={`self-start ${adminToolbarButtonClass(claimInvitePost.isPending)}`}
                disabled={claimInvitePost.isPending}
                onClick={() => void claimInvitePost.mutateAsync()}
              >
                {claimInvitePost.isPending ? "Sending…" : "Send claim invite"}
              </button>
            ) : null}
          </div>
          <div className="mt-8 border-t border-gray-100 pt-6">
            <h3 className="text-sm font-semibold text-gray-900">Impersonate user</h3>
            <p className="mt-1 text-sm text-gray-600">
              Opens the main app auth callback as this user. For local dev, set{" "}
              <code className="rounded bg-gray-100 px-1 text-xs">VITE_SITE_URL</code> to your Next.js origin (e.g.{" "}
              <code className="rounded bg-gray-100 px-1 text-xs">http://localhost:3000</code>) so the redirect hits{" "}
              <code className="rounded bg-gray-100 px-1 text-xs">/auth/callback</code>.
            </p>
            <label className="mt-3 block text-sm">
              <span className="text-gray-600">Reason (required, min 3 characters)</span>
              <input
                className="mt-1 w-full max-w-md rounded-lg border border-gray-300 px-3 py-2 text-sm"
                value={impersonateReason}
                onChange={(e) => setImpersonateReason(e.target.value)}
                placeholder="Support ticket #…"
              />
            </label>
            <button
              type="button"
              className={`mt-3 ${adminToolbarButtonClass(impersonatePost.isPending)}`}
              disabled={impersonatePost.isPending || impersonateReason.trim().length < 3}
              onClick={() => {
                const reason = impersonateReason.trim();
                void impersonatePost.mutateAsync(reason).then((res) => {
                  const path = res?.url;
                  if (!path || typeof path !== "string") return;
                  const base = (publicEnv.siteUrl || publicEnv.appUrl || "").trim();
                  let href: string;
                  if (base) {
                    try {
                      href = new URL(path, base.endsWith("/") ? base : `${base}/`).toString();
                    } catch {
                      href = path;
                    }
                  } else {
                    href = path;
                  }
                  window.location.assign(href);
                });
              }}
            >
              {impersonatePost.isPending ? "Starting…" : "Impersonate (redirect)"}
            </button>
          </div>
        </AdminPanel>
      ) : null}

      <div className="grid gap-6 lg:grid-cols-2">
        <AdminPanel>
          <h2 className="text-lg font-semibold text-gray-900">Wallet</h2>
          {data.wallet ? (
            <>
              <dl className="mt-4 text-sm">
                <div>
                  <dt className="text-gray-500">Balance</dt>
                  <dd className="text-lg font-semibold tabular-nums">
                    {str(data.wallet.currency)} {Number(data.wallet.balance ?? 0).toFixed(2)}
                  </dd>
                </div>
              </dl>
              <h3 className="mt-6 text-sm font-semibold text-gray-900">Recent transactions</h3>
              {walletTxQ.isLoading ? (
                <p className="mt-2 text-sm text-gray-500">Loading ledger…</p>
              ) : (walletTxQ.data?.data ?? []).length === 0 ? (
                <p className="mt-2 text-sm text-gray-500">No wallet movements yet.</p>
              ) : (
                <AdminDataTable className="mt-3">
                  <AdminTableHead>
                    <tr>
                      <AdminTh>When</AdminTh>
                      <AdminTh>Type</AdminTh>
                      <AdminTh className="text-right">Amount</AdminTh>
                      <AdminTh>Reference</AdminTh>
                      <AdminTh>Description</AdminTh>
                    </tr>
                  </AdminTableHead>
                  <AdminTableBody>
                    {(walletTxQ.data?.data ?? []).map((tx) => (
                      <tr key={str(tx.id)}>
                        <AdminTd>
                          {tx.created_at ? new Date(String(tx.created_at)).toLocaleString() : "—"}
                        </AdminTd>
                        <AdminTd className="capitalize">{str(tx.type)}</AdminTd>
                        <AdminTd className="text-right tabular-nums">{Number(tx.amount ?? 0).toFixed(2)}</AdminTd>
                        <AdminTd className="font-mono text-xs">
                          {tx.reference_type ? `${str(tx.reference_type)} ` : ""}
                          {tx.reference_id ? str(tx.reference_id).slice(0, 8) + "…" : "—"}
                        </AdminTd>
                        <AdminTd className="max-w-[220px] truncate">
                          <span title={str(tx.description)}>{str(tx.description) || "—"}</span>
                        </AdminTd>
                      </tr>
                    ))}
                  </AdminTableBody>
                </AdminDataTable>
              )}
            </>
          ) : (
            <p className="mt-2 text-sm text-gray-500">No wallet record.</p>
          )}
        </AdminPanel>
        <AdminPanel>
          <h2 className="text-lg font-semibold text-gray-900">Saved bank accounts (masked)</h2>
          {data.open_bank_refund ? (
            <p className="mt-2 text-sm text-amber-800">
              Open bank refund {str(data.open_bank_refund.request_number) || str(data.open_bank_refund.id)} ·{" "}
              {str(data.open_bank_refund.status)} ·{" "}
              {formatAdminCurrency(Number(data.open_bank_refund.amount ?? 0), data.open_bank_refund.currency ?? undefined)}
              {canAccessFinance ? (
                <>
                  {" "}
                  <Link
                    to={adminSpaTo(
                      `/admin/refunds?tab=bank&id=${encodeURIComponent(str(data.open_bank_refund.id))}`,
                    )}
                    className="font-medium underline"
                  >
                    Open in finance
                  </Link>
                </>
              ) : null}
            </p>
          ) : null}
          {(data.bank_accounts ?? []).length === 0 ? (
            <p className="mt-2 text-sm text-gray-500">None on file.</p>
          ) : (
            <ul className="mt-3 space-y-2 text-sm">
              {(data.bank_accounts ?? []).map((acct) => (
                <li key={str(acct.id)} className="rounded border border-gray-100 px-3 py-2">
                  <span className="font-medium">{str(acct.bank_name) || "Bank"}</span>
                  {acct.account_number_last4 ? (
                    <span className="text-gray-600"> · •••• {str(acct.account_number_last4)}</span>
                  ) : null}
                  {acct.account_name ? <span className="text-gray-600"> · {str(acct.account_name)}</span> : null}
                  {acct.verified ? <span className="ml-2 text-xs text-green-800">verified</span> : null}
                  {acct.name_match ? (
                    <span className="ml-2 text-xs text-gray-500">name {str(acct.name_match)}</span>
                  ) : null}
                  {acct.is_primary ? <span className="ml-2 text-xs text-primary">primary</span> : null}
                </li>
              ))}
            </ul>
          )}
        </AdminPanel>
        <AdminPanel>
          <h2 className="text-lg font-semibold text-gray-900">Payment methods (masked)</h2>
          {(data.payment_methods ?? []).length === 0 ? (
            <p className="mt-2 text-sm text-gray-500">None on file.</p>
          ) : (
            <ul className="mt-3 space-y-2 text-sm">
              {(data.payment_methods ?? []).map((pm) => (
                <li key={str(pm.id)} className="rounded border border-gray-100 px-3 py-2">
                  <span className="font-medium">{str(pm.type)}</span> · {str(pm.provider)}
                  {pm.last_four != null ? (
                    <span className="text-gray-600"> · •••• {str(pm.last_four)}</span>
                  ) : null}
                  {pm.card_brand ? <span className="text-gray-600"> ({str(pm.card_brand)})</span> : null}
                  {pm.is_default ? <span className="ml-2 text-xs text-primary">default</span> : null}
                  {pm.is_active === false ? <span className="ml-2 text-xs text-amber-800">inactive</span> : null}
                </li>
              ))}
            </ul>
          )}
        </AdminPanel>
      </div>

      {/* Wallet Top-Up */}
      <AdminPanel>
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold text-gray-900">Wallet top-up</h2>
          <button
            type="button"
            className="rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-sm font-medium hover:bg-gray-50"
            onClick={() => setShowTopUp((v) => !v)}
          >
            {showTopUp ? "Cancel" : "Top Up Wallet"}
          </button>
        </div>
        {showTopUp && (
          <div className="mt-4 space-y-3">
            <div className="flex gap-3">
              <div className="flex-1">
                <label className="block text-sm text-gray-700">Amount (R)</label>
                <input
                  type="number"
                  min="0.01"
                  step="0.01"
                  value={topUpAmount}
                  onChange={(e) => setTopUpAmount(e.target.value)}
                  placeholder="e.g. 100.00"
                  className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
                />
              </div>
              <div className="flex-1">
                <label className="block text-sm text-gray-700">Reason</label>
                <input
                  type="text"
                  value={topUpReason}
                  onChange={(e) => setTopUpReason(e.target.value)}
                  placeholder="e.g. Goodwill credit, refund"
                  className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
                />
              </div>
            </div>
            <button
              type="button"
              className="rounded-lg bg-gray-900 px-4 py-2 text-sm text-white disabled:opacity-50"
              disabled={walletTopUp.isPending || !topUpAmount || parseFloat(topUpAmount) <= 0}
              onClick={() => {
                const amount = parseFloat(topUpAmount);
                if (!isNaN(amount) && amount > 0) {
                  walletTopUp.mutate({ amount, reason: topUpReason.trim() || "Admin top-up" });
                }
              }}
            >
              {walletTopUp.isPending ? "Processing…" : "Credit Wallet"}
            </button>
            {walletTopUp.isSuccess && (
              <p className="text-sm text-green-700">✓ Wallet credited successfully.</p>
            )}
            {walletTopUp.error && (
              <p className="text-sm text-red-600">{walletTopUp.error.message}</p>
            )}
          </div>
        )}
      </AdminPanel>

      {/* Loyalty points (API: balance + transactions) */}
      <AdminPanel>
        <h2 className="text-lg font-semibold text-gray-900">Loyalty points</h2>
        <p className="mt-1 text-sm text-gray-600">Balance and recent ledger rows from the loyalty service.</p>
        {loyaltyQ.isLoading ? (
          <p className="mt-2 text-sm text-gray-400">Loading…</p>
        ) : loyaltyQ.error ? (
          <p className="mt-2 text-sm text-red-600">{loyaltyQ.error.message}</p>
        ) : loyaltyQ.data ? (
          <div className="mt-4 space-y-4">
            <div className="rounded-lg border border-gray-100 bg-gray-50 p-4">
              <div className="text-xs font-medium uppercase tracking-wide text-gray-500">Balance (points)</div>
              <div className="mt-1 text-2xl font-semibold tabular-nums text-gray-900">
                {String(loyaltyQ.data.balance ?? loyaltyQ.data.points ?? 0)}
              </div>
            </div>
            {Array.isArray(loyaltyQ.data.transactions) && loyaltyQ.data.transactions.length > 0 ? (
              <AdminDataTable className="mt-2">
                <AdminTableHead>
                  <tr>
                    <AdminTh>When</AdminTh>
                    <AdminTh>Type</AdminTh>
                    <AdminTh className="text-right">Points</AdminTh>
                    <AdminTh>Reference</AdminTh>
                    <AdminTh>Description</AdminTh>
                  </tr>
                </AdminTableHead>
                <AdminTableBody>
                  {(loyaltyQ.data.transactions as Record<string, unknown>[]).map((row) => (
                    <tr key={str(row.id)}>
                      <AdminTd>
                        {row.created_at ? new Date(String(row.created_at)).toLocaleString() : "—"}
                      </AdminTd>
                      <AdminTd className="capitalize">{str(row.transaction_type)}</AdminTd>
                      <AdminTd className="text-right tabular-nums">{str(row.points)}</AdminTd>
                      <AdminTd className="font-mono text-xs">
                        {row.reference_type ? `${str(row.reference_type)} ` : ""}
                        {row.reference_id ? String(row.reference_id).slice(0, 10) : "—"}
                      </AdminTd>
                      <AdminTd className="max-w-[240px] truncate">
                        <span title={str(row.description)}>{str(row.description) || "—"}</span>
                      </AdminTd>
                    </tr>
                  ))}
                </AdminTableBody>
              </AdminDataTable>
            ) : (
              <p className="text-sm text-gray-500">No loyalty transactions yet.</p>
            )}
          </div>
        ) : (
          <p className="mt-2 text-sm text-gray-500">No loyalty data available.</p>
        )}
      </AdminPanel>

      <AdminPanel>
        <h2 className="text-lg font-semibold text-gray-900">Support tickets</h2>
        {(data.support_tickets ?? []).length === 0 ? (
          <p className="mt-2 text-sm text-gray-500">No tickets for this user in this tenant context.</p>
        ) : (
          <AdminDataTable className="mt-4">
            <AdminTableHead>
              <tr>
                <AdminTh>Ticket</AdminTh>
                <AdminTh>Subject</AdminTh>
                <AdminTh>Status</AdminTh>
                <AdminTh>Created</AdminTh>
              </tr>
            </AdminTableHead>
            <AdminTableBody>
              {(data.support_tickets ?? []).map((t) => (
                <tr key={str(t.id)}>
                  <AdminTd>
                    <Link
                      className="font-mono text-xs text-primary underline"
                      to={adminSpaTo(`/admin/support-tickets/${encodeURIComponent(str(t.id))}`)}
                    >
                      {str(t.ticket_number)}
                    </Link>
                  </AdminTd>
                  <AdminTd>{str(t.subject)}</AdminTd>
                  <AdminTd>{str(t.status)}</AdminTd>
                  <AdminTd>
                    {t.created_at ? new Date(String(t.created_at)).toLocaleString() : "—"}
                  </AdminTd>
                </tr>
              ))}
            </AdminTableBody>
          </AdminDataTable>
        )}
      </AdminPanel>

      {role === "customer" ? (
        <AdminPanel>
          <h2 className="text-lg font-semibold text-gray-900">Recent product orders</h2>
          <p className="mt-1 text-sm text-gray-600">
            <Link className="font-medium text-primary underline" to={adminSpaTo("/admin/ecommerce/orders")}>
              Open all orders
            </Link>
          </p>
          {(data.recent_product_orders ?? []).length === 0 ? (
            <p className="mt-2 text-sm text-gray-500">No product orders in this tenant.</p>
          ) : (
            <AdminDataTable className="mt-4">
              <AdminTableHead>
                <tr>
                  <AdminTh>Order</AdminTh>
                  <AdminTh>Provider</AdminTh>
                  <AdminTh>Status</AdminTh>
                  <AdminTh>Payment</AdminTh>
                  <AdminTh>Total</AdminTh>
                </tr>
              </AdminTableHead>
              <AdminTableBody>
                {(data.recent_product_orders ?? []).map((o) => {
                  const oid = str(o.id);
                  const prov = o.provider as { business_name?: string } | undefined;
                  return (
                    <tr key={oid}>
                      <AdminTd>
                        <Link
                          className="font-mono text-xs text-primary underline"
                          to={adminSpaTo(`/admin/ecommerce/orders/${encodeURIComponent(oid)}`)}
                        >
                          {str(o.order_number ?? oid)}
                        </Link>
                      </AdminTd>
                      <AdminTd>{prov?.business_name ?? "—"}</AdminTd>
                      <AdminTd>{str(o.status)}</AdminTd>
                      <AdminTd>{str(o.payment_status)}</AdminTd>
                      <AdminTd className="tabular-nums">{Math.max(0, subtractMoney(Number(o.total_amount ?? 0), Math.max(0, Number(o.refunded_amount ?? 0)))).toFixed(2)}</AdminTd>
                    </tr>
                  );
                })}
              </AdminTableBody>
            </AdminDataTable>
          )}
        </AdminPanel>
      ) : null}

      <AdminPanel>
        <h2 className="text-lg font-semibold text-gray-900">Notification preferences</h2>
        <div className="mt-4 flex flex-col gap-3 text-sm">
          {(
            [
              ["email_notifications_enabled", "Email"],
              ["sms_notifications_enabled", "SMS"],
              ["push_notifications_enabled", "Push"],
            ] as const
          ).map(([key, label]) => (
            <label key={key} className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={bool(data[key])}
                disabled={patch.isPending}
                onChange={(e) =>
                  void patch.mutateAsync({
                    [key]: e.target.checked,
                  })
                }
              />
              {label}
            </label>
          ))}
        </div>
        <div className="mt-6 border-t border-gray-200 pt-4">
          <h3 className="text-sm font-semibold text-gray-900">WhatsApp</h3>
          <dl className="mt-3 grid gap-2 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-gray-500">STOP (opted out)</dt>
              <dd className={whatsappOptedOutAt ? "font-medium text-red-700" : "text-green-700"}>
                {whatsappOptedOutAt
                  ? new Date(String(whatsappOptedOutAt)).toLocaleString()
                  : "Not opted out"}
              </dd>
            </div>
            <div>
              <dt className="text-gray-500">WhatsApp opt-in</dt>
              <dd>
                {data.whatsapp?.opt_in_at
                  ? new Date(String(data.whatsapp.opt_in_at)).toLocaleString()
                  : "—"}
              </dd>
            </div>
            {whatsappSharedPhoneCount > 1 ? (
              <div className="sm:col-span-2">
                <dt className="text-gray-500">Shared phone</dt>
                <dd className="text-amber-800">
                  {whatsappSharedPhoneCount} accounts use this phone — inbound reminder buttons must match
                  the booking customer.
                </dd>
              </div>
            ) : null}
          </dl>
          {whatsappOptedOutAt ? (
            <div className="mt-4 space-y-2">
              <p className="text-xs text-gray-600">
                Clearing STOP does not turn marketing WhatsApp back on; it only removes the user-level block
                from replying STOP. Requires a support reason (audit logged).
              </p>
              <textarea
                className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm"
                rows={2}
                placeholder="Support reason (required)"
                value={whatsappClearReason}
                onChange={(e) => setWhatsappClearReason(e.target.value)}
              />
              <button
                type="button"
                className={adminToolbarButtonClass(clearWhatsappStop.isPending)}
                disabled={clearWhatsappStop.isPending || whatsappClearReason.trim().length < 3}
                onClick={() => {
                  const reason = whatsappClearReason.trim();
                  requestConfirm({
                    title: "Clear WhatsApp STOP",
                    consequence: `Remove STOP for ${str(data.full_name) || str(data.email)}? They may receive transactional WhatsApp again.`,
                    confirmLabel: "Clear STOP",
                    onConfirm: async () => {
                      await clearWhatsappStop.mutateAsync(reason);
                    },
                  });
                }}
              >
                Clear WhatsApp STOP
              </button>
            </div>
          ) : null}
        </div>
      </AdminPanel>

      <AdminPanel>
        <h2 className="text-lg font-semibold text-gray-900">Account controls</h2>
        {isSuspended ? (
          <div className="mt-4 space-y-3">
            <p className="text-sm text-gray-600">
              Suspended{data.deactivation_reason ? `: ${str(data.deactivation_reason)}` : ""}
            </p>
            <button
              type="button"
              className={adminToolbarButtonClass(patch.isPending)}
              disabled={patch.isPending}
              onClick={() => {
                requestConfirm({
                  title: "Reactivate account",
                  consequence: `Reactivate ${str(data.full_name) || str(data.email)}? They will regain access immediately.`,
                  confirmLabel: "Reactivate",
                  onConfirm: async () => {
                    await patch.mutateAsync({ deactivated_at: null, deactivation_reason: null });
                  },
                });
              }}
            >
              Reactivate account
            </button>
          </div>
        ) : (
          <div className="mt-4 space-y-3">
            <label className="block text-sm text-gray-700">Reason (optional)</label>
            <input
              className="w-full max-w-md rounded-lg border border-gray-300 px-3 py-2 text-sm"
              value={suspendReason}
              onChange={(e) => setSuspendReason(e.target.value)}
              placeholder="Suspension reason"
            />
            <button
              type="button"
              className={adminToolbarButtonClass(patch.isPending)}
              disabled={patch.isPending}
              onClick={() => {
                const label = str(data.full_name) || str(data.email);
                requestConfirm({
                  title: "Suspend account",
                  consequence: `Suspend ${label}? They will lose access immediately.`,
                  variant: "danger",
                  confirmLabel: "Suspend account",
                  preview: suspendReason.trim() ? (
                    <p>
                      <span className="font-medium text-gray-700">Reason: </span>
                      {suspendReason.trim()}
                    </p>
                  ) : undefined,
                  onConfirm: async () => {
                    await patch.mutateAsync({
                      deactivated_at: new Date().toISOString(),
                      deactivation_reason: suspendReason.trim() || null,
                    });
                  },
                });
              }}
            >
              Suspend account
            </button>
          </div>
        )}
      </AdminPanel>

      <ConfirmDialog />
    </div>
  );
}
