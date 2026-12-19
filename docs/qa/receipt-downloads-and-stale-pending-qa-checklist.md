# Receipt downloads + stale pending bookings — manual validation checklist

Use after the “World-class receipt downloads + stale pending bookings fix” change (platform-native PDF save/share on customer + provider apps, plus stale pending bookings surfacing and auto-expiry).

Automated coverage already in place (does not need manual re-verification):
- `apps/web/src/app/api/cron/expire-stale-pending-bookings/__tests__/route.test.ts`
- `apps/web/src/app/api/provider/nav-counts/__tests__/route.test.ts`
- `apps/provider/__tests__/lib/bookings-list-query.test.ts` (`§stale-pending` cases)

## Android — download (save to device)

- [ ] Provider app: Bookings → booking detail → "Download receipt". First time, OS folder picker appears (select Downloads); PDF saves and a "Saved" toast appears with an "Open" action.
- [ ] Tap "Open" — the PDF opens in a viewer app via the `content://` URI (no crash, no "no app found").
- [ ] Repeat the download on a second booking — no folder picker this time (persisted directory URI is reused), file saves straight away.
- [ ] Provider app: Invoices, Billing (Download button), Product orders, Group bookings, Billing history, Ads receipt, Terminal order receipt — each saves a correctly named PDF the same way.
- [ ] Customer app: Booking detail (both receipt buttons), Product order detail, Membership billing history — each saves to Downloads with the "Saved" toast + Open action.
- [ ] Deny the folder permission when prompted — a clear error alert appears (no silent failure, no crash).

## Android — share (explicit "Share" actions)

- [ ] Provider app → Billing → "Share Invoice" opens the native Android share sheet with a real PDF attachment (not a broken/empty file), correct filename, `application/pdf` mime type.
- [ ] Share to WhatsApp/Gmail/Drive from the sheet — recipient receives a valid, openable PDF.

## iOS — download (in-app preview)

- [ ] Provider app: Bookings → booking detail → "Download receipt" opens the full-screen in-app PDF preview (WebView) instead of the old share sheet.
- [ ] PDF renders correctly in the preview (pinch-zoom / scroll works).
- [ ] Header back button closes the preview and returns to the previous screen.
- [ ] Header "Share" button opens the native iOS share sheet from the preview; "Save to Files", "Print", and "Mail" all show a real PDF (verify UTI/mime is recognized — icon shows as PDF, not "unknown file").
- [ ] Repeat for: Invoices, Billing (Download), Product orders, Group bookings, Billing history, Ads receipt, Terminal order receipt (provider); Booking detail, Product order detail, Membership billing history (customer).
- [ ] AirDrop the PDF to another Apple device from the share sheet — file arrives as a valid, openable PDF.

## iOS — share (explicit "Share" actions)

- [ ] Provider app → Billing → "Share Invoice" opens the native share sheet directly (no preview screen) with correct PDF metadata.

## Booking statement v1 (money + PDF cache)

- [ ] Partially refunded booking (e.g. extra charge refunded): customer app Receipt tab shows **Partially refunded** (not “Paid in full”), extra charges, payments, refunds, and net paid.
- [ ] Customer PDF badge uses readable payment state; fee line reads **Booking protection**; stale cached PDFs refresh after a refund/charge change (cache key includes statement fingerprint).
- [ ] Google Calendar link keeps UTC `Z` and correct local time with `ctz`; device calendar save works on expo-calendar 57 (or shows friendly fallback).
- [ ] Provider login with Turnstile: missing site key shows configuration message (not raw Supabase captcha errors).

## Web (unchanged behavior — regression check only)

- [ ] Provider web + customer web: downloading a receipt/invoice still triggers a direct browser download (blob + anchor), no regression from this change.

## Error handling (both platforms)

- [ ] Force a 401 (expired session) on a receipt endpoint with no signed-url fallback configured (e.g. membership billing history) — user sees a clear "session expired" style alert, not a crash or silent no-op.
- [ ] Turn off network mid-download — clear "server error" / "check your connection" alert.

## Stale pending bookings — provider app

