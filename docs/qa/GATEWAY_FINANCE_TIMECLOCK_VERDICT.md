# Gateway, finance, and time-clock QA verdict (2026-11-30)

## Code-proven / targeted-test-proven

- Paystack XOF wire amounts: major units are rounded, multiplied by 100 on outbound requests, and divided by 100 on inbound webhook/verify paths via `convertToSmallestUnit` / `convertFromSmallestUnit` in `apps/web/src/lib/payments/paystack.ts`.
- Paystack webhooks accept legacy `x-paystack-signature` (API secret HMAC) or `Paystack-Signature` when a `paystack_webhook_secret` / `PAYSTACK_WEBHOOK_SECRET` is configured.
- Provider web PIN clock-in calls `POST /api/provider/time-clock` (same as mobile).
- Manual time-card edits realign `staff_time_cards.date` to the salon payroll calendar day of the edited clock-in.
- Flutterwave provider documents that native hosted subscription plans are unsupported; off-session renewals are app-managed.
- Flutterwave/Stripe fee resolution uses ISO `fromMinorUnits`, not Paystack wire conversion (`resolve-gateway-fees.ts`).

## Deployment / sandbox not verified in this pass

- Live presence of `booking_payments` stripe/flutterwave unique indexes (conditional migration 10138).
- Sandbox card journeys on Paystack, Stripe, and Flutterwave.
- Staging SQL finance audit breadth when domain data is absent.

## Residual product risks (documented, not changed)

- `staff_time_tracking` feature flag unused in routes.
- Duplicate staff time-clock route handlers.
- Plaintext PIN storage; no PIN clock-out on kiosk.
- Mixed-currency admin obligation totals remain display-only aggregates.