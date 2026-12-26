import { NextRequest } from "next/server";
import { z } from "zod";
import { normalizePublicStaffIdForDatabase, getMissingRequiredProviderFormField } from "@beautonomi/utils";
import {
  evaluateCustomerRescheduleWithLivePolicy,
  messageForCustomerRescheduleBlock,
} from "@/lib/bookings/reschedule-core";
import { withRouteMetrics } from "@/lib/monitoring/route-metrics";
import {
  bookingDraftSchema,
  toBookingDraftFromPublicBody,
  type PublicBookingValidatedBody,
} from "@/lib/public-booking/booking-draft-schema";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { getSupabaseServer } from "@/lib/supabase/server";
import { handleApiError, successResponse, errorResponse } from "@/lib/supabase/api-helpers";
import { assertTransactionalMarketAllowed } from "@/lib/tenant/market-availability";
import { requirePublicTenant } from "@/lib/tenant/require-public-tenant";

import { createBookingRecord, releasedBookingIdFromResponse } from "./_helpers/create-booking-record";
import { ensureUserProfileForAuthUser } from "./_helpers/ensure-user-profile";
import { postBookingEffects } from "./_helpers/post-booking";
import { processPayment } from "./_helpers/process-payment";
import { releaseBookingSlotAfterPaymentFailure } from "./_helpers/release-booking-slot-after-payment-failure";
import {
  borrowPackageSessionForReschedule,
  loadRescheduleCarryOver,
  returnBorrowedPackageSession,
  returnBorrowedSessionIfReleased,
  type RescheduleCarryOver,
} from "@/lib/bookings/reschedule-carry-over";
import { validateBooking } from "./_helpers/validate-booking";
import { checkBookingCreationRateLimit, incrementBookingCreation } from "@/lib/rate-limit/booking-creation";
import { subscribeRecurringEligible } from "@/lib/recurring/subscribe-recurring-eligibility";
import { invalidateProviderBookingsReadCache } from "@/lib/bookings/provider-bookings-read-cache";
import { NextResponse } from "next/server";
import {
  extractIdempotencyKey,
  lookupIdempotentResponse,
  rememberIdempotentResponse,
} from "@/lib/http/idempotency";
import { verifyPublicBookingCaptcha } from "@/lib/security/captcha";

const PUBLIC_BOOKINGS_ENDPOINT = "POST /api/public/bookings";

/**
 * POST /api/public/bookings
 *
 * Create a new booking (public endpoint, but may require auth for some features)
 */