- [ ] Seed (or find) a `pending` booking scheduled more than 30 days in the past. Confirm it is **not** reachable via the Day view date strip alone (expected — strip is capped at ±30 days around the current anchor).
- [ ] Bookings tab shows a "needs-attention" banner ("N booking requests from past dates need your attention — Review") when `stale_pending_bookings > 0` for the **currently selected location** (banner should not appear for stale bookings at another branch).
- [ ] Tapping the banner switches to Overview mode, filters to **To review** (`pending` + `pending_payment`), widens date range to "All", sets stats to "All", clears search, and sorts oldest-first — the stale booking(s) now appear in the list.
- [ ] From that list, Confirm and Cancel actions on a stale booking work exactly as they do for a normal pending booking (via `BookingScheduleCard`).
- [ ] In Overview mode, tapping the "Pending" stat card also applies the To review filter + "All" date range and the list matches actionable pending rows.
- [ ] After confirming/cancelling all stale pending bookings, the banner disappears and `stale_pending_bookings` in nav-counts returns to 0 for that location.
- [ ] **Calendar date jump:** On Day view, tap the calendar control (shows selected date). Pick a date more than 30 days in the past that has bookings — the strip re-centers around that date and the day's schedule shows those appointments (including pending).
- [ ] **Deep link:** Open Bookings with `?date=YYYY-MM-DD` for a date outside the default ±30-day window — same behaviour as the calendar jump (strip re-anchors, day schedule loads).
- [ ] **Pending deep link:** Open Bookings with `?status=pending` or `?status=pending_payment` — Overview opens with To review (or matching status), date range "All", and past pending rows are visible.
- [ ] **Group booking pending mismatch:** Seed a `pending` child booking linked to a `group_booking_id` where the parent group was `confirmed` with null `location_id`. Before migration/backfill, `GET /api/provider/bookings/pending-audit` should report `group_parent_status_mismatch`. After deploy + migration `830`, the parent flips to `pending`, appears under Overview **To review**, and nav-counts no longer double-counts the hidden child row.
- [ ] **Overview metric tiles:** In Overview, every tile (Appointments, Pending, Confirmed, Active, Completed, Earned) is tappable. Pending/Confirmed/Active/Completed filter the list below; Appointments clears status filter; Earned opens Reports. The reconciliation line under the tiles should add up (e.g. `2 pending · 1 confirmed · 0 active · 8 completed · excludes 1 cancelled/no-show`).
- [ ] **Metrics/list range sync:** When the metrics strip is on "Week" but the list date chip is "All", a hint appears — tapping it aligns the list to Week and the filtered rows match the tile counts.

## Stale pending bookings — auto-expiry cron

- [ ] Manually trigger `GET /api/cron/expire-stale-pending-bookings` (with correct cron auth header) against a staging booking that is `status = 'pending'` and scheduled more than `STALE_PENDING_TTL_HOURS` (default 24h) in the past.
- [ ] Booking flips to `cancelled`, `cancelled_by` is `null` (system-initiated), `cancellation_fee` is `0`.
- [ ] Any amount already paid is fully refunded (wallet/gift-card/loyalty ledger reflects the refund — check `settleBookingFinanceById` side effects).
- [ ] If the customer had a package entitlement consumed for the booking, it is restored (`restore_customer_package_entitlement`).
- [ ] Customer receives a notification that the request expired because the provider didn't confirm in time; provider receives a corresponding notification.
- [ ] If a waitlist entry existed for that slot, it gets matched (`matchWaitlistOnCancellation`) after the cancellation.
- [ ] Repeat with a stale `pending` `group_booking`: all pending participant bookings are individually cancelled/refunded/notified, and the parent `group_bookings` row flips to `cancelled`.
- [ ] Re-run the cron immediately after — already-cancelled bookings are skipped (idempotent, no duplicate refunds/notifications).
- [ ] Confirm the cron is registered and firing hourly in `apps/web/vercel.json` on the deployed environment (check Vercel cron logs after deploy).

## Booking money, receipt, calendar, and login (BTN-20261219-05145)

Apply migrations `10325_additional_charge_refund_tracking.sql`, `10326_apply_additional_charge_refund_state.sql`, and `10327_receipt_sent_net_paid_refund.sql` before live checks. Live DB query was not possible in this workspace because `apps/web/.env.local` has empty Supabase credentials; use the fixture `btn-20261219-partial-refund.fixture.ts` until credentials are present.

- [ ] Open BTN-20261219-05145 (or a booking with the same shape: R60 − R9 + R120 + R5.10 + R17.10 = R193.20, then a R20 extra charge paid and refunded). Customer app, customer web, customer PDF, provider web, and provider PDF all show booking total R193.20, charge refunded, refund R20, net paid R193.20, balance due R0, label **Partially refunded**.
- [ ] The extra-charge row never reads a bare “Paid” after a refund. Payments still list the original R20 charge payment after it is marked refunded.
- [ ] Download the PDF, issue another refund if remaining, download again — the second PDF includes the new refund (cache fingerprint changed).
- [ ] Open an extra-charge notification for a charge that is already paid or refunded — calm “paid/refunded on” state, params clear after resolve. A missing charge still shows “Payment request unavailable”.
- [ ] Refund notification opens booking detail with `focus=refund` and highlights the receipt refund.
- [ ] Google Calendar link for a 10:00 SAST booking contains `080000Z` and `ctz=Africa/Johannesburg`. ICS import has UID, DTSTAMP, escaped newlines, and a 1-hour alarm. Device calendar save uses a 60-minute default when duration is 0. Denied permission offers Settings and Google Calendar.
- [ ] Provider Google/Outlook sync for a 10:00 Johannesburg appointment uses `scheduled_at` UTC or wall time plus the provider zone, not a hard-coded UTC parse. Apple sync reports unsupported.
- [ ] Provider and customer login: Turnstile sits below the form; missing site key shows the update-app message; preview/production EAS builds fail without `EXPO_PUBLIC_TURNSTILE_SITE_KEY`. Wrong password shows a friendly message.
