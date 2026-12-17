import { NextRequest, after } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { getBookingsAdminClient } from "@/lib/bookings/bookings-admin-write";
import { getProviderIdForUser, successResponse, notFoundResponse, handleApiError, errorResponse } from "@/lib/supabase/api-helpers";
import { requirePermission } from "@/lib/auth/requirePermission";
import { hasPermission } from "@/lib/auth/permissions";
import { redactBookingCustomerContact } from "@/lib/provider/redact-booking-customer-contact";
import { assertProviderUserCanAccessBookingBranch } from "@/lib/provider-booking/booking-branch-access";
import { generateOTP, getOTPExpiry } from "@/lib/otp/generator";
import { notifyProviderArrived } from "@/lib/notifications/notification-service";
import { generateVerificationCode, getQRCodeExpiry, type QRCodeData } from "@/lib/qr/generator";
import { getVerificationSettings } from "@/lib/platform-settings";
import type { Booking } from "@/types/beautonomi";
import { assertCalendarScopeAllowsBooking } from "@/lib/auth/calendar-scope";

/**
 * Fire the customer "provider arrived" notification and log failures instead
 * of swallowing them silently — mirrors the try/catch + result-check pattern
 * used by start-service/complete-service so arrived pushes are as reliable
 * as the rest of the booking lifecycle.
 */
function scheduleArrivalSideEffects(params: {
  bookingId: string;
  hasOtp: boolean;
  tenantId?: string | null;
  customer?: {
    id: string;
    full_name?: string | null;
    email?: string | null;
    phone?: string | null;
  } | null;
  bookingNumber?: string | null;
  scheduledAt?: string | null;
  providerName?: string | null;
  supabaseAdmin: ReturnType<typeof getSupabaseAdmin>;
}): void {
  const {
    bookingId,
    hasOtp,
    tenantId,
    customer,
    bookingNumber,
    scheduledAt,
    providerName,
    supabaseAdmin,
  } = params;
  after(async () => {
    await notifyArrivedAndLog(bookingId, hasOtp, tenantId ?? null);
    if (!customer?.id) return;
    try {
      const { shouldDeliverGuestLinkForCustomer, deliverGuestBookingLink } = await import(
        "@/lib/portal/guest-booking-link-delivery"
      );
      if (await shouldDeliverGuestLinkForCustomer(supabaseAdmin, customer.id)) {
        await deliverGuestBookingLink({
          supabaseAdmin,
          bookingId,
          bookingNumber: bookingNumber ?? null,
          scheduledAt: scheduledAt ?? null,
          customerId: customer.id,
          customerName: customer.full_name || "Guest",
          customerEmail: customer.email || null,
          customerPhone: customer.phone || null,
          providerName: providerName || "Provider",
          tenantId: tenantId ?? null,
          templateKey: "guest_arrival_verification",
        });
      }
    } catch (guestArrivalErr) {
      console.warn("Guest arrival portal link:", guestArrivalErr);
    }
  });
}

async function notifyArrivedAndLog(
  bookingId: string,
  hasOtp: boolean,
  tenantId?: string | null,
): Promise<void> {
  try {
    const { customerBookingChannels } = await import(
      "@/lib/notifications/customer-booking-channels"
    );
    const result = await notifyProviderArrived(
      bookingId,
      { hasOtp },
      await customerBookingChannels(tenantId ?? null),
    );
    if (!result?.success) {
      console.error("[arrive] notifyProviderArrived did not succeed:", {
        bookingId,
        error: (result as { error?: string } | undefined)?.error,
      });
    }
  } catch (notifyErr) {
    console.error("[arrive] notifyProviderArrived threw:", bookingId, notifyErr);
  }
}