export async function POST(request: NextRequest) {
  const rateLimit = await checkBookingCreationRateLimit(request);
  if (!rateLimit.allowed) {
    return NextResponse.json(
      { error: "Too many booking requests. Please try again later." },
      {
        status: 429,
        headers: { "Retry-After": String(rateLimit.retryAfterSeconds ?? 3600) },
      }
    );
  }
  incrementBookingCreation(request);

  return withRouteMetrics(
    request,
    "/api/public/bookings",
    "POST",
    async () => {
      // §Customer-launch (audit 2026-04 — follow-up): Vercel 500s on this
      // endpoint were landing in Sentry with only "Failed to create booking"
      // as context. That makes every case look identical. We now track a
      // `stage` tag so the thrown error carries the step that blew up
      // (validate / create / forms / payment / post-effects) without
      // changing the client-facing shape.
      let stage: "preflight" | "idempotency" | "captcha" | "validate_input" | "auth"
        | "consumed_hold_resume" | "tenant_resolve" | "market_check" | "ensure_profile" | "reschedule_cancel"
        | "stale_pending_cancel" | "validate_forms" | "validate_booking" | "create_booking" | "persist_forms"
        | "consume_hold" | "process_payment" | "post_effects" | "idempotency_cache" = "preflight";
      try {
        // §Customer-launch (audit 2026-04): previously called without the
        // `request` arg, which meant the server client only checked
        // cookies and completely ignored the `Authorization: Bearer`
        // header that mobile clients send. Consume (/api/public/booking-
        // holds/[id]/consume) forwards the Bearer here, but this handler
        // dropped it on the floor and then returned 401 "Authentication
        // required" for every authenticated mobile booking — exactly the
        // bug reported on the customer payment flow. Pass the request
        // so Bearer is resolved the same way as cookies.
        const supabase = await getSupabaseServer(request);
        let body: unknown;
        try {
          body = await request.json();
        } catch {
          return errorResponse("Invalid request body.", "VALIDATION_ERROR", 400);
        }

        // §15.4-24 (audit 2026-04): server-side idempotency. If the caller
        // supplies a valid UUIDv4 `Idempotency-Key` header (or embeds one in
        // the body), return the original response for repeat calls within
        // 24h instead of double-creating a booking + charging the customer
        // twice. Silent no-op when the caller omits the key.
        const idempotencyKey = extractIdempotencyKey(request, body);

        // Wave 1.5 (audit 2026-04 final 100/100): CAPTCHA guard for the
        // public POST surface. Previously the helper auto-bypassed the
        // check whenever ANY Supabase auth cookie or Bearer header was
        // present, which trivially defeated the guard via throwaway
        // accounts. We now do a Supabase-server auth check FIRST and only
        // skip CAPTCHA when the user is genuinely authenticated against
        // the auth backend (not just spoofed via headers).
        stage = "captcha";
        let captchaSkipUserId: string | null = null;
        try {
          const { data: pre } = await supabase.auth.getUser();
          captchaSkipUserId = pre?.user?.id ?? null;
        } catch {
          captchaSkipUserId = null;
        }
        if (idempotencyKey) {
          const cached = await lookupIdempotentResponse(
            PUBLIC_BOOKINGS_ENDPOINT,
            idempotencyKey,
            { userId: captchaSkipUserId },
          );
          if (cached) {
            if (cached.status === 200 && captchaSkipUserId) {
              const body = cached.body as {
                data?: {
                  booking_id?: string;
                  payment_url?: string | null;
                  payment_reference?: string | null;
                  [key: string]: unknown;
                };
                error?: unknown;
              } | null;
              const bookingId = body?.data?.booking_id;
              if (bookingId) {
                const { resolveCachedBookingCheckout } = await import(
                  "./_helpers/resolve-cached-booking-checkout"
                );
                const resolved = await resolveCachedBookingCheckout(
                  getSupabaseAdmin(),
                  bookingId,
                  captchaSkipUserId,
                  body?.data?.payment_url ?? null,
                );
                if (resolved.kind === "dead") {
                  return errorResponse(
                    "This checkout is no longer available. Please start a new booking.",
                    "CHECKOUT_NO_LONGER_PAYABLE",
                    409,
                    { booking_id: resolved.bookingId ?? bookingId },
                  );
                }
                if (resolved.kind === "already_paid") {
                  return successResponse({
                    ...(body?.data ?? {}),
                    booking_id: resolved.bookingId,
                    payment_url: null,
                    payment_reference: resolved.paymentReference,
                    already_paid: true,
                  });
                }
                return successResponse({
                  ...(body?.data ?? {}),
                  booking_id: resolved.bookingId,
                  payment_url: resolved.paymentUrl,
                  payment_reference: resolved.paymentReference,
                });
              }
            }
            return cached.toResponse();
          }
        }
        const captchaResult = await verifyPublicBookingCaptcha(request, body, {
          skipForUserId: captchaSkipUserId,
        });
        if (captchaResult.ok === false) {
          return errorResponse(
            captchaResult.reason,
            "CAPTCHA_REQUIRED",
            captchaResult.status,
          );
        }

        stage = "validate_input";
        // 1. Parse & validate input (normalize synthetic staff ids for DB FKs)
        let validatedDraft: PublicBookingValidatedBody;
        try {
          const parsed = bookingDraftSchema.parse(body);
          validatedDraft = {
            ...parsed,
            services: parsed.services.map((s) => {
              const { dbStaffId } = normalizePublicStaffIdForDatabase(s.staff_id ?? undefined);
              return { ...s, staff_id: dbStaffId };
            }),
          };
        } catch (validationError: unknown) {
          throw validationError;
        }
        const draft = toBookingDraftFromPublicBody(validatedDraft);

        stage = "auth";
        // 2. Authenticate user
        const {
          data: { user },
          error: userError,
        } = await supabase.auth.getUser();

        if (userError || !user) {
          return handleApiError(
            new Error("Authentication required"),
            "Authentication required",
            "AUTH_REQUIRED",
            401
          );
        }

        const supabaseAdmin = await getSupabaseAdmin();

        if (validatedDraft.hold_id) {
          stage = "consumed_hold_resume";
          const { data: priorHold } = await supabaseAdmin
            .from("booking_holds")
            .select("hold_status, metadata")
            .eq("id", validatedDraft.hold_id)
            .maybeSingle();
          const priorMeta = (priorHold as { metadata?: Record<string, unknown> | null } | null)?.metadata ?? {};
          const priorBookingId =
            (priorHold as { hold_status?: string } | null)?.hold_status === "consumed" &&
            typeof priorMeta.booking_id === "string"
              ? priorMeta.booking_id.trim()
              : "";
          if (priorBookingId) {
            const { resolveCachedBookingCheckout } = await import(
              "./_helpers/resolve-cached-booking-checkout"
            );
            // Scoped to user.id: another account replaying the hold id gets "dead", never the booking.
            const resolved = await resolveCachedBookingCheckout(
              supabaseAdmin,
              priorBookingId,
              user.id,
              typeof priorMeta.payment_url === "string" ? priorMeta.payment_url : null,
            );
            if (resolved.kind === "already_paid") {
              return successResponse({
                booking_id: resolved.bookingId,
                payment_url: null,
                payment_reference: resolved.paymentReference,
                already_paid: true,
              });
            }
            if (resolved.kind === "payable") {
              return successResponse({
                booking_id: resolved.bookingId,
                payment_url: resolved.paymentUrl,
                payment_reference: resolved.paymentReference,
              });
            }
            return errorResponse(
              "This checkout is no longer available. Please start a new booking.",
              "CHECKOUT_NO_LONGER_PAYABLE",
              409,
            );
          }
        }

        stage = "tenant_resolve";
        const tenantRes = await requirePublicTenant(request);
        if (tenantRes instanceof Response) {
          return tenantRes;
        }
        const { tenantId: marketTenantId } = tenantRes;

        stage = "market_check";
        const { data: marketTenant } = await supabaseAdmin
          .from("tenants")
          .select("slug, region_code")
          .eq("id", marketTenantId)
          .maybeSingle();

        const marketGuard = assertTransactionalMarketAllowed({
          request,
          tenantSlug: (marketTenant as { slug?: string } | null)?.slug ?? null,
          tenantRegionCode: (marketTenant as { region_code?: string } | null)?.region_code ?? null,
        });
        if (marketGuard) return marketGuard;

        stage = "ensure_profile";
        // 2.5. Ensure user has a public profile (handles new sign-ins where trigger hasn't run yet)
        try {
          await ensureUserProfileForAuthUser(supabaseAdmin, user, marketTenantId, request);
        } catch (profileErr) {
          // §Risk-hardening 2026-04: ensureUserProfileForAuthUser raises
          // user-facing messages as plain Errors ("An account with this
          // email already exists", "We couldn't save your profile"). The
          // outer catch would mask them behind a generic 500. Translate
          // into the correct 4xx so the mobile client can render the real
          // message and the user can act on it.
          const msg = profileErr instanceof Error ? profileErr.message : "Failed to prepare profile.";
          if (/already exists/i.test(msg)) {
            return errorResponse(msg, "EMAIL_ACCOUNT_EXISTS", 409);
          }
          console.error("[public/bookings] ensure_profile failed:", profileErr);
          return errorResponse(msg, "PROFILE_PREPARE_FAILED", 500);
        }

        stage = "reschedule_cancel";
        // The original booking stays active until the replacement is paid.
        // finalizeRescheduleCarryOver cancels it and moves the credit across.
        const rescheduleBookingId = validatedDraft.reschedule_booking_id ?? undefined;
        let rescheduleCarry: Extract<RescheduleCarryOver, { ok: true }> | null = null;
        let borrowedEntitlementId: string | null = null;
        if (rescheduleBookingId) {
          const { data: oldBooking, error: oldBookingError } = await supabaseAdmin
            .from("bookings")
            .select(
              "id, provider_id, location_type, scheduled_at, created_at, status, customer_id, tenant_id, current_stage, payment_status, cancellation_policy_snapshot",
            )
            .eq("id", rescheduleBookingId)
            .eq("tenant_id", marketTenantId)
            .single();

          if (oldBookingError || !oldBooking) {
            return handleApiError(
              new Error("Original booking not found"),
              "The booking you are rescheduling could not be found.",
              "NOT_FOUND",
              404
            );
          }

          if (oldBooking.customer_id !== user.id) {
            return handleApiError(
              new Error("Unauthorized"),
              "You can only reschedule your own bookings.",
              "UNAUTHORIZED",
              403
            );
          }

          if (oldBooking.status === "cancelled") {
            return handleApiError(
              new Error("Booking already cancelled"),
              "This booking has already been cancelled.",
              "ALREADY_CANCELLED",
              400
            );
          }

          const locationType =
            (oldBooking.location_type as "at_salon" | "at_home") || "at_salon";
          const rescheduleGate = await evaluateCustomerRescheduleWithLivePolicy(
            supabase,
            oldBooking.provider_id,
            {
              id: oldBooking.id,
              status: oldBooking.status,
              payment_status: (oldBooking as { payment_status?: string }).payment_status,
              current_stage: (oldBooking as { current_stage?: string }).current_stage,
              created_at: oldBooking.created_at,
              scheduled_at: oldBooking.scheduled_at,
              location_type: locationType,
              cancellation_policy_snapshot: (oldBooking as { cancellation_policy_snapshot?: unknown })
                .cancellation_policy_snapshot,
            },
          );
          if (!rescheduleGate.allowed) {
            const blocked = rescheduleGate as { allowed: false };
            return handleApiError(
              new Error(messageForCustomerRescheduleBlock(blocked)),
              messageForCustomerRescheduleBlock(blocked),
              "RESCHEDULE_BLOCKED",
              403,
            );
          }

          const carry = await loadRescheduleCarryOver(supabaseAdmin, rescheduleBookingId, user.id);
          if (carry.ok === false) {
            return errorResponse(carry.message, carry.code, carry.code === "NOT_FOUND" ? 404 : 409);
          }
          rescheduleCarry = carry;
          if (
            carry.entitlementId &&
            validatedDraft.customer_package_entitlement_id === carry.entitlementId
          ) {
            const borrowed = await borrowPackageSessionForReschedule(
              supabaseAdmin,
              carry.entitlementId,
              user.id,
            );
            if (!borrowed) {
              return errorResponse(
                "We could not move your package session to the new time. Please try again.",
                "PACKAGE_SESSION_BORROW_FAILED",
                409,
              );
            }
            borrowedEntitlementId = carry.entitlementId;
          }
        }

        stage = "stale_pending_cancel";
        // 2.7. Gateway-checked release of this customer's own unpaid online
        //      checkouts for the same provider/window (all gateways). Settles
        //      if the charge already succeeded; blocks with PAYMENT_IN_PROGRESS
        //      while the gateway is still processing.
        {
          const selectedDt = new Date(draft.selected_datetime);
          const windowStart = new Date(selectedDt.getTime() - 4 * 60 * 60 * 1000); // -4 h
          const windowEnd = new Date(selectedDt.getTime() + 4 * 60 * 60 * 1000); // +4 h
          const { releaseOwnOpenCheckouts } = await import(
            "./_helpers/release-own-open-checkouts"
          );
          const own = await releaseOwnOpenCheckouts(supabaseAdmin, {
            customerId: user.id,
            providerId: draft.provider_id,
            windowStart: windowStart.toISOString(),
            windowEnd: windowEnd.toISOString(),
            borrowedEntitlementId,
          });
          if (own.paymentInProgressBookingId) {
            return errorResponse(
              "A payment for your previous checkout is still confirming. Open that booking or wait a moment.",
              "PAYMENT_IN_PROGRESS",
              409,
              { booking_id: own.paymentInProgressBookingId },
            );
          }
        }

        stage = "validate_forms";
        // 2.8. Server-side required provider-form validation.
        // Clients enforce this on-screen but a server backstop ensures the
        // constraint cannot be bypassed (e.g. via direct API calls or stale
        // client code). We load active forms with service_role so there is no
        // RLS restriction on the public endpoint.
        {
          const formResponses = validatedDraft.provider_form_responses ?? {};
          if (draft.provider_id) {
            const { data: activeForms } = await supabaseAdmin
              .from("provider_forms")
              .select("id, title, is_required, provider_form_fields(id, name, field_type, is_required)")
              .eq("provider_id", draft.provider_id)
              .eq("is_active", true);

            const formsWithFields = ((activeForms as Array<{
              id: string; title: string; is_required: boolean;
              provider_form_fields: Array<{ id: string; name: string; field_type: string; is_required: boolean }>;
            }> | null) ?? []).map((f) => ({ ...f, fields: f.provider_form_fields }));

            const missing = getMissingRequiredProviderFormField(formsWithFields, formResponses);
            if (missing) {
              return errorResponse(
                `Please complete the required form: "${missing.formTitle}" (${missing.fieldName}).`,
                "PROVIDER_FORM_REQUIRED",
                400,
              );
            }
          }
        }

        stage = "validate_booking";
        // 3. Validate booking (provider, services, pricing, conflicts, resources)
        const validationResult = await validateBooking(
          supabase,
          supabaseAdmin,
          draft,
          validatedDraft,
          user.id,
          marketTenantId,
          // A hold was already checked against the notice window. Keep that
          // checkout valid if the clock moves during payment. Bookings with no
          // hold still have to meet the provider window.
          { skipMinNoticeCheck: Boolean(validatedDraft.hold_id) },
        );

        // If validation returned an error Response, forward it
        if (validationResult instanceof Response) {
          if (borrowedEntitlementId) {
            await returnBorrowedPackageSession(supabaseAdmin, borrowedEntitlementId, user.id);
          }
          return validationResult;
        }

        const v = validationResult;

        stage = "create_booking";
        // 4. Create booking record (DB insert + addons/products/group)
        const createResult = await createBookingRecord(
          supabase,
          supabaseAdmin,
          draft,
          validatedDraft,
          v,
          user.id
        );

        if (createResult instanceof Response) {
          if (borrowedEntitlementId) {
            try {
              const releasedId = releasedBookingIdFromResponse(createResult);
              if (releasedId) {
                await returnBorrowedSessionIfReleased(
                  supabaseAdmin,
                  {
                    id: releasedId,
                    customer_id: user.id,
                    customer_package_entitlement_id: borrowedEntitlementId,
                    rescheduled_from_booking_id: rescheduleBookingId ?? null,
                  },
                  borrowedEntitlementId,
                );
              } else {
                await returnBorrowedPackageSession(supabaseAdmin, borrowedEntitlementId, user.id);
              }
            } catch (sessionErr) {
              console.error(
                "[public bookings] could not keep the borrowed package session",
                sessionErr,
              );
            }
          }
          return createResult;
        }

        const { booking } = createResult;

        if (rescheduleCarry && rescheduleBookingId) {
          await supabaseAdmin
            .from("bookings")
            .update({ rescheduled_from_booking_id: rescheduleBookingId })
            .eq("id", booking.id);
        }

        invalidateProviderBookingsReadCache(booking.provider_id);

        stage = "persist_forms";
        // 4a.b. B11: persist provider intake/consent/waiver responses and
        // booking-level custom field values now that the booking row exists.
        // Mirrors the /api/public/booking-holds/[id]/consume flow so the
        // canonical /booking flow and the /book/continue flow converge on the
        // same persistence model. Best-effort: a failure here must not kill
        // the booking (the row and its payment are already in motion).
        try {
          const providerFormResponses = validatedDraft.provider_form_responses;
          if (
            booking.id &&
            providerFormResponses &&
            Object.keys(providerFormResponses).length > 0
          ) {
            await supabaseAdmin
              .from("bookings")
              .update({ provider_form_responses: providerFormResponses })
              .eq("id", booking.id);
          }

          const customFieldValues = validatedDraft.custom_field_values;
          if (
            booking.id &&
            customFieldValues &&
            Object.keys(customFieldValues).length > 0
          ) {
            const { data: fields } = await supabaseAdmin
              .from("custom_fields")
              .select("id, name")
              .eq("entity_type", "booking")
              .eq("is_active", true);
            const nameToId = new Map(
              ((fields as Array<{ id: string; name: string }> | null) ?? []).map(
                (f) => [f.name, f.id],
              ),
            );
            for (const [name, value] of Object.entries(customFieldValues)) {
              const fieldId = nameToId.get(name);
              if (!fieldId) continue;
              await supabaseAdmin.from("custom_field_values").upsert(
                {
                  entity_type: "booking",
                  entity_id: booking.id,
                  custom_field_id: fieldId,
                  value: value == null ? "" : String(value),
                },
                { onConflict: "entity_type,entity_id,custom_field_id" },
              );
            }
          }
        } catch (formsErr) {
          console.error(
            "[public/bookings] failed to persist forms/custom fields:",
            formsErr,
          );
        }

        stage = "consume_hold";
        // 4b. Consume the hold so it no longer blocks availability
        if (validatedDraft.hold_id) {
          const { data: holdMetaRow } = await supabaseAdmin
            .from("booking_holds")
            .select("metadata")
            .eq("id", validatedDraft.hold_id)
            .maybeSingle();
          const holdMeta =
            holdMetaRow && typeof (holdMetaRow as { metadata?: unknown }).metadata === "object"
              ? ((holdMetaRow as { metadata: Record<string, unknown> | null }).metadata ?? {})
              : {};
          // booking_id lets the hold API and a resubmit resume this checkout after a hosted-page cancel.
          await supabaseAdmin
            .from("booking_holds")
            .update({
              hold_status: "consumed",
              consuming_at: null,
              metadata: { ...holdMeta, booking_id: booking.id },
            })
            .eq("id", validatedDraft.hold_id)
            .in("hold_status", ["active", "consuming"]);
        }

        stage = "process_payment";
        // 5. Process payment (gift card, wallet, Paystack card, cash)
        // If payment setup fails after the row exists, release the slot (cancel) so retry is not a false 409.
        let bookingIdPendingRelease = booking.id;
        try {
          const paymentResult = await processPayment({
            supabase,
            supabaseAdmin,
            draft,
            validatedDraft,
            v,
            booking,
            request,
            rescheduleCredit: rescheduleCarry?.credit ?? 0,
          });

          if (paymentResult instanceof Response) {
            try {
              await releaseBookingSlotAfterPaymentFailure(supabaseAdmin, booking.id, user.id);
            } finally {
              if (borrowedEntitlementId) {
                try {
                  await returnBorrowedSessionIfReleased(
                    supabaseAdmin,
                    {
                      id: booking.id,
                      customer_id: user.id,
                      customer_package_entitlement_id: borrowedEntitlementId,
                      rescheduled_from_booking_id: rescheduleBookingId ?? null,
                    },
                    borrowedEntitlementId,
                  );
                } catch (sessionErr) {
                  console.error(
                    "[public bookings] could not keep the borrowed package session",
                    booking.id,
                    sessionErr,
                  );
                }
              }
            }
            bookingIdPendingRelease = "";
            return paymentResult;
          }

          const {
            paymentUrl,
            paymentReference,
            walletAmountApplied,
            giftCardAmountApplied,
            paystackAmount,
          } = paymentResult;
          bookingIdPendingRelease = "";

          if (validatedDraft.hold_id && paymentUrl) {
            const { data: holdMetaRowAfterPay } = await supabaseAdmin
              .from("booking_holds")
              .select("metadata")
              .eq("id", validatedDraft.hold_id)
              .maybeSingle();
            const holdMetaAfterPay =
              holdMetaRowAfterPay &&
              typeof (holdMetaRowAfterPay as { metadata?: unknown }).metadata === "object"
                ? ((holdMetaRowAfterPay as { metadata: Record<string, unknown> | null }).metadata ??
                  {})
                : {};
            await supabaseAdmin
              .from("booking_holds")
              .update({
                metadata: {
                  ...holdMetaAfterPay,
                  booking_id: booking.id,
                  payment_url: paymentUrl,
                },
              })
              .eq("id", validatedDraft.hold_id)
              .eq("hold_status", "consumed");
          }

          stage = "post_effects";
          // 6. Post-booking side effects (cache, waitlist, analytics) — fire & forget
          const savedPaymentMethodId = validatedDraft.payment_method_id ?? null;
          await postBookingEffects({
            supabase,
            draft,
            validatedDraft,
            v,
            booking,
            paymentUrl,
            savedPaymentMethodId,
          });

          let recurring_subscription:
            | { created: true }
            | { created: false; pending?: true; message?: string }
            | undefined;
          if (validatedDraft.subscribe_recurring?.enabled) {
            if (
              !subscribeRecurringEligible({
                subscribe_recurring: validatedDraft.subscribe_recurring,
                reschedule_booking_id: validatedDraft.reschedule_booking_id,
                is_group_booking: validatedDraft.is_group_booking,
                has_group_participants: Boolean(
                  validatedDraft.group_participants && validatedDraft.group_participants.length > 0,
                ),
              })
            ) {
              recurring_subscription = {
                created: false,
                message: validatedDraft.reschedule_booking_id
                  ? "Not available when rescheduling."
                  : "Not available for group bookings.",
              };
            } else if (paymentUrl) {
              recurring_subscription = { created: false, pending: true };
            } else {
              recurring_subscription = { created: true };
            }
          }

          // 7. Return response — include price breakdown and display flags for confirmation screen
          const responseData = {
            booking_id: booking.id,
            booking_number: booking.booking_number,
            payment_url: paymentUrl,
            payment_reference: paymentReference ?? null,
            wallet_amount_applied: walletAmountApplied ?? 0,
            gift_card_amount_applied: giftCardAmountApplied ?? 0,
            paystack_amount: paystackAmount ?? 0,
            reschedule_credit: rescheduleCarry?.credit ?? 0,
            ...(recurring_subscription ? { recurring_subscription } : {}),
            // Display hints for confirmation screen — respect admin settings
            display: {
              show_platform_fee: v.showServiceFeeToCustomer,
              platform_fee_amount: v.serviceFeeAmount,
              // Deprecated aliases for active mobile/web clients.
              show_service_fee: v.showServiceFeeToCustomer,
              service_fee_amount: v.serviceFeeAmount,
              tax_amount: v.taxAmount,
              tax_rate: v.taxRate,
              tax_inclusive: v.taxIncluded,
            },
            loyalty_points_earned: 0,
            loyalty_points_projected: v.loyaltyPointsProjected,
          };

          if (idempotencyKey) {
            stage = "idempotency_cache";
            // §15.4-24: cache the successful response body so repeat calls
            // with the same Idempotency-Key return the same booking_id +
            // payment_url instead of creating duplicates. Match the shape
            // used by successResponse({data, error:null}) so replay is
            // transparent to clients.
            await rememberIdempotentResponse(
              PUBLIC_BOOKINGS_ENDPOINT,
              idempotencyKey,
              {
                status: 200,
                body: { data: responseData, error: null },
                tenantId: (validatedDraft as { tenant_id?: string | null }).tenant_id ?? null,
                userId: user?.id ?? null,
              },
            );
          }

          return successResponse(responseData);
        } catch (paymentOrPostError) {
          if (bookingIdPendingRelease) {
            const releasedId = bookingIdPendingRelease;
            bookingIdPendingRelease = "";
            try {
              await releaseBookingSlotAfterPaymentFailure(supabaseAdmin, releasedId, user.id);
            } finally {
              if (borrowedEntitlementId) {
                try {
                  await returnBorrowedSessionIfReleased(
                    supabaseAdmin,
                    {
                      id: releasedId,
                      customer_id: user.id,
                      customer_package_entitlement_id: borrowedEntitlementId,
                      rescheduled_from_booking_id: rescheduleBookingId ?? null,
                    },
                    borrowedEntitlementId,
                  );
                } catch (sessionErr) {
                  console.error(
                    "[public bookings] could not keep the borrowed package session",
                    releasedId,
                    sessionErr,
                  );
                }
              }
            }
          }
          throw paymentOrPostError;
        }
      } catch (error) {
        if (error instanceof z.ZodError) {
          const message = error.issues
            .map((issue) => {
              const field = issue.path.length > 0 ? issue.path.join(".") : null;
              return field ? `${field}: ${issue.message}` : issue.message;
            })
            .join(", ");
          return handleApiError(
            new Error(message),
            "Validation failed",
            "VALIDATION_ERROR",
            400
          );
        }
        // Surface the stage so Vercel logs + Sentry show exactly which step
        // of the public booking flow blew up, instead of a single opaque
        // "Failed to create booking" for every 500.
        console.error(
          `[public/bookings] 500 at stage=${stage}`,
          error instanceof Error ? { message: error.message, stack: error.stack } : error,
        );
        try {
          const withStage = error instanceof Error
            ? Object.assign(error, { bookingStage: stage })
            : error;
          return handleApiError(withStage, `Failed to create booking (stage: ${stage})`);
        } catch {
          return handleApiError(error, `Failed to create booking (stage: ${stage})`);
        }
      }
    },
  );
}
