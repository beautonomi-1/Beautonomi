/**
 * A Didit decision can arrive by webhook, by reconcile, or both. Whichever lands
 * first must run the notifications, and the other must not repeat them.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
const db: Record<string, Row[]> = {};

/** Minimal in-memory stand-in for the query builder calls the service makes. */
function table(name: string) {
  const filters: Array<(row: Row) => boolean> = [];
  let patch: Row | null = null;
  const run = () => {
    const rows = (db[name] ??= []).filter((row) => filters.every((f) => f(row)));
    if (patch) rows.forEach((row) => Object.assign(row, patch));
    return rows.map((row) => ({ ...row }));
  };
  const builder = {
    select: () => builder,
    update: (next: Row) => {
      patch = next;
      return builder;
    },
    upsert: async (row: Row) => {
      (db[name] ??= []).push({ ...row });
      return { data: null, error: null };
    },
    eq: (column: string, value: unknown) => {
      filters.push((row) => row[column] === value);
      return builder;
    },
    neq: (column: string, value: unknown) => {
      filters.push((row) => row[column] !== value);
      return builder;
    },
    maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
    then: (resolve: (value: { data: Row[]; error: null }) => unknown) =>
      Promise.resolve({ data: run(), error: null }).then(resolve),
  };
  return builder;
}

const mockNotify = vi.fn(async (_params: unknown) => undefined);
const mockSyncProvider = vi.fn(async (..._args: unknown[]) => undefined);
const mockSlackReview = vi.fn();
const mockSlackRejected = vi.fn();
const mockFraud = vi.fn(async (_params: unknown) => undefined);
const mockDecision = vi.fn();

vi.mock("@/lib/supabase/admin", () => ({
  getSupabaseAdmin: () => ({ from: (name: string) => table(name) }),
}));
vi.mock("../provider/didit-provider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../provider/didit-provider")>()),
  getDiditDecision: (...args: unknown[]) => mockDecision(...args),
}));
vi.mock("@/lib/verification/notify-identity-verification-reviewed", () => ({
  notifyIdentityVerificationReviewed: (params: unknown) => mockNotify(params),
}));
vi.mock("@/lib/verification/sync-provider-verification", () => ({
  syncProviderVerificationStateFromDidit: (...args: unknown[]) => mockSyncProvider(...args),
}));
vi.mock("@/lib/integrations/slack/ops-triggers", () => ({
  slackNotifyVerificationNeedsReview: (params: unknown) => mockSlackReview(params),
  slackNotifyVerificationRejected: (params: unknown) => mockSlackRejected(params),
}));
vi.mock("@/lib/fraud/maybe-open-fraud-from-didit", () => ({
  maybeOpenFraudCaseFromDiditSession: (params: unknown) => mockFraud(params),
}));

import { handleVerificationWebhook, reconcileSession } from "../identity-verification-service";
import type { DiditWebhookPayload } from "../types";

function webhook(status: string, eventId: string, atMs = Date.now()) {
  const payload = {
    event_id: eventId,
    webhook_type: "status.updated",
    session_id: "didit-1",
    status,
    timestamp: Math.floor(atMs / 1000),
  } as unknown as DiditWebhookPayload;
  return handleVerificationWebhook(payload, Buffer.from("{}"), eventId, "v2");
}

const session = () => db.identity_verification_sessions[0];

describe("Didit decision side effects", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const key of Object.keys(db)) delete db[key];
    db.identity_verification_sessions = [
      {
        id: "s-1",
        provider_session_id: "didit-1",
        user_id: "user-1",
        provider_id: "prov-1",
        persona_type: "provider",
        session_kind: "user",
        tenant_id: "tenant-1",
        status: "in_progress",
        last_event_at: null,
      },
    ];
    db.provider_verification_status = [{ provider_id: "prov-1", status: "in_progress" }];
    db.users = [{ id: "user-1", identity_verified: false }];
  });

  it("notifies once when reconcile lands before the approval webhook", async () => {
    mockDecision.mockResolvedValue({ session_id: "didit-1", status: "Approved" });
    await reconcileSession("s-1", "didit-1");

    expect(session().status).toBe("approved");
    expect(session().completed_at).toBeTruthy();
    expect(mockNotify).toHaveBeenCalledTimes(1);
    expect(mockNotify).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user-1", outcome: "approved", isProvider: true }),
    );

    await webhook("Approved", "evt-1");
    expect(mockNotify).toHaveBeenCalledTimes(1);
  });

  it("sends the rejection alert, notification and fraud case once across both paths", async () => {
    mockDecision.mockResolvedValue({ session_id: "didit-1", status: "Declined" });
    await reconcileSession("s-1", "didit-1");
    await webhook("Declined", "evt-1", Date.now() + 5_000);

    expect(session().status).toBe("rejected");
    expect(mockNotify).toHaveBeenCalledTimes(1);
    expect(mockSlackRejected).toHaveBeenCalledTimes(1);
    expect(mockFraud).toHaveBeenCalledTimes(1);
  });

  it("notifies once when two reconciles overlap", async () => {
    mockDecision.mockResolvedValue({ session_id: "didit-1", status: "Approved" });
    await Promise.all([reconcileSession("s-1", "didit-1"), reconcileSession("s-1", "didit-1")]);
    expect(mockNotify).toHaveBeenCalledTimes(1);
  });

  it("flags a name mismatch found by reconcile", async () => {
    mockDecision.mockResolvedValue({
      session_id: "didit-1",
      status: "Approved",
      warnings: [{ risk: "NAME_MISMATCH", short_description: "Mismatch" }],
    });
    await reconcileSession("s-1", "didit-1");
    expect(session().name_mismatch_flag).toBe(true);
    expect(mockFraud).toHaveBeenCalledWith(expect.objectContaining({ outcome: "name_mismatch" }));
  });

  it("applies a webhook decided in the same second as a reconcile read", async () => {
    mockDecision.mockResolvedValue({ session_id: "didit-1", status: "In Review" });
    const now = Date.now();
    await reconcileSession("s-1", "didit-1");
    expect(session().status).toBe("pending_review");

    await webhook("Approved", "evt-1", now);
    expect(session().status).toBe("approved");
    expect(mockNotify).toHaveBeenCalledTimes(1);
  });

  it("ignores an older webhook that arrives after a rejection was reconciled", async () => {
    mockDecision.mockResolvedValue({ session_id: "didit-1", status: "Declined" });
    await reconcileSession("s-1", "didit-1");
    await webhook("In Progress", "evt-old", Date.now() - 30_000);
    expect(session().status).toBe("rejected");
  });

  it.each(["Not Started", "Abandoned", "Expired"])(
    "does not undo an existing approval when an open session reads %s",
    async (status) => {
      db.provider_verification_status[0].status = "approved";
      mockDecision.mockResolvedValue({ session_id: "didit-1", status });
      await reconcileSession("s-1", "didit-1");
      expect(mockSyncProvider).not.toHaveBeenCalled();
    },
  );

  it("still revokes the approval when the KYC credential expires", async () => {
    session().status = "approved";
    db.provider_verification_status[0].status = "approved";
    mockDecision.mockResolvedValue({ session_id: "didit-1", status: "Kyc Expired" });
    await reconcileSession("s-1", "didit-1");
    expect(session().status).toBe("expired");
    expect(mockSyncProvider).toHaveBeenCalledWith("prov-1", "expired", null, "s-1", {
      kycCredentialExpired: true,
    });
  });
});
