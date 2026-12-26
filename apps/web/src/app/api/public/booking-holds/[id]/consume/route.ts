/**
 * POST /api/public/booking-holds/[id]/consume
 *
 * Convert a hold into a booking. Requires auth.
 * Called after guest completes Beautonomi Gate (OAuth/OTP).
 */

import { NextRequest } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { successResponse, handleApiError, errorResponse, normalizePhoneToE164 } from "@/lib/supabase/api-helpers";
import { requirePublicTenant } from "@/lib/tenant/require-public-tenant";
import { isGiftCardsEnabledForTenant } from "@/lib/subscriptions/entitlements";
import { checkBookingLimit } from "@/lib/subscriptions/limit-checker";
import { formatPublicCustomerBookingLimitMessage } from "@/lib/subscriptions/subscription-limit-messages";
import { assertTransactionalMarketAllowedForTenantId } from "@/lib/tenant/market-availability";
import { bookingProductLineSchema } from "@/lib/public-booking/booking-draft-schema";
import { insertCustomerRecurringSeriesFromPaidBooking } from "@/lib/recurring/insert-customer-recurring-from-paid-booking";
import { subscribeRecurringEligible } from "@/lib/recurring/subscribe-recurring-eligibility";
import { getMissingRequiredProviderFormField } from "@beautonomi/utils";
import {
  resolveVerificationPolicy,
  isCustomerVerificationApproved,
} from "@/lib/verification/verification-policy";
import { z } from "zod";
import { withNoStore } from "@/lib/http/no-store";
import { resolveConsumePackageId } from "@/lib/public-booking/consume-package-id";
import { flattenHoldServicesForGroupBooking } from "@/lib/public-booking/flatten-group-booking-services";

const consumeBodySchema = z.object({
  client_info: z
    .object({
      firstName: z.string().min(1),
      lastName: z.string().min(1),
      email: z.string().email().optional(),
      phone: z.string().optional(),
      phoneCountryCode: z.string().optional(),
    })
    .optional(),
  guest_fingerprint_hash: z.string().optional(),
  payment_method: z.enum(["card", "cash", "giftcard"]).optional(),
  payment_option: z.enum(["deposit", "full"]).optional(),
  payment_method_id: z.guid().optional().nullable(),
  use_wallet: z.boolean().optional(),
  save_card: z.boolean().optional(),
  set_as_default: z.boolean().optional(),
  gift_card_code: z.string().optional(),
  custom_field_values: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
  provider_form_responses: z.record(
    z.string(),
    z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
  ).optional(),
  addons: z.array(z.guid()).optional(),
  special_requests: z.string().optional().nullable(),
  house_call_instructions: z.string().optional().nullable(),
  tip_amount: z.number().min(0).optional(),
  promotion_code: z.string().optional().nullable(),
  is_group_booking: z.boolean().optional(),
  group_payment_mode: z.enum(["organizer_pays_all", "split"]).optional(),
  group_participants: z
    .array(
      z.object({
        name: z.string(),
        email: z.string().optional().nullable(),
        phone: z.string().optional().nullable(),
        service_ids: z.array(z.guid()),
        notes: z.string().optional().nullable(),
      })
    )
    .optional()
    .nullable(),
  resource_ids: z.array(z.guid()).optional(),
  reschedule_booking_id: z.guid().optional(),
  products: z.array(bookingProductLineSchema).optional(),
  package_id: z.guid().optional().nullable(),
  /** Alias for `package_id` (e.g. mobile / analytics naming) — same `service_packages.id` on the booking */
  primary_package_id: z.guid().optional().nullable(),
  customer_package_entitlement_id: z.guid().optional().nullable(),
  loyalty_points_used: z.number().min(0).optional(),
  membership_plan_id: z.guid().optional().nullable(),
  campaign_id: z.guid().optional().nullable(),
  idempotency_key: z.guid().optional().nullable(),
  /** Create customer recurring series: immediate when no Paystack redirect; otherwise after charge.success (Paystack metadata). */
  subscribe_recurring: z
    .object({
      enabled: z.boolean(),
      frequency: z.enum(["weekly", "biweekly", "monthly"]),
    })
    .optional(),
  paystack_callback_url: z
    .string()
    .trim()
    .optional()
    .refine(
      (v) => {
        if (!v) return true;
        return v.startsWith("customer://") || v.startsWith("exp://") || v.startsWith("https://");
      },
      { message: "Invalid paystack_callback_url" },
    ),
  embed: z.boolean().optional(),
  embed_return_url: z.string().trim().optional(),
});

