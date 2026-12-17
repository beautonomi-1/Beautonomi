import { describe, expect, it } from "vitest";
import { resolveSafetyReportSubject } from "../resolve-safety-report-subject";

const BOOKING = "6f1c2a3b-0000-4000-8000-000000000001";
const CONVERSATION = "6f1c2a3b-0000-4000-8000-000000000002";
const CUSTOMER = "6f1c2a3b-0000-4000-8000-000000000010";
const OWNER = "6f1c2a3b-0000-4000-8000-000000000011";
const PROVIDER = "6f1c2a3b-0000-4000-8000-000000000020";

function table(rows: Record<string, unknown>[]) {
  const api = {
    select() {
      return api;
    },
    eq(col: string, val: unknown) {
      return table(rows.filter((row) => row[col] === val));
    },
    maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
  };
  return api;
}

function supabase(tables: Record<string, Record<string, unknown>[]>) {
  return {
    from(name: string) {
      return table(tables[name] ?? []);
    },
  };
}

describe("resolveSafetyReportSubject", () => {
  const db = supabase({
    bookings: [
      {
        id: BOOKING,
        customer_id: CUSTOMER,
        provider_id: PROVIDER,
        tenant_id: "tenant-1",
        booking_number: "BN-14",
        scheduled_at: "2026-12-12T10:00:00.000Z",
        booking_services: [{ offering: { title: "Braids" } }],
      },
    ],
    providers: [
      { id: PROVIDER, user_id: OWNER, business_name: "Glow Studio", tenant_id: "tenant-1" },
    ],
    users: [{ id: CUSTOMER, full_name: "Lerato Nkosi" }],
    conversations: [
      {
        id: CONVERSATION,
        customer_id: CUSTOMER,
        provider_id: PROVIDER,
        booking_id: BOOKING,
        last_message_preview: "Where are you?",
      },
    ],
    user_profiles: [{ handle: "glow", user_id: OWNER }],
  });

  it("attaches the salon owner when a customer reports a booking", async () => {
    const result = await resolveSafetyReportSubject(db as never, {
      reporterId: CUSTOMER,
      hasProviderAccess: async () => false,
      body: {
        identity_source: "booking",
        reason_code: "harassment",
        booking_id: BOOKING,
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.reportedUserId).toBe(OWNER);
    expect(result.value.subjectName).toBe("Glow Studio");
    expect(result.value.subjectDetail).toContain("Braids");
    expect(result.value.bookingId).toBe(BOOKING);
  });

  it("attaches the client when the salon reports the same booking", async () => {
    const result = await resolveSafetyReportSubject(db as never, {
      reporterId: OWNER,
      hasProviderAccess: async () => true,
      body: {
        identity_source: "booking",
        reason_code: "no_show_or_payment",
        booking_id: BOOKING,
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.reportedUserId).toBe(CUSTOMER);
    expect(result.value.subjectName).toBe("Lerato Nkosi");
  });

  it("rejects a booking the reporter is not part of", async () => {
    const result = await resolveSafetyReportSubject(db as never, {
      reporterId: "6f1c2a3b-0000-4000-8000-000000000099",
      hasProviderAccess: async () => false,
      body: {
        identity_source: "booking",
        reason_code: "scam",
        booking_id: BOOKING,
      },
    });
    expect(result).toMatchObject({ ok: false, status: 403 });
  });

  it("keeps a name-only report unmatched", async () => {
    const result = await resolveSafetyReportSubject(db as never, {
      reporterId: CUSTOMER,
      hasProviderAccess: async () => false,
      body: {
        identity_source: "name_only",
        reason_code: "threats",
        subject_name: "Someone at the market",
        subject_detail: "Saturday outside Glow Studio",
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.reportedUserId).toBeNull();
    expect(result.value.identitySource).toBe("name_only");
  });

  it("still accepts a legacy handle for older apps", async () => {
    const result = await resolveSafetyReportSubject(db as never, {
      reporterId: CUSTOMER,
      hasProviderAccess: async () => false,
      body: { reported_handle: "@Glow" },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.reportedUserId).toBe(OWNER);
    expect(result.value.identitySource).toBeNull();
  });

  it("asks for a name when the salon has no account", async () => {
    const unowned = supabase({
      bookings: [{ id: BOOKING, customer_id: CUSTOMER, provider_id: PROVIDER, tenant_id: "tenant-1" }],
      providers: [{ id: PROVIDER, user_id: null, business_name: "Glow Studio" }],
    });
    const result = await resolveSafetyReportSubject(unowned as never, {
      reporterId: CUSTOMER,
      hasProviderAccess: async () => false,
      body: { identity_source: "booking", reason_code: "harassment", booking_id: BOOKING },
    });
    expect(result).toMatchObject({ ok: false, status: 400 });
    if (result.ok) return;
    expect(result.message).toContain("name");
  });

  it("does not call a database failure a missing booking", async () => {
    const broken = {
      from() {
        return {
          select() {
            return this;
          },
          eq() {
            return this;
          },
          maybeSingle: async () => ({ data: null, error: { message: "column missing" } }),
        };
      },
    };
    const result = await resolveSafetyReportSubject(broken as never, {
      reporterId: CUSTOMER,
      hasProviderAccess: async () => false,
      body: { identity_source: "booking", reason_code: "harassment", booking_id: BOOKING },
    });
    expect(result).toMatchObject({ ok: false, status: 500 });
  });

  it("uses the other person on a message thread", async () => {
    const result = await resolveSafetyReportSubject(db as never, {
      reporterId: CUSTOMER,
      hasProviderAccess: async () => false,
      body: {
        identity_source: "conversation",
        reason_code: "scam",
        conversation_id: CONVERSATION,
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.reportedUserId).toBe(OWNER);
    expect(result.value.conversationId).toBe(CONVERSATION);
    expect(result.value.bookingId).toBe(BOOKING);
    expect(result.value.subjectDetail).toBe("Where are you?");
  });
});
