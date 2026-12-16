import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("waitlist notify", () => {
  it("does not write a column that is not on waitlist_entries", () => {
    const src = readFileSync(
      resolve(process.cwd(), "src/app/api/provider/waitlist/[id]/notify/route.ts"),
      "utf8",
    );
    expect(src).not.toContain("notified_at");
    expect(src).not.toContain("user_id");
    expect(src).toContain('status: "contacted"');
    expect(src).toContain('entry.status === "booked"');
  });
});
