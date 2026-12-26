import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const afterCallbacks: Array<() => unknown> = [];
const mockHandleWebhook = vi.fn();
const mockVerifySignature = vi.fn();

vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return {
    ...actual,
    after: (callback: () => unknown) => {
      afterCallbacks.push(callback);
    },
  };
});

vi.mock("@/lib/identity-verification/provider/didit-provider", () => ({
  verifyDiditWebhookSignature: (...args: unknown[]) => mockVerifySignature(...args),
}));

vi.mock("@/lib/identity-verification/identity-verification-service", () => ({
  handleVerificationWebhook: (...args: unknown[]) => mockHandleWebhook(...args),
}));

import { POST } from "../route";

function webhookRequest() {
  return new NextRequest("http://localhost/api/webhooks/didit", {
    method: "POST",
    body: JSON.stringify({
      event_id: "evt-1",
      webhook_type: "status.updated",
      session_id: "didit-1",
      status: "Approved",
    }),
  });
}

describe("POST /api/webhooks/didit", () => {
  beforeEach(() => {
    afterCallbacks.length = 0;
    vi.clearAllMocks();
    mockVerifySignature.mockReturnValue({ ok: true, variant: "v2" });
  });

  it("gives after() a promise that stays pending until processing finishes", async () => {
    let finish: () => void = () => undefined;
    mockHandleWebhook.mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );

    const res = await POST(webhookRequest());
    expect(res.status).toBe(200);
    expect(afterCallbacks).toHaveLength(1);

    let settled = false;
    const work = Promise.resolve(afterCallbacks[0]()).then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockHandleWebhook).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);

    finish();
    await work;
    expect(settled).toBe(true);
  });

  it("does not reject when processing fails", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mockHandleWebhook.mockRejectedValue(new Error("db down"));
    await POST(webhookRequest());
    await expect(Promise.resolve(afterCallbacks[0]())).resolves.toBeUndefined();
    expect(errorLog).toHaveBeenCalled();
    errorLog.mockRestore();
  });

  it("rejects a bad signature with 401 and schedules nothing", async () => {
    const warnLog = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mockVerifySignature.mockReturnValue({ ok: false, diagnostics: { reason: "mismatch" } });
    const res = await POST(webhookRequest());
    expect(res.status).toBe(401);
    expect(afterCallbacks).toHaveLength(0);
    warnLog.mockRestore();
  });
});