/**
 * POST /api/provider/bookings/[id]/arrive
 * 
 * Mark provider as arrived and generate OTP for customer verification
 * Only for at-home bookings
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const permissionCheck = await requirePermission("edit_appointments", request);
    if (!permissionCheck.authorized) {
      return permissionCheck.response!;
    }
    const { user } = permissionCheck;
    const canViewClients =
      user.role === "superadmin" ||
      (await hasPermission(user.id, "view_clients", undefined, request));

    const supabase = await getSupabaseServer(request);
    const { id } = await params;
    const body = await request.json();
    const { latitude, longitude } = body; // Optional: provider's current location

    // Get provider ID
    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    const scopeGate = await assertCalendarScopeAllowsBooking(supabase, user.id, providerId, id, request);
    if (scopeGate.allowed === false) return scopeGate.response;

    // Get provider business name
    const { data: provider } = await supabase
      .from("providers")
      .select("business_name")
      .eq("id", providerId)
      .single();

    const providerData = provider as any;

    // Get booking details
    const { data: booking, error: bookingError } = await supabase
      .from("bookings")
      .select(`
        *,
        customers:users!bookings_customer_id_fkey(id, full_name, email, phone)
      `)
      .eq("id", id)
      .eq("provider_id", providerId)
      .single();

    if (bookingError || !booking) {
      return notFoundResponse("Booking not found");
    }

    const supabaseAdminArrive = getSupabaseAdmin();
    const branchAccess = await assertProviderUserCanAccessBookingBranch(
      supabaseAdminArrive,
      user.id,
      user.role,
      providerId,
      (booking as { location_id?: string | null }).location_id ?? null
    );
    if (branchAccess.allowed === false) {
      return errorResponse(branchAccess.message, "FORBIDDEN", 403);
    }

    const bookingData = booking as any;

    // Only allow for at-home bookings
    if (bookingData.location_type !== "at_home") {
      return errorResponse("This endpoint is only for at-home bookings", "INVALID_REQUEST", 400);
    }

    // Confirmed / booked, or already en route
    if (
      bookingData.status !== "confirmed" &&
      bookingData.status !== "booked" &&
      bookingData.current_stage !== "provider_on_way" &&
      bookingData.current_stage !== "provider_arrived"
    ) {
      return errorResponse("Booking must be confirmed before marking arrival", "INVALID_STATUS", 400);
    }

    if (
      bookingData.current_stage === "provider_arrived" &&
      bookingData.provider_arrived_at
    ) {
      const qrExpiresAtMs = bookingData.qr_code_expires_at
        ? new Date(bookingData.qr_code_expires_at).getTime()
        : null;
      const storedQrValid = qrExpiresAtMs == null || qrExpiresAtMs > Date.now();
      return successResponse({
        booking: redactBookingCustomerContact(bookingData, canViewClients) as Booking,
        already_arrived: true,
        otp: null,
        qr_code: storedQrValid ? (bookingData.qr_code_data ?? null) : null,
        verification_code: storedQrValid ? (bookingData.qr_code_verification_code ?? null) : null,
        message: "Provider already marked as arrived",
      });
    }

    // Get platform verification settings
    const verificationSettings = await getVerificationSettings();
    const { otp_enabled, qr_code_enabled, require_verification } = verificationSettings;

    // If verification is not required, just mark as arrived without OTP/QR code
    if (!require_verification) {
      // Create booking event
      const { error: eventError } = await supabase
        .from("booking_events")
        .insert({
          booking_id: id,
          event_type: "provider_arrived",
          event_data: {
            location: latitude && longitude ? { lat: latitude, lng: longitude } : null,
            arrived_at: new Date().toISOString(),
            verification_method: "simple_confirmation",
          },
          created_by: user.id,
        });

      if (eventError) {
        throw eventError;
      }

      // Update booking - simple confirmation; set provider_arrived_at for status/ETA UI
      const arriveUpdate: Record<string, unknown> = {
        current_stage: "provider_arrived",
        provider_arrived_at: new Date().toISOString(),
        arrival_otp_verified: true,
        qr_code_verified: true,
        updated_at: new Date().toISOString(),
      };
      if (latitude != null && longitude != null) {
        arriveUpdate.provider_location = { latitude, longitude };
      }
      const bookingsAdmin = getBookingsAdminClient();
      const { error: updateError } = await bookingsAdmin
        .from("bookings")
        .update(arriveUpdate)
        .eq("id", id)
        .eq("provider_id", providerId);

      if (updateError) {
        throw updateError;
      }

      scheduleArrivalSideEffects({
        bookingId: id,
        hasOtp: false,
        tenantId: (bookingData as { tenant_id?: string | null }).tenant_id ?? null,
        customer: bookingData.customers ?? null,
        bookingNumber: bookingData.booking_number,
        scheduledAt: bookingData.scheduled_at,
        providerName: providerData?.business_name,
        supabaseAdmin: supabaseAdminArrive,
      });

      // Fetch updated booking
      const { data: updatedBooking } = await supabase
        .from("bookings")
        .select("*")
        .eq("id", id)
        .single();

      return successResponse({
        booking: updatedBooking as Booking,
        otp: null,
        qr_code: null,
        verification_code: null,
        message: "Arrival confirmed (simple confirmation mode)",
      });
    }

    // Verification is required - generate OTP and/or QR code based on settings
    // Validate that at least one verification method is enabled
    if (!otp_enabled && !qr_code_enabled) {
      // If both are disabled but verification is required, this is an invalid state
      // Fall back to simple confirmation
      console.warn("Verification required but both OTP and QR code are disabled. Using simple confirmation.");
      // Continue with simple confirmation logic below
    }

    let otp: string | null = null;
    let otpExpiresAt: Date | null = null;
    if (otp_enabled) {
      otp = generateOTP();
      otpExpiresAt = getOTPExpiry();
    }

    // Generate QR code if enabled
    let qrVerificationCode: string | null = null;
    let qrExpiresAt: Date | null = null;
    let qrCodeData: QRCodeData | null = null;
    if (qr_code_enabled) {
      qrVerificationCode = generateVerificationCode();
      qrExpiresAt = getQRCodeExpiry();
      qrCodeData = {
        booking_id: id,
        booking_number: bookingData.booking_number,
        verification_code: qrVerificationCode,
        expires_at: qrExpiresAt.toISOString(),
        type: "arrival_verification",
      };
    }

    // If both verification methods are disabled, treat as simple confirmation
    if (!otp_enabled && !qr_code_enabled) {
      const arriveUpdate: Record<string, unknown> = {
        current_stage: "provider_arrived",
        provider_arrived_at: new Date().toISOString(),
        arrival_otp_verified: true,
        qr_code_verified: true,
        updated_at: new Date().toISOString(),
      };
      if (latitude != null && longitude != null) {
        arriveUpdate.provider_location = { latitude, longitude };
      }
      const bookingsAdminFallback = getBookingsAdminClient();
      const { error: updateError } = await bookingsAdminFallback
        .from("bookings")
        .update(arriveUpdate)
        .eq("id", id)
        .eq("provider_id", providerId);

      if (updateError) {
        throw updateError;
      }

      scheduleArrivalSideEffects({
        bookingId: id,
        hasOtp: false,
        tenantId: (bookingData as { tenant_id?: string | null }).tenant_id ?? null,
        customer: bookingData.customers ?? null,
        bookingNumber: bookingData.booking_number,
        scheduledAt: bookingData.scheduled_at,
        providerName: providerData?.business_name,
        supabaseAdmin: supabaseAdminArrive,
      });

      // Fetch updated booking
      const { data: updatedBooking } = await supabase
        .from("bookings")
        .select("*")
        .eq("id", id)
        .single();

      return successResponse({
        booking: updatedBooking as Booking,
        otp: null,
        qr_code: null,
        verification_code: null,
        message: "Arrival confirmed (simple confirmation mode - verification methods disabled)",
      });
    }

    // Create booking event
    const { error: eventError } = await supabase
      .from("booking_events")
      .insert({
        booking_id: id,
        event_type: "provider_arrived",
        event_data: {
          otp_sent: !!otp,
          qr_code_generated: !!qrCodeData,
          location: latitude && longitude ? { lat: latitude, lng: longitude } : null,
          arrived_at: new Date().toISOString(),
        },
        created_by: user.id,
      });

    if (eventError) {
      throw eventError;
    }

    // Create OTP sent event if OTP is enabled
    if (otp_enabled && otp && otpExpiresAt) {
      await supabase
        .from("booking_events")
        .insert({
          booking_id: id,
          event_type: "otp_sent",
          event_data: {
            otp_sent: true,
            expires_at: otpExpiresAt.toISOString(),
          },
          created_by: user.id,
        });
    }

    // Create QR code generated event if QR code is enabled
    if (qr_code_enabled && qrCodeData && qrExpiresAt) {
      await supabase
        .from("booking_events")
        .insert({
          booking_id: id,
          event_type: "qr_code_generated",
          event_data: {
            qr_code: qrCodeData,
            expires_at: qrExpiresAt.toISOString(),
          },
          created_by: user.id,
        });
    }

    // Update booking with OTP and/or QR code based on settings; set provider_arrived_at for status/ETA UI
    const updateData: any = {
      current_stage: "provider_arrived",
      provider_arrived_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    if (latitude != null && longitude != null) {
      updateData.provider_location = { latitude, longitude };
    }

    if (otp_enabled && otp && otpExpiresAt) {
      updateData.arrival_otp = otp;
      updateData.arrival_otp_expires_at = otpExpiresAt.toISOString();
      updateData.arrival_otp_verified = false;
    } else {
      // If OTP is disabled, clear OTP fields
      updateData.arrival_otp = null;
      updateData.arrival_otp_expires_at = null;
      updateData.arrival_otp_verified = false;
    }

    if (qr_code_enabled && qrCodeData && qrVerificationCode && qrExpiresAt) {
      updateData.qr_code_data = qrCodeData;
      updateData.qr_code_verification_code = qrVerificationCode;
      updateData.qr_code_expires_at = qrExpiresAt.toISOString();
      updateData.qr_code_verified = false;
    } else {
      // If QR code is disabled, clear QR code fields
      updateData.qr_code_data = null;
      updateData.qr_code_verification_code = null;
      updateData.qr_code_expires_at = null;
      updateData.qr_code_verified = false;
    }

    const bookingsAdmin = getBookingsAdminClient();
    const { error: updateError } = await bookingsAdmin
      .from("bookings")
      .update(updateData)
      .eq("id", id)
      .eq("provider_id", providerId);

    if (updateError) {
      throw updateError;
    }

    const customer = bookingData.customers;

    scheduleArrivalSideEffects({
      bookingId: id,
      hasOtp: !!(otp_enabled && otp),
      tenantId: (bookingData as { tenant_id?: string | null }).tenant_id ?? null,
      customer: customer ?? null,
      bookingNumber: bookingData.booking_number,
      scheduledAt: bookingData.scheduled_at,
      providerName: providerData?.business_name,
      supabaseAdmin: supabaseAdminArrive,
    });

    // Fetch updated booking
    const { data: updatedBooking } = await supabase
      .from("bookings")
      .select("*")
      .eq("id", id)
      .single();

    // Customer-holds-PIN: do not return otp to provider; customer shows code, provider enters it
    return successResponse({
      booking: updatedBooking as Booking,
      qr_code: qrCodeData, // Return QR code data (null if disabled) for QR flow
      verification_code: qrVerificationCode,
      message: !require_verification
        ? "Arrival confirmed (simple confirmation mode)"
        : otp_enabled && qr_code_enabled && otp && qrCodeData
        ? "Code sent to customer. Ask them for the code and enter it below."
        : otp_enabled && otp
        ? "Code sent to customer. Ask them for the code and enter it below."
        : qr_code_enabled && qrCodeData
        ? "QR code generated for verification."
        : "Arrival marked. No verification required.",
    });
  } catch (error) {
    return handleApiError(error, "Failed to mark provider as arrived");
  }
}
