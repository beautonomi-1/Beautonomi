# Platform Journey Readiness Matrix

Generated as part of the Platform Journey Readiness implementation (local targeted verification).

## Evidence (targeted tests)

| Area | Command | Result |
|------|---------|--------|
| Time clock PIN | `pnpm vitest run src/lib/time-clock/__tests__/pin.test.ts` | pass (5) |
| Time clock feature gate | `pnpm vitest run src/app/api/provider/time-clock/__tests__/feature-gate.test.ts` | pass (1) |
| Staff settings PIN redaction | `pnpm vitest run src/app/api/provider/staff/[id]/settings/__tests__/get-pay-redaction.test.ts` | pass |
| Waitlist cache | `pnpm vitest run src/app/account-settings/waitlist/__tests__/waitlist-cache-invalidation.test.ts` | pass |
| Waitlist app status | `pnpm vitest run src/lib/waitlist/__tests__/waitlist-app-status.test.ts` | existing |
| Migration 10138 anchors | `pnpm vitest run src/lib/platform/__tests__/migration-10138-regression.test.ts` | pass |
| Gateway/timeclock (prior) | See `docs/qa/GATEWAY_FINANCE_TIMECLOCK_VERDICT.md` | pass (targeted bundles) |
| House call travel quote | `pnpm vitest run src/lib/travel/__tests__/zone-precedence.test.ts src/lib/travel/__tests__/resolve-max-radius.test.ts src/lib/travel/__tests__/at-home-travel-quote-token.test.ts` | pass (7) |

Working directory for web tests: `apps/web`.

## House call / at-home (2026-11)

| Capability | Status | Evidence |
|------------|--------|----------|
| Authoritative `quoteAtHomeTravel` (zone precedence, base-first origin, driving distance) | Implemented | `apps/web/src/lib/travel/quote-at-home-travel.ts` + travel unit tests |
| Guest `POST /api/public/providers/[slug]/travel-quote` | Implemented | Rate-limited Mapbox; mints optional signed quote token |
| Hold create fail-closed (address + quote, overlap query → 503) | Implemented | `booking-holds/route.ts` |
| Checkout `validate-booking` rejects out-of-area / missing hold quote | Implemented | `validate-booking.ts` |
| Guest hold consume ownership tightened | Implemented | Fingerprint, email, or owner only (`consume/route.ts`) |
| Customer mobile venue gated on successful quote | Implemented | `apps/customer/app/(app)/book/index.tsx` |
| Web venue + hold carry `travel_quote_token` | Implemented | `step-venue-choice.tsx`, `booking-flow.tsx` |
| Provider create uses server quote + `service_area_override` | Implemented | `provider/bookings/route.ts` |
| Recurring occurrence re-quote + travel buffer in conflict check | Implemented | `create-booking-from-series.ts` |
| Group create/edit travel fee fail-closed + override permission | Implemented | `resolveGroupTravelFeeServerSide`; group POST uses quote buffer |
| Custom offer create/update travel fee from server quote | Implemented | Client `travel_fee` is not trusted. When the reply screen sends no coordinates, the server geocodes the customer's saved request address and quotes from it; an address it cannot locate is refused. Edits that do not touch the fee keep the saved fee |
| Provider booking edit re-quotes house-call address changes | Implemented | `PATCH /api/provider/bookings/[id]`. A client `travel_fee` is ignored, including on a salon visit |
| Reschedule shows travel-fee change before save | Implemented | Customer app, account reschedule, and portal return `TRAVEL_FEE_CHANGED` (409) until `accept_travel_fee_change`. Provider time changes re-quote and recompute the total |
| House-call slot lists use the server travel buffer when coordinates are present | Implemented | Public availability, `/api/availability`, portal availability, provider slot/check routes, customer and provider reschedule queries, group reschedule, rebook suggestions |
| House-call rebook hold stores the server quote | Implemented | A house-call rebook hold saves the address and travel fee. Without a confirmed quote, no slot is held |
| Repeat house-call visits apply the new quoted travel fee to the saved total | Implemented | Series create stores the server quote. `create-booking-from-series.ts` adjusts a previous total by the fee difference |
| Provider create shows the quoted travel fee | Implemented | The manual fee override is not saved; the address card shows the server quote, including 0 |
| Waitlist refill of a house call uses the server quote | Implemented | Auto-book requires coordinates and stores the quoted fee. Quick book does not invent an at-home visit from a provider base |
| Group participant added later does not pay the travel fee again | Implemented | `POST /api/provider/bookings` keeps the session fee on the first child when `group_booking_id` is set |
| Group house-call time change keeps one session travel fee | Implemented | Customer group reschedule returns `TRAVEL_FEE_CHANGED` until confirmed. Provider time moves apply the new quote. The fee is written to one child, not every participant |
| House-call hold quotes before holding a slot | Fixed | `POST /api/public/booking-holds` used the database client before it was declared, so every house-call hold failed. Covered by `route.house-call-quote.test.ts` |
| House call without a hold still requires a server quote | Implemented | `validate-booking.ts` quotes from address coordinates for on-demand and other holdless creates, and refuses a house call with no coordinates |
| Zero travel fee inside the service area is a valid quote | Fixed | Checkout no longer rejects a confirmed `travel_fee` of 0 |
| House-call VAT base | Aligned | Checkout screens, custom offers, group visits, and a loyalty return after a failed payment tax the service amount. The travel fee is still added to the total |
| Continuous web GPS during on-the-way | Not changed | Provider app already polls `/location`; web parity still env-unverified |
| Group edit slot buffer | Quote buffer | `group-bookings/[id]` uses `travelQuote.bufferMinutes` for the conflict window |
| Finance/report `location_type=at_home` segmentation audit | Not re-run | Travel fee still stored on `bookings.travel_fee` / `group_bookings.travel_fee` |
| Signed-in browser, device GPS, payment sandbox | Not run | Do not treat those journeys as verified |

## Journey status (summary)

| Journey | Web | Mobile | Notes |
|---------|-----|--------|-------|
| Time clock kiosk | API hardened + flag | Shared APIs | Reads stay available when the flag is off. Blank PIN on settings save does not clear a stored PIN. The settings response does not return the stored PIN. Set `TIME_CLOCK_PIN_PEPPER` in production |
| Provider POS pricing | Server totals (F3-06) | Same APIs | Existing regression tests |
| Provider parity gaps | Native | Web handoffs: `/provider/front-desk`, `/provider/finance` (export lives on that page), `/provider/reports` |
| Customer waitlist | `/api/me/waitlist` | `/(app)/account-settings/waitlist` | Web aligned to app statuses. Parity routes now match the live screens and APIs |
| Customer resources before hold | Web step before hold | New bookings attach required resource ids and stop when that check says the room is taken. Reschedule keeps those ids and lets the hold API decide, because the public check cannot ignore the current booking. Booking creation still adds required resources |
| Recurring payment consent | Pending payment UX (existing) | Parity contract extended | No silent auto-charge |
| Wrong portal (customer) | N/A | `/api/me/portal` (existing) | Documented in customer app |
| Money invariants | 10138 regression anchor | Same backend | Do not re-apply 10302–10305 |

## Migrations

| Migration | Purpose | Rollback note |
|-----------|---------|----------------|
| `10310_time_clock_hardening.sql` | PIN fingerprint columns, unique active PIN, one open card | Fails fast if duplicate PINs/open cards exist; resolve data before deploy |

## Environment unverified (not claimed)

- Authenticated Playwright provider/customer journeys
- Physical device deep links
- Paystack/Stripe sandbox end-to-end