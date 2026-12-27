import { test, expect, type Page } from "@playwright/test";
import { seedCookieConsent } from "./_consent";

/**
 * Returning from a cancelled hosted checkout.
 *
 * The hold, provider and payment APIs are stubbed, so this checks what the browser
 * does with those responses. It does not need a seeded provider or a gateway.
 */
const HOLD_ID = "11111111-1111-4111-8111-111111111111";
const BOOKING_ID = "22222222-2222-4222-8222-222222222222";
const SLUG = "e2e-resume-salon";
const CHECKOUT_URL = `/booking?slug=${SLUG}&hold_id=${HOLD_ID}&step=pay`;
const DAY = 86_400_000;

const baseHold = {
  hold_id: HOLD_ID,
  provider_id: "33333333-3333-4333-8333-333333333333",
  provider_slug: SLUG,
  provider_timezone: "Africa/Johannesburg",
  booking_services_snapshot: [
    {
      offering_id: "44444444-4444-4444-8444-444444444444",
      service_name: "Knotless braids",
      duration_minutes: 90,
      price: 450,
      currency: "ZAR",
      staff_id: "55555555-5555-4555-8555-555555555555",
    },
  ],
  start_at: new Date(Date.now() + 3 * DAY).toISOString(),
  end_at: new Date(Date.now() + 3 * DAY + 5_400_000).toISOString(),
  location_type: "at_salon",
  location_id: "66666666-6666-4666-8666-666666666666",
  payment_paystack: true,
  tips_enabled: false,
};

const unpaidHold = {
  ...baseHold,
  hold_status: "consumed",
  expires_at: new Date(Date.now() - 3_600_000).toISOString(),
  booking_id: BOOKING_ID,
  checkout_resumable: true,
  resume: {
    booking_id: BOOKING_ID,
    booking_number: "B-1",
    currency: "ZAR",
    services: [
      {
        offering_id: "44444444-4444-4444-8444-444444444444",
        title: "Knotless braids",
        staff_id: null,
        staff_name: "Thandi",
        guest_name: null,
        duration_minutes: 90,
        price: 450,
      },
    ],
    addons: [
      { id: "77777777-7777-4777-8777-777777777777", title: "Hair wash", quantity: 1, price: 80, duration_minutes: 15 },
    ],
    products: [],
    group: null,
    special_requests: null,
    house_call_instructions: null,
    payment_option: "full",
    totals: {
      travel_fee: 0,
      service_fee: 0,
      tax: 0,
      tax_inclusive: true,
      tip: 0,
      discount: 0,
      total: 530,
      wallet_applied: 0,
      gift_card_applied: 0,
      reschedule_credit_applied: 0,
      amount_due_now: 530,
      remaining_later: 0,
    },
  },
};

const activeHold = {
  ...baseHold,
  hold_status: "active",
  expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
  server_now: new Date().toISOString(),
};

type Reply = { status?: number; body: unknown };

async function stubApi(page: Page, getHold: () => Reply, abandonAction = "released") {
  const calls = { resume: 0, release: 0, abandon: 0 };
  const json = (body: unknown, status = 200) => ({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });

  await page.route("**/api/public/providers/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith(`/providers/${SLUG}`)) {
      return route.fulfill(
        json({
          data: {
            id: baseHold.provider_id,
            slug: SLUG,
            business_name: "Resume Salon",
            timezone: "Africa/Johannesburg",
            online_booking_enabled: true,
          },
        }),
      );
    }
    return route.fulfill(json({ data: [] }));
  });
  await page.route("**/api/public/booking-holds/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/resume-checkout")) {
      calls.resume += 1;
      return route.fulfill(json({ data: { booking_id: BOOKING_ID, payment_url: "https://pay.example.test/session" } }));
    }
    if (path.endsWith("/abandon-checkout")) {
      calls.abandon += 1;
      return route.fulfill(json({ data: { action: abandonAction, booking_id: BOOKING_ID } }));
    }
    if (path.endsWith("/release")) {
      calls.release += 1;
      return route.fulfill(json({ data: { ok: true } }));
    }
    const { status = 200, body } = getHold();
    return route.fulfill(json(body, status));
  });
  await page.route("https://pay.example.test/**", (route) =>
    route.fulfill({ status: 200, contentType: "text/html", body: "<h1>Hosted payment page</h1>" }),
  );
  return calls;
}

const review = (page: Page) => page.getByTestId("unpaid-checkout-review");
const payAgain = (page: Page) => review(page).getByRole("button", { name: /^Pay .*530/ });

