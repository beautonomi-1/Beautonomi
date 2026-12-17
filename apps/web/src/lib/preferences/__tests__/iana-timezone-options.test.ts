import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { GET as getPreferenceOptions } from "@/app/api/public/preference-options/route";
import {
  formatUtcOffset,
  ianaTimezonePreferenceOptions,
  isSelectableIanaTimeZone,
} from "../iana-timezone-options";

describe("iana timezone preference options", () => {
  const summer = new Date("2026-12-17T12:00:00.000Z");

  it("lists Johannesburg first and never offers offset codes", () => {
    const rows = ianaTimezonePreferenceOptions(summer);
    expect(rows[0]?.code).toBe("Africa/Johannesburg");
    expect(rows[0]?.name).toContain("Johannesburg");
    expect(rows[0]?.name).toContain("South Africa");
    expect(rows[0]?.name).toContain("UTC+02:00");
    expect(rows.some((row) => row.code.startsWith("GMT"))).toBe(false);
    expect(rows.some((row) => row.name.includes("Eastern European"))).toBe(false);
  });

  it("uses the zone's own daylight-saving rules", () => {
    expect(formatUtcOffset("Africa/Johannesburg", summer)).toBe("UTC+02:00");
    expect(formatUtcOffset("Europe/Paris", summer)).toBe("UTC+01:00");
    expect(formatUtcOffset("America/New_York", summer)).toBe("UTC-05:00");
    expect(formatUtcOffset("Asia/Kolkata", summer)).toBe("UTC+05:30");
  });

  it("serves city zones from the public timezone endpoint", async () => {
    const res = await getPreferenceOptions(
      new NextRequest("http://localhost/api/public/preference-options?type=timezone"),
    );
    const body = await res.json();
    const codes = (body.data as Array<{ code: string; name: string }>).map((row) => row.code);
    expect(codes[0]).toBe("Africa/Johannesburg");
    expect(codes).not.toContain("GMT+2");
    expect(body.data[0].name).toContain("UTC+02:00");
    expect(body.data.every((row: { type: string }) => row.type === "timezone")).toBe(true);
  });

  it("accepts city zones and rejects offset strings", () => {
    expect(isSelectableIanaTimeZone("Africa/Johannesburg")).toBe(true);
    expect(isSelectableIanaTimeZone("UTC")).toBe(true);
    expect(isSelectableIanaTimeZone("GMT+2")).toBe(false);
    expect(isSelectableIanaTimeZone("Etc/GMT-2")).toBe(false);
    expect(isSelectableIanaTimeZone("")).toBe(false);
  });
});