/** Consumes per-session hold state; responses are `Cache-Control: no-store` (never edge-cached). */
export const POST = withNoStore(handlePost);

async function handlePost(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  let holdIdForRelease: string | null = null;
  let adminSupabaseForRelease: Awaited<ReturnType<typeof getSupabaseAdmin>> | null = null;
  try {
    const { id: holdId } = await params;
    holdIdForRelease = holdId;

    if (!holdId) {
      return handleApiError(
        new Error("Hold ID is required"),
        "Hold ID is required",
        "VALIDATION_ERROR",
        400
      );
    }

    const supabase = await getSupabaseServer(request);
    const { data: { user }, error: userError } = await supabase.auth.getUser();

    if (userError || !user) {
      return handleApiError(
        new Error("Authentication required"),
        "Please sign in to complete your booking",
        "AUTH_REQUIRED",
        401
      );
    }

    const tenantRes = await requirePublicTenant(request);
    if (tenantRes instanceof Response) {
      return tenantRes;
    }
    const { tenantId: marketTenantId } = tenantRes;

    const adminSupabaseEarly = getSupabaseAdmin();
    const marketGuard = await assertTransactionalMarketAllowedForTenantId(
      request,
      adminSupabaseEarly,
      marketTenantId,
    );
    if (marketGuard) return marketGuard;

    // §customer-verification-gate: if the tenant requires verified customers,
    // block the first booking until identity is approved. Subsequent bookings
    // are not re-checked so the check is a fast count-zero guard.
    // `bookings.customer_id` is the customer's user id (see /api/public/bookings).
    const verificationPolicy = await resolveVerificationPolicy(marketTenantId);
    if (verificationPolicy.requiredForCustomers) {
      const customerVerified = await isCustomerVerificationApproved(user.id);
      if (!customerVerified) {
        const adminSupabaseForGate = getSupabaseAdmin();
        const { count: bookingCount } = await adminSupabaseForGate
          .from("bookings")
          .select("id", { count: "exact", head: true })
          .eq("customer_id", user.id);
        if ((bookingCount ?? 0) === 0) {
          return errorResponse(
            "Please verify your identity before your first booking.",
            "VERIFICATION_REQUIRED",
            403,
          );
        }
      }
    }

    const body = await request.json();
    const parsed = consumeBodySchema.safeParse(body);
    if (!parsed.success) {
      return errorResponse(
        "Invalid request body.",
        "VALIDATION_ERROR",
        400
      );
    }
    const clientInfo = parsed.data.client_info;

    const adminSupabaseForOnboarding = getSupabaseAdmin();
    const { data: onboardingUser } = await adminSupabaseForOnboarding
      .from("users")
      .select("customer_onboarding_completed_at")
      .eq("id", user.id)
      .maybeSingle();
    if (!onboardingUser?.customer_onboarding_completed_at) {
      const hasBookingProfile =
        Boolean(clientInfo?.firstName?.trim()) || Boolean(clientInfo?.email?.trim());
      if (!hasBookingProfile) {
        return errorResponse(
          "Please complete your profile before booking.",
          "ONBOARDING_REQUIRED",
          403,
        );
      }
      const { error: onboardErr } = await adminSupabaseForOnboarding
        .from("users")
        .update({ customer_onboarding_completed_at: new Date().toISOString() })
        .eq("id", user.id)
        .is("customer_onboarding_completed_at", null);
      if (onboardErr) {
        return errorResponse(
          "Please complete your profile before booking.",
          "ONBOARDING_REQUIRED",
          403,
        );
      }
    }
    const guestFingerprint = parsed.data.guest_fingerprint_hash;
    const paymentMethod = parsed.data.payment_method;
    const paymentMethodId = parsed.data.payment_method_id;
    const paymentOption = parsed.data.payment_option;
    const useWallet = parsed.data.use_wallet;
    const giftCardCode = parsed.data.gift_card_code;
    const customFieldValues = parsed.data.custom_field_values;
    const providerFormResponses = parsed.data.provider_form_responses;
    const addons = parsed.data.addons;
    const specialRequests = parsed.data.special_requests;
    const houseCallInstructions = parsed.data.house_call_instructions;
    const tipAmount = parsed.data.tip_amount;
    const promotionCode = parsed.data.promotion_code;
    const isGroupBooking = parsed.data.is_group_booking;
    const groupParticipants = parsed.data.group_participants;
    const resourceIdsFromBody = parsed.data.resource_ids;
    const saveCard = parsed.data.save_card;
    const setAsDefault = parsed.data.set_as_default;
    const rescheduleBookingId = parsed.data.reschedule_booking_id;
    const products = parsed.data.products;
    const bodyRecord = body as Record<string, unknown>;
    const customerPackageEntitlementId = parsed.data.customer_package_entitlement_id;
    const loyaltyPointsUsed = parsed.data.loyalty_points_used;
    const membershipPlanId = parsed.data.membership_plan_id;
    const campaignId = parsed.data.campaign_id;
    const idempotencyKey = parsed.data.idempotency_key ?? request.headers.get("idempotency-key")?.trim() ?? undefined;
    const subscribeRecurringReq = parsed.data.subscribe_recurring;
    const paystackCallbackUrl = parsed.data.paystack_callback_url;
    const embedFlag = parsed.data.embed;
    const embedReturnUrl = parsed.data.embed_return_url;

    if (giftCardCode?.trim()) {
      const giftCardsEnabled = await isGiftCardsEnabledForTenant(marketTenantId);
      if (!giftCardsEnabled) {
        return errorResponse(
          "Gift cards are currently unavailable.",
          "FEATURE_DISABLED",
          400
        );
      }
    }

    const adminSupabase = getSupabaseAdmin();
    adminSupabaseForRelease = adminSupabase;

    // B4: atomic claim. `claim_booking_hold_for_consume` flips hold_status
    // from 'active' → 'consuming' in a single SQL round-trip, protecting
    // against two parallel /consume calls both racing past the guard below.
    const { data: claimedRow, error: claimError } = await (adminSupabase.rpc as any)(
      "claim_booking_hold_for_consume",
      { p_hold_id: holdId },
    );
    if (claimError) {
      console.error("[booking-holds/consume] claim RPC failed", claimError);
      return handleApiError(
        claimError,
        "Unable to claim booking hold.",
        "HOLD_CLAIM_ERROR",
        500,
      );
    }

    const hold = (claimedRow as any) || null;
    if (!hold || !hold.id) {
      // Could not claim — either the hold is missing, already consumed,
      // expired, cancelled, or another worker is mid-consume.
      const { data: currentHold } = await adminSupabase
        .from("booking_holds")
        .select("id, hold_status, expires_at")
        .eq("id", holdId)
        .maybeSingle();

      if (!currentHold) {
        return handleApiError(
          new Error("Hold not found"),
          "Hold not found or expired",
          "NOT_FOUND",
          404,
        );
      }

      const status = (currentHold as { hold_status?: string }).hold_status;
      const expiresAtRaw = (currentHold as { expires_at?: string }).expires_at;
      // Consumed holds outlive expires_at: the booking already exists, so resume must not 410 on the slot timer.
      if (status !== "consumed" && (status === "expired" || (expiresAtRaw && new Date(expiresAtRaw) < new Date()))) {
        return handleApiError(
          new Error("Hold has expired"),
          "Your hold has expired. Please select a new time.",
          "HOLD_EXPIRED",
          410,
        );
      }
      if (status === "consumed") {
        const { data: consumedHold } = await adminSupabase
          .from("booking_holds")
          .select("id, metadata, customer_id")
          .eq("id", holdId)
          .maybeSingle();
        const meta =
          consumedHold &&
          typeof (consumedHold as { metadata?: unknown }).metadata === "object" &&
          (consumedHold as { metadata?: Record<string, unknown> }).metadata
            ? (consumedHold as { metadata: Record<string, unknown> }).metadata
            : {};
        const metaBookingId = String(meta.booking_id ?? "").trim();
        if (metaBookingId && user?.id) {
          const { resolveCachedBookingCheckout } = await import(
            "@/app/api/public/bookings/_helpers/resolve-cached-booking-checkout"
          );
          const resolved = await resolveCachedBookingCheckout(
            adminSupabase,
            metaBookingId,
            user.id,
            typeof meta.payment_url === "string" ? meta.payment_url : null,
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
            if (resolved.paymentUrl) {
              await adminSupabase
                .from("booking_holds")
                .update({
                  metadata: {
                    ...meta,
                    booking_id: metaBookingId,
                    payment_url: resolved.paymentUrl,
                  },
                })
                .eq("id", holdId)
                .eq("hold_status", "consumed");
            }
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
            { booking_id: resolved.bookingId ?? metaBookingId },
          );
        }
        return handleApiError(
          new Error("Hold already consumed"),
          "This booking has already been completed.",
          "HOLD_CONSUMED",
          410,
        );
      }
      if (status === "consuming") {
        return handleApiError(
          new Error("Hold is being consumed"),
          "This booking is already being processed. Please wait a moment and retry.",
          "HOLD_IN_FLIGHT",
          409,
        );
      }
      return handleApiError(
        new Error("This slot is no longer available."),
        "This slot is no longer available.",
        "HOLD_INACTIVE",
        410,
      );
    }

    const { data: holdProviderRow } = await adminSupabase
      .from("providers")
      .select("tenant_id")
      .eq("id", hold.provider_id)
      .maybeSingle();
    if (!holdProviderRow || (holdProviderRow as { tenant_id?: string }).tenant_id !== marketTenantId) {
      // Release the consuming lease so the customer isn't stuck.
      await (adminSupabase.rpc as any)("release_booking_hold_from_consume", { p_hold_id: holdId });
      return handleApiError(
        new Error("Hold not available on this site"),
        "This booking link is not valid here.",
        "TENANT_MISMATCH",
        404
      );
    }

    const releaseHold = async () => {
      try {
        await (adminSupabase.rpc as any)("release_booking_hold_from_consume", {
          p_hold_id: holdId,
        });
      } catch (releaseErr) {
        console.warn("[booking-holds/consume] failed to release hold", releaseErr);
      }
    };

    const bookingLimitCheck = await checkBookingLimit(hold.provider_id, adminSupabase);
    if (!bookingLimitCheck.canProceed) {
      const publicMessage = formatPublicCustomerBookingLimitMessage(bookingLimitCheck);
      console.error("[booking-holds/consume] booking limit denied", hold.provider_id, {
        internalReason: bookingLimitCheck.reason,
        planName: bookingLimitCheck.planName,
      });
      await releaseHold();
      return handleApiError(
        new Error(`Booking limit: ${bookingLimitCheck.reason}`),
        publicMessage,
        "SUBSCRIPTION_LIMIT_EXCEEDED",
        403
      );
    }

    // Verify ownership of the hold. Allow when any of the following is true:
    //   1. The authenticated user owns the hold directly (`created_by_user_id`
    //      matches the current session).
    //   2. The hold was created anonymously AND the device's
    //      `guest_fingerprint_hash` matches — the pre-account-link flow.
    //   3. The hold was created anonymously (no `created_by_user_id`) by a
    //      guest and the user has since authenticated. §Customer-audit
    //      2026-04: we used to 403 here when a fingerprint had been stored
    //      but the mobile client had since re-minted its guest-fingerprint
    //      cookie (e.g. after a fresh install, a locale change, or the
    //      keychain being cleared). The practical impact was "You don't
    //      have permissions to complete this booking" even though the
    //      user had just signed in with the email attached to the draft.
    //      Authenticated + guest-hold is now acceptable because the
    //      `/api/public/bookings` handler re-validates the slot and binds
    //      it to the auth user, giving us the same slot-squatting defence.
    //   4. The hold was authored by a different authed user but its
    //      `client_info.email` (from the bookings draft we're about to
    //      forward) matches the signed-in user — covers the mobile app's
    //      "continue as this account" branch where we transfer holds after
    //      gate auth.
    const userOwnsHold = hold.created_by_user_id === user.id;
    const storedFingerprint = hold.guest_fingerprint_hash as string | null;
    const fingerprintMatch = Boolean(storedFingerprint) && guestFingerprint === storedFingerprint;
    const isGuestHold = hold.created_by_user_id === null;
    const clientEmail = clientInfo?.email?.trim().toLowerCase() ?? "";
    const userEmail = (user.email ?? "").toLowerCase();
    const emailMatchesAuthUser =
      clientEmail.length > 0 && userEmail.length > 0 && clientEmail === userEmail;

    const ownershipAllowed = userOwnsHold || fingerprintMatch || emailMatchesAuthUser;

    if (!ownershipAllowed) {
      await releaseHold();
      console.warn("[booking-holds/consume] HOLD_OWNERSHIP denied", {
        hold_id: holdId,
        hold_author: hold.created_by_user_id,
        auth_user: user.id,
        fingerprint_stored: Boolean(storedFingerprint),
        fingerprint_provided: Boolean(guestFingerprint),
        fingerprint_match: fingerprintMatch,
        email_match: emailMatchesAuthUser,
      });
      return handleApiError(
        new Error("Hold does not belong to this session"),
        "This booking slot has already been claimed. Please pick a new time to continue.",
        "HOLD_OWNERSHIP",
        403
      );
    }

    // Self-heal: once we've allowed an authenticated user to consume a
    // previously-guest hold, bind the hold to them so any downstream lookups
    // (idempotency, analytics) resolve cleanly.
    if (!userOwnsHold) {
      try {
        await adminSupabase
          .from("booking_holds")
          .update({ created_by_user_id: user.id })
          .eq("id", holdId)
          .is("created_by_user_id", null);
      } catch (bindErr) {
        console.warn("[booking-holds/consume] failed to bind hold to auth user", bindErr);
      }
    }

    // Validate required provider forms before building the draft / forwarding.
    // This gives an early 400 without consuming the hold and without a
    // round-trip to /api/public/bookings.
    {
      const formResponses = providerFormResponses ?? {};
      const { data: activeForms } = await adminSupabase
        .from("provider_forms")
        .select("id, title, is_required, provider_form_fields(id, name, field_type, is_required)")
        .eq("provider_id", hold.provider_id)
        .eq("is_active", true);

      const formsWithFields = ((activeForms as Array<{
        id: string; title: string; is_required: boolean;
        provider_form_fields: Array<{ id: string; name: string; field_type: string; is_required: boolean }>;
      }> | null) ?? []).map((f) => ({ ...f, fields: f.provider_form_fields }));

      const missing = getMissingRequiredProviderFormField(formsWithFields, formResponses);
      if (missing) {
        await releaseHold();
        return errorResponse(
          `Please complete the required form: "${missing.formTitle}" (${missing.fieldName}).`,
          "PROVIDER_FORM_REQUIRED",
          400,
        );
      }
    }

    // Build booking draft from hold snapshot
    const snapshot = hold.booking_services_snapshot as Array<{
      offering_id: string;
      staff_id: string | null;
      duration_minutes: number;
      price: number;
      currency: string;
      scheduled_start_at: string;
      scheduled_end_at: string;
    }>;

    const services = flattenHoldServicesForGroupBooking(
      snapshot.map((s) => ({
        offering_id: s.offering_id,
        staff_id: s.staff_id,
      })),
      isGroupBooking === true ? groupParticipants ?? undefined : undefined,
    );

    // Normalize to ISO 8601 so /api/public/bookings Zod datetime() accepts it (DB may return different format)
    const selectedDatetime = new Date(hold.start_at).toISOString();

    const address = hold.address_snapshot as Record<string, any> | null;
    const addressFormatted =
      hold.location_type === "at_home" && address
        ? {
            line1: String(address.line1 ?? address.address_line1 ?? ""),
            line2: address.line2 as string | undefined,
            city: String(address.city ?? address.address_city ?? ""),
            state: (address.state ?? address.address_state) as string | undefined,
            country: String(address.country ?? address.address_country ?? ""),
            postal_code: (address.postal_code ?? address.address_postal_code) as string | undefined,
            latitude: address.latitude as number | undefined,
            longitude: address.longitude as number | undefined,
            apartment_unit: (address.apartment_unit ?? null) as string | null | undefined,
            building_name: (address.building_name ?? null) as string | null | undefined,
            floor_number: (address.floor_number ?? null) as string | null | undefined,
            access_codes: (address.access_codes ?? null) as Record<string, string> | null | undefined,
            parking_instructions: (address.parking_instructions ?? null) as string | null | undefined,
            location_landmarks: (address.location_landmarks ?? null) as string | null | undefined,
          }
        : undefined;

    const holdMeta = (hold.metadata as Record<string, any>) || {};
    const travelFeeFromHold = holdMeta.travel_fee != null ? Number(holdMeta.travel_fee) : 0;
    const availabilityTravelBufferFromHold =
      holdMeta.travel_buffer_minutes != null
        ? Number(holdMeta.travel_buffer_minutes)
        : holdMeta.availability_travel_buffer_minutes != null
          ? Number(holdMeta.availability_travel_buffer_minutes)
          : undefined;
    const resourceIdsFromHold = Array.isArray(holdMeta.resource_ids)
      ? (holdMeta.resource_ids as string[]).filter((id) => typeof id === "string")
      : undefined;
    const packageId = resolveConsumePackageId({
      body: bodyRecord,
      packageId: parsed.data.package_id,
      primaryPackageId: parsed.data.primary_package_id,
      holdMetaPackageId:
        typeof holdMeta.package_id === "string" ? holdMeta.package_id : null,
      holdMetaPrimaryPackageId:
        typeof holdMeta.primary_package_id === "string" ? holdMeta.primary_package_id : null,
    });

    const cc = clientInfo?.phoneCountryCode || "27";
    const normalizedClientInfo = clientInfo
      ? {
          firstName: clientInfo.firstName,
          lastName: clientInfo.lastName,
          email: clientInfo.email?.trim() || undefined,
          phone: clientInfo.phone
            ? normalizePhoneToE164(clientInfo.phone, cc) || clientInfo.phone.trim() || undefined
            : undefined,
        }
      : undefined;

    const draft: Record<string, any> = {
      provider_id: hold.provider_id,
      services,
      selected_datetime: selectedDatetime,
      location_type: hold.location_type,
      location_id: hold.location_type === "at_home" ? null : hold.location_id,
      address: addressFormatted,
      travel_fee: travelFeeFromHold,
      availability_travel_buffer_minutes:
        Number.isFinite(availabilityTravelBufferFromHold)
          ? availabilityTravelBufferFromHold
          : undefined,
      client_info: normalizedClientInfo ?? {
        firstName: user.user_metadata?.full_name?.split(" ")[0] ?? "Guest",
        lastName: user.user_metadata?.full_name?.split(" ").slice(1).join(" ") ?? "User",
        email: user.email ?? undefined,
        phone: user.user_metadata?.phone ?? undefined,
      },
      payment_method: paymentMethod ?? "card",
      payment_option: paymentOption ?? "deposit",
      payment_method_id: paymentMethodId ?? undefined,
      use_wallet: useWallet ?? false,
      save_card: saveCard ?? undefined,
      set_as_default: setAsDefault ?? undefined,
      gift_card_code: giftCardCode ?? null,
      booking_source: "online" as const,
      hold_id: holdId,
      addons: addons ?? undefined,
      special_requests: specialRequests ?? undefined,
      house_call_instructions: houseCallInstructions ?? undefined,
      tip_amount: tipAmount ?? undefined,
      promotion_code: promotionCode ?? undefined,
      reschedule_booking_id: rescheduleBookingId ?? undefined,
      customer_package_entitlement_id: customerPackageEntitlementId ?? undefined,
      loyalty_points_used: loyaltyPointsUsed ?? undefined,
      membership_plan_id: membershipPlanId ?? undefined,
      campaign_id: campaignId ?? undefined,
    };
    if (embedFlag === true) {
      draft.embed = true;
    }
    if (embedReturnUrl?.trim()) {
      draft.embed_return_url = embedReturnUrl.trim();
    }
    if (isGroupBooking === true && Array.isArray(groupParticipants) && groupParticipants.length > 0) {
      draft.is_group_booking = true;
      draft.group_participants = groupParticipants;
      draft.group_participants_include_primary = false;
      if (parsed.data.group_payment_mode === "split") {
        draft.group_payment_mode = "split";
      }
    }
    if (products && products.length > 0) {
      draft.products = products;
    }
    if (packageId) {
      draft.package_id = packageId;
    }
    const resourceIds = resourceIdsFromBody ?? resourceIdsFromHold;
    if (resourceIds && resourceIds.length > 0) {
      draft.resource_ids = resourceIds;
    }

    // Forward provider form responses so the downstream /api/public/bookings
    // server-side required-form validation sees them (otherwise it would
    // reject bookings for providers with required forms). They are also
    // persisted there via the `persist_forms` stage.
    if (providerFormResponses && Object.keys(providerFormResponses).length > 0) {
      draft.provider_form_responses = providerFormResponses;
    }

    if (
      subscribeRecurringReq?.enabled === true &&
      subscribeRecurringEligible({
        subscribe_recurring: { enabled: true, frequency: subscribeRecurringReq.frequency },
        reschedule_booking_id: rescheduleBookingId ?? null,
        is_group_booking: isGroupBooking,
        has_group_participants: Boolean(
          groupParticipants && Array.isArray(groupParticipants) && groupParticipants.length > 0,
        ),
      })
    ) {
      draft.subscribe_recurring = {
        enabled: true,
        frequency: subscribeRecurringReq.frequency,
      };
    }

    if (paystackCallbackUrl) {
      draft.paystack_callback_url = paystackCallbackUrl;
    }

    const { POST: createPublicBookingPost } = await import(
      "@/app/api/public/bookings/route"
    );
    const innerHeaders = new Headers(request.headers);
    innerHeaders.delete("content-length");
    innerHeaders.delete("transfer-encoding");
    innerHeaders.set("Content-Type", "application/json");
    if (idempotencyKey) innerHeaders.set("Idempotency-Key", idempotencyKey);
    const innerRequest = new NextRequest(new URL("/api/public/bookings", request.url), {
      method: "POST",
      headers: innerHeaders,
      body: JSON.stringify(draft),
    });
    let bookingRes: Response;
    try {
      bookingRes = await createPublicBookingPost(innerRequest);
    } catch (fetchErr) {
      await releaseHold();
      throw fetchErr;
    }

    const bookingData = await bookingRes.json();

    if (!bookingRes.ok) {
      const errMsg =
        bookingData?.error?.message ||
        `Booking failed (${bookingRes.status})`;
      await releaseHold();
      return handleApiError(
        new Error(errMsg),
        errMsg,
        bookingData?.error?.code || "BOOKING_FAILED",
        bookingRes.status
      );
    }

    const hostedPaymentUrl =
      typeof bookingData?.data?.payment_url === "string" && bookingData.data.payment_url.trim()
        ? bookingData.data.payment_url.trim()
        : null;

    // Mark hold as consumed (transition from `consuming` → `consumed`).
    await adminSupabase
      .from("booking_holds")
      .update({
        hold_status: "consumed",
        consuming_at: null,
        created_by_user_id: user.id,
        metadata: {
          ...((hold.metadata as Record<string, any>) || {}),
          booking_id: bookingData?.data?.booking_id,
          ...(hostedPaymentUrl ? { payment_url: hostedPaymentUrl } : {}),
          consumed_at: new Date().toISOString(),
        },
      })
      .eq("id", holdId)
      .eq("hold_status", "consuming");

    // Save custom field values for the new booking (user session has access via RLS)
    const bookingId = bookingData?.data?.booking_id;
    const rebookOfferId =
      typeof holdMeta.rebook_offer_id === "string" ? holdMeta.rebook_offer_id.trim() : "";
    if (bookingId && rebookOfferId) {
      const { markRebookOfferBooked } = await import("@/lib/bookings/rebook-offer-service");
      await markRebookOfferBooked(adminSupabase, rebookOfferId, bookingId);
    }
    if (bookingId && customFieldValues && Object.keys(customFieldValues).length > 0) {
      const { data: fields } = await supabase
        .from("custom_fields")
        .select("id, name")
        .eq("entity_type", "booking")
        .eq("is_active", true);
      const nameToId = new Map((fields || []).map((f) => [f.name, f.id]));
      for (const [name, value] of Object.entries(customFieldValues)) {
        const fieldId = nameToId.get(name);
        if (!fieldId) continue;
        await supabase.from("custom_field_values").upsert(
          {
            entity_type: "booking",
            entity_id: bookingId,
            custom_field_id: fieldId,
            value: value == null ? "" : String(value),
          },
          { onConflict: "entity_type,entity_id,custom_field_id" }
        );
      }
    }

    if (bookingId && providerFormResponses && Object.keys(providerFormResponses).length > 0) {
      await adminSupabase
        .from("bookings")
        .update({ provider_form_responses: providerFormResponses })
        .eq("id", bookingId);
    }

    let recurring_subscription:
      | { created: true }
      | { created: false; pending?: true; message?: string }
      | undefined;

    if (subscribeRecurringReq?.enabled === true) {
      if (!bookingId) {
        recurring_subscription = { created: false, message: "Booking was not created." };
      } else if (rescheduleBookingId) {
        recurring_subscription = { created: false, message: "Not available when rescheduling." };
      } else if (
        isGroupBooking === true &&
        Array.isArray(groupParticipants) &&
        groupParticipants.length > 0
      ) {
        recurring_subscription = { created: false, message: "Not available for group bookings." };
      } else if (bookingData?.data?.payment_url) {
        recurring_subscription = { created: false, pending: true };
      } else {
        const recurringPay = paymentMethod === "cash" ? "cash" : "card";
        const subResult = await insertCustomerRecurringSeriesFromPaidBooking({
          admin: adminSupabase,
          bookingId,
          customerId: user.id,
          frequency: subscribeRecurringReq.frequency,
          paymentMethod: recurringPay,
        });
        if (subResult.ok === false) {
          recurring_subscription = { created: false, message: subResult.message };
        } else {
          recurring_subscription = { created: true };
        }
      }
    }

    return successResponse({
      booking_id: bookingData?.data?.booking_id,
      booking_number: bookingData?.data?.booking_number,
      payment_url: bookingData?.data?.payment_url,
      payment_reference: bookingData?.data?.payment_reference,
      wallet_amount_applied: bookingData?.data?.wallet_amount_applied ?? 0,
      gift_card_amount_applied: bookingData?.data?.gift_card_amount_applied ?? 0,
      paystack_amount: bookingData?.data?.paystack_amount ?? 0,
      reschedule_credit: bookingData?.data?.reschedule_credit ?? 0,
      ...(recurring_subscription ? { recurring_subscription } : {}),
    });
  } catch (error) {
    // Best-effort release of any `consuming` lease so the customer can retry
    // without waiting for the expiry cron.
    if (holdIdForRelease && adminSupabaseForRelease) {
      try {
        await (adminSupabaseForRelease.rpc as any)(
          "release_booking_hold_from_consume",
          { p_hold_id: holdIdForRelease },
        );
      } catch (releaseErr) {
        console.warn("[booking-holds/consume] failed to release hold on error", releaseErr);
      }
    }
    return handleApiError(error, "Failed to complete booking");
  }
}