test.describe("return from a cancelled checkout", () => {
  test.beforeEach(async ({ page }) => {
    await seedCookieConsent(page);
  });

  test("shows the booked services and amount, and pays again", async ({ page }) => {
    const calls = await stubApi(page, () => ({ body: { data: unpaidHold } }));
    await page.goto(CHECKOUT_URL);

    await expect(review(page)).toContainText("Knotless braids");
    await expect(review(page)).toContainText("Hair wash");
    await expect(page.getByTestId("booking-continue")).toHaveCount(0);
    await payAgain(page).click();
    await expect(page.getByRole("heading", { name: "Hosted payment page" })).toBeVisible();
    expect(calls.resume).toBe(1);

    // Cancelling the second attempt with browser Back lands on the same review.
    await page.goBack();
    await expect(payAgain(page)).toBeEnabled();
  });

  test("still works after browser storage is cleared", async ({ page }) => {
    await stubApi(page, () => ({ body: { data: unpaidHold } }));
    await page.goto(CHECKOUT_URL);
    await expect(payAgain(page)).toBeVisible();
    await page.evaluate(() => {
      window.localStorage.clear();
      window.sessionStorage.clear();
    });
    await page.reload();
    await expect(review(page)).toContainText("Knotless braids");
    await expect(payAgain(page)).toBeVisible();
  });

  test("Back, Close and Start over ask before leaving the unpaid booking", async ({ page }) => {
    const calls = await stubApi(page, () => ({ body: { data: unpaidHold } }));
    await page.goto(CHECKOUT_URL);
    await expect(review(page)).toBeVisible();

    for (const name of ["Go back", "Close", "Start over"]) {
      const button = page.getByRole("button", { name, exact: true });
      // The local Next.js insights badge covers Close. Invoke the handler directly.
      await button.evaluate((el: HTMLButtonElement) => el.click());
      const dialog = page.getByRole("alertdialog");
      await expect(dialog).toBeVisible();
      await dialog.getByRole("button", { name: "Stay here" }).click();
      await expect(dialog).toBeHidden();
    }
    await expect(review(page)).toBeVisible();
    expect(calls).toEqual({ resume: 0, release: 0, abandon: 0 });
  });

  test("cancelling the booking opens the calendar and forgets the hold", async ({ page }) => {
    await stubApi(page, () => ({ body: { data: unpaidHold } }));
    await page.goto(CHECKOUT_URL);
    await review(page).getByRole("button", { name: "Change or cancel" }).click();
    await page.getByRole("button", { name: "Cancel booking and change it" }).click();

    await expect(review(page)).toHaveCount(0);
    await expect(page).not.toHaveURL(/hold_id=/);
    await expect(page.getByTestId("booking-continue")).toBeVisible();
    await expect(page.getByTestId("calendar-day").first()).toBeVisible();
  });

  test("a payment still being processed keeps the booking", async ({ page }) => {
    await stubApi(page, () => ({ body: { data: unpaidHold } }), "in_progress");
    await page.goto(CHECKOUT_URL);
    await review(page).getByRole("button", { name: "Change or cancel" }).click();
    await page.getByRole("button", { name: "Cancel booking and change it" }).click();
    await expect(review(page).getByRole("alert")).toContainText("still being processed");
    await expect(payAgain(page)).toBeEnabled();
  });

  test("declining Start over keeps an active hold", async ({ page }) => {
    const calls = await stubApi(page, () => ({ body: { data: activeHold } }));
    page.on("dialog", (dialog) => void dialog.dismiss());
    await page.goto(CHECKOUT_URL);
    await expect(page.getByText("Knotless braids").first()).toBeVisible();
    await page.getByRole("button", { name: /start over/i }).click();
    await expect(page.getByText("Knotless braids").first()).toBeVisible();
    expect(calls.release).toBe(0);
  });

  test("an ended hold offers a way out that does not loop", async ({ page }) => {
    await stubApi(page, () => ({
      status: 410,
      body: { data: null, error: { code: "HOLD_INACTIVE", message: "This slot is no longer available." } },
    }));
    await page.goto(CHECKOUT_URL);
    await expect(page.getByText("This slot is no longer available.")).toBeVisible();
    await page.getByRole("button", { name: "Choose another time" }).click();
    await expect(page.getByText("This slot is no longer available.")).toHaveCount(0);
    await expect(page).not.toHaveURL(/hold_id=/);
  });

  test("a load failure can be retried", async ({ page }) => {
    let fail = true;
    await stubApi(page, () =>
      fail
        ? { status: 400, body: { data: null, error: { code: "FAILED", message: "Failed" } } }
        : { body: { data: unpaidHold } },
    );
    await page.goto(CHECKOUT_URL);
    const retry = page.getByRole("button", { name: /retry|try again/i });
    await expect(retry).toBeVisible();
    fail = false;
    await retry.click();
    await expect(payAgain(page)).toBeVisible();
  });

  test("signed out: the sign-in prompt can be reopened", async ({ page }) => {
    await stubApi(page, () => ({
      status: 401,
      body: { data: null, error: { code: "AUTH_REQUIRED", message: "Please sign in to continue this payment" } },
    }));
    await page.goto(CHECKOUT_URL);
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toBeHidden();
    await page.getByRole("button", { name: "Sign in to Continue" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
  });
});
