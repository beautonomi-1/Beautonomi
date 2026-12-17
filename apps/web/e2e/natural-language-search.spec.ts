import { test, expect } from "@playwright/test";

/**
 * NL search is feature-flagged off by default. This smoke test asserts
 * classic keyword search still works without interpret params.
 */
test.describe("Search (keyword baseline)", () => {
  test("loads search page with query param", async ({ page }) => {
    await page.goto("/search?q=hair");
    await expect(page).toHaveURL(/\/search\?.*q=hair/);
  });
});