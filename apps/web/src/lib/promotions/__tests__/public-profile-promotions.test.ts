import { describe, expect, it } from "vitest";
import { mapPublicProfilePromotions } from "../public-profile-promotions";

describe("mapPublicProfilePromotions", () => {
  it("shows a current code checkout can still apply", () => {
    const rows = mapPublicProfilePromotions(
      [
        {
          code: "SUMMER20",
          name: "SUMMER20",
          description: "Summer Sale",
          type: "percentage",
          value: 20,
          is_active: true,
          valid_from: "2020-01-01T00:00:00.000Z",
          valid_until: "2099-01-01T00:00:00.000Z",
          usage_limit: 100,
          usage_count: 3,
        },
      ],
      "ZAR",
    );
    expect(rows).toEqual([
      {
        code: "SUMMER20",
        title: "SUMMER20",
        description: "Summer Sale",
        savings_label: "20% off",
      },
    ]);
  });

  it("hides a code that has used up its limit", () => {
    const rows = mapPublicProfilePromotions(
      [
        {
          code: "SUMMER20",
          type: "percentage",
          value: 20,
          is_active: true,
          valid_from: "2020-01-01T00:00:00.000Z",
          valid_until: "2099-01-01T00:00:00.000Z",
          usage_limit: 2,
          usage_count: 2,
        },
      ],
      "ZAR",
    );
    expect(rows).toEqual([]);
  });

  it("hides a code whose window has ended", () => {
    const rows = mapPublicProfilePromotions(
      [
        {
          code: "OLD",
          type: "percentage",
          value: 10,
          is_active: true,
          valid_from: "2020-01-01T00:00:00.000Z",
          valid_until: "2020-02-01T00:00:00.000Z",
          usage_count: 0,
        },
      ],
      "ZAR",
    );
    expect(rows).toEqual([]);
  });
});
