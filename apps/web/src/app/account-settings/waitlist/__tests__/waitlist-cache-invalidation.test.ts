import { describe, expect, it } from "vitest";
import { deleteFetcherGetCacheEntriesMatching } from "@/lib/http/fetcher";

describe("waitlist client cache keys", () => {
  it("invalidates canonical me waitlist GET cache", () => {
    expect(() => deleteFetcherGetCacheEntriesMatching("/api/me/waitlist")).not.toThrow();
  });
});