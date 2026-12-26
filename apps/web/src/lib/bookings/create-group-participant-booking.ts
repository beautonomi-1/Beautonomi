import type { SupabaseClient } from "@supabase/supabase-js";
import { addMinutes } from "date-fns";
import { addMoney, computeVat, multiplyMoney, subtractMoney } from "@beautonomi/utils";
import { ensureWalkInCustomerLinkedForProductSale } from "@/lib/provider/ensure-walk-in-customer-for-product-sale";
import { resolveProviderVat } from "@/lib/tax/resolve-provider-vat";
import {
  allocateGroupPackageDiscount,
  validateAndPriceGroupPackage,
} from "@/lib/bookings/group-booking-package-pricing";

export type GroupParticipantBookingInput = {
  customerId: string;
  serviceId: string | null;
  serviceName?: string | null;
  price: number;
  durationMinutes: number;
  addons?: unknown[];
  staffId?: string | null;
  notes?: string | null;
  products?: unknown[];
  /**
   * Package discount allocated to this participant. `price` already includes
   * add-ons, so the discount is stored separately and subtracted from the total.
   */
  discountAmount?: number;
  /**
   * When true, the session travel fee (`GroupSessionContext.travelFee`) is added
   * to this child booking's total and stored on `bookings.travel_fee`. Used for
   * the primary participant (the "key person" who pays for the whole group) so
   * the at-home travel fee is actually collected via mark_paid and refundable —
   * instead of being stranded on `group_bookings.travel_fee` with no invoice.
   */
  includeSessionTravelFee?: boolean;
};

export type GroupSessionContext = {
  providerId: string;
  groupBookingId: string;
  groupRef: string;
  scheduledAt: string;
  staffId: string | null;
  locationId: string | null;
  locationType: "at_home" | "at_salon";
  address?: {
    line1?: string | null;
    city?: string | null;
    state?: string | null;
    country?: string | null;
    postal_code?: string | null;
    latitude?: number | null;
    longitude?: number | null;
  };
  travelFee?: number;
  currency: string;
  tenantId?: string | null;
};

/**
 * Creates a child `bookings` row for a group participant so customers can see
 * the appointment in GET /api/me/bookings and receive notifications.
 */
export async function createGroupParticipantChildBooking(
  admin: SupabaseClient,
  session: GroupSessionContext,
  participant: GroupParticipantBookingInput
): Promise<{ bookingId: string } | { error: string }> {
  const offeringId = participant.serviceId;
  if (!offeringId) {
    return { error: "Participant service is required to create a booking" };
  }

  const startAt = new Date(session.scheduledAt);
  if (Number.isNaN(startAt.getTime())) {
    return { error: "Invalid scheduled_at" };
  }

  const duration = Math.max(1, participant.durationMinutes || 60);
  const endAt = addMinutes(startAt, duration);
  const price = Math.max(0, Number(participant.price) || 0);
  const locType = session.locationType === "at_home" ? "at_home" : "at_salon";
  // The session travel fee is charged once, on the primary participant's booking
  // (the key person who pays for the group). Other participants carry only their
  // own service price so per-person receipts stay correct.
  const travelFee =
    participant.includeSessionTravelFee && locType === "at_home"
      ? Math.max(0, Number(session.travelFee) || 0)
      : 0;
  const addonRows = Array.isArray(participant.addons) ? participant.addons : [];
  const addonTotal = addonRows.reduce<number>((sum, row) => {
    if (!row || typeof row !== "object") return sum;
    const priceVal = Number((row as { price?: unknown }).price ?? 0);
    return addMoney(sum, Number.isFinite(priceVal) ? Math.max(0, priceVal) : 0);
  }, 0);
  // `price` is the participant service total and already includes add-ons
  // (server pricing and booking_participants.price). Adding add-ons again
  // double-charges the customer.
  const productRowsForTotal = Array.isArray(participant.products) ? participant.products : [];
  const productTotal = productRowsForTotal.reduce<number>((sum, row) => {
    if (!row || typeof row !== "object") return sum;
    const r = row as Record<string, unknown>;
    const quantity = Math.max(1, Number(r.quantity ?? 1) || 1);
    const unitPrice = Math.max(0, Number(r.unit_price ?? r.unitPrice ?? 0) || 0);
    const line = Math.max(
      0,
      Number(r.total_price ?? r.totalPrice ?? multiplyMoney(unitPrice, quantity)) || 0,
    );
    return addMoney(sum, line);
  }, 0);
  const merchandiseSubtotal = addMoney(price, productTotal);
  const discountAmount = Math.min(
    merchandiseSubtotal,
    Math.max(0, Number(participant.discountAmount) || 0),
  );
  const netMerchandise = Math.max(0, subtractMoney(merchandiseSubtotal, discountAmount));
  const serviceLinePrice = Math.max(0, subtractMoney(price, addonTotal));
  const { data: providerVatRow } = await admin
    .from("providers")
    .select(
      "tenant_id, tax_rate_percent, tax_inclusive, is_vat_registered, vat_number",
    )
    .eq("id", session.providerId)
    .maybeSingle();
  const providerVat = await resolveProviderVat(admin, providerVatRow ?? {});
  const vatSplit = computeVat({
    baseAmount: netMerchandise,
    ratePercent: providerVat.ratePercent,
    inclusive: providerVat.inclusive,
    currency: session.currency,
  });
  const taxAmount = providerVat.registered ? vatSplit.taxAmount : 0;
  const taxRate = providerVat.registered ? providerVat.ratePercent : 0;
  const serviceGross =
    providerVat.inclusive || !providerVat.registered ? netMerchandise : vatSplit.grossAmount;
  const totalAmount = addMoney(serviceGross, travelFee);

  const noteTrim =
    typeof participant.notes === "string" && participant.notes.trim().length > 0
      ? participant.notes.trim()
      : null;
  const specialRequests = noteTrim
    ? `Group booking ${session.groupRef}: ${noteTrim}`
    : `Group booking ${session.groupRef}`;

  const bookingData: Record<string, unknown> = {
    provider_id: session.providerId,
    customer_id: participant.customerId,
    booking_number: "",
    ...(session.tenantId ? { tenant_id: session.tenantId } : {}),
    scheduled_at: session.scheduledAt,
    location_type: locType,
    location_id: locType === "at_salon" ? session.locationId : null,
    booking_source: "provider",
    address_line1: locType === "at_home" ? session.address?.line1 ?? null : null,
    address_city: locType === "at_home" ? session.address?.city ?? null : null,
    address_state: locType === "at_home" ? session.address?.state ?? null : null,
    address_country: locType === "at_home" ? session.address?.country ?? null : null,
    address_postal_code: locType === "at_home" ? session.address?.postal_code ?? null : null,
    address_latitude:
      locType === "at_home" && session.address?.latitude != null
        ? Number(session.address.latitude)
        : null,
    address_longitude:
      locType === "at_home" && session.address?.longitude != null
        ? Number(session.address.longitude)
        : null,
    subtotal: merchandiseSubtotal,
    discount_amount: discountAmount,
    promotion_discount_amount: 0,
    membership_discount_amount: 0,
    tax_amount: taxAmount,
    tax_rate: taxRate,
    tax_inclusive: providerVat.inclusive,
    provider_vat_number_snapshot: providerVat.vatNumber,
    tip_amount: 0,
    total_amount: totalAmount,
    currency: session.currency,
    status: "confirmed",
    payment_status: "pending",
    special_requests: specialRequests,
    loyalty_points_earned: 0,
    travel_fee: travelFee,
    group_booking_id: session.groupBookingId,
    is_group_booking: true,
  };

  // Direct insert: parent group session already passed availability checks;
  // RPC locking would reject overlapping participant slots on the same staff/time.
  const { data: insertedBooking, error: insertError } = await admin
    .from("bookings")
    .insert(bookingData)
    .select("id")
    .single();

  if (insertError || !insertedBooking?.id) {
    const msg =
      (insertError as { message?: string } | null)?.message ??
      "Failed to create participant booking";
    return { error: msg };
  }

  const id = String(insertedBooking.id);
  const staffId =
    (typeof participant.staffId === "string" && participant.staffId.trim()) ||
    session.staffId ||
    null;

  const { error: bsError } = await admin.from("booking_services").insert({
    booking_id: id,
    offering_id: offeringId,
    staff_id: staffId,
    duration_minutes: duration,
    price: serviceLinePrice,
    currency: session.currency,
    scheduled_start_at: startAt.toISOString(),
    scheduled_end_at: endAt.toISOString(),
  });

  if (bsError) {
    await admin.from("bookings").delete().eq("id", id);
    return { error: bsError.message ?? "Failed to create participant service line" };
  }

  try {
    const { assignResourcesToBooking, checkResourceAvailability, getRequiredResourcesForOffering } =
      await import("@/lib/resources/assignment");
    const required = await getRequiredResourcesForOffering(admin, offeringId, session.locationType);
    if (required.length > 0) {
      const resourceCheck = await checkResourceAvailability(admin, required, startAt, endAt, id);
      if (!resourceCheck.available) {
        await admin.from("bookings").delete().eq("id", id);
        return {
          error: "A required room or piece of equipment is full for this time. Choose another time.",
        };
      }
      await assignResourcesToBooking(
        admin,
        required.map((resourceId) => ({
          booking_id: id,
          resource_id: resourceId,
          scheduled_start_at: startAt.toISOString(),
          scheduled_end_at: endAt.toISOString(),
        })),
      );
    }
  } catch (resourceErr) {
    await admin.from("bookings").delete().eq("id", id);
    console.warn("[group participant] resource assignment failed", resourceErr);
    return {
      error: "A required room or piece of equipment is full for this time. Choose another time.",
    };
  }

  if (addonRows.length > 0) {
    const bookingAddonsData = addonRows
      .map((row) => {
        if (!row || typeof row !== "object") return null;
        const r = row as Record<string, unknown>;
        const addonId =
          (typeof r.addon_id === "string" && r.addon_id) ||
          (typeof r.addonId === "string" && r.addonId) ||
          (typeof r.id === "string" && r.id) ||
          null;
        if (!addonId) return null;
        const addonName =
          (typeof r.addon_name === "string" && r.addon_name) ||
          (typeof r.name === "string" && r.name) ||
          "Add-on";
        const addonPrice = Math.max(0, Number(r.price ?? 0) || 0);
        return {
          booking_id: id,
          addon_id: addonId,
          addon_name: addonName,
          quantity: 1,
          price: addonPrice,
          currency: session.currency,
        };
      })
      .filter(Boolean);
    if (bookingAddonsData.length > 0) {
      const { error: baError } = await admin.from("booking_addons").insert(bookingAddonsData);
      if (baError) {
        await admin.from("bookings").delete().eq("id", id);
        return { error: baError.message ?? "Failed to create participant add-ons" };
      }
    }
  }

  const productRows = Array.isArray(participant.products) ? participant.products : [];
  if (productRows.length > 0) {
    const bookingProductsData = productRows
      .map((row) => {
        if (!row || typeof row !== "object") return null;
        const r = row as Record<string, unknown>;
        const productId =
          (typeof r.product_id === "string" && r.product_id) ||
          (typeof r.productId === "string" && r.productId) ||
          null;
        if (!productId) return null;
        const quantity = Math.max(1, Number(r.quantity ?? 1) || 1);
        const unitPrice = Math.max(0, Number(r.unit_price ?? r.unitPrice ?? 0) || 0);
        const totalPrice = Math.max(
          0,
          Number(r.total_price ?? r.totalPrice ?? multiplyMoney(unitPrice, quantity)) || 0,
        );
        return {
          booking_id: id,
          product_id: productId,
          product_variant_id:
            (typeof r.product_variant_id === "string" && r.product_variant_id) ||
            (typeof r.productVariantId === "string" && r.productVariantId) ||
            null,
          quantity,
          unit_price: unitPrice,
          total_price: totalPrice,
          currency: session.currency,
          staff_id: null,
        };
      })
      .filter(Boolean);
    if (bookingProductsData.length > 0) {
      const { error: bpError } = await admin.from("booking_products").insert(bookingProductsData);
      if (bpError) {
        await admin.from("bookings").delete().eq("id", id);
        return { error: bpError.message ?? "Failed to create participant products" };
      }
    }
  }

  return { bookingId: id };
}

export type AutoInvoiceInlineParticipantsResult = {
  /** How many roster-only participants were turned into child bookings. */
  createdCount: number;
  /** Participants that could not be invoiced, with the reason (e.g. no service). */
  skipped: { participantId: string; reason: string }[];
};

/**
 * Self-heal for group payment: a group can carry "roster-only" participants —
 * `booking_participants` rows with `booking_id IS NULL` (created via the web
 * walk-in flow or inline participant adds, migration 485). Payment attaches to
 * child `bookings`, so a group with only roster rows hits `NOT_INVOICED` and the
 * provider has no way forward. This creates the missing per-participant child
 * bookings (the "invoices") so `mark_paid` can record payment end-to-end.
 *
 * Scope it to groups that have ZERO child bookings: that is exactly the
 * `NOT_INVOICED` case, and it deliberately avoids customer-side online group
 * bookings (which always carry a primary child booking + guest roster rows that
 * must NOT be charged separately).
 */
export async function autoInvoiceInlineGroupParticipants(
  admin: SupabaseClient,
  opts: {
    groupId: string;
    providerId: string;
    staffUserId: string;
    tenantId: string | null;
    currency: string;
  },
): Promise<AutoInvoiceInlineParticipantsResult> {
  const result: AutoInvoiceInlineParticipantsResult = { createdCount: 0, skipped: [] };

  const { data: group, error: groupErr } = await admin
    .from("group_bookings")
    .select(
      "id, ref_number, scheduled_at, service_id, staff_id, location_id, location_type, address_line1, address_city, address_state, address_country, address_postal_code, address_latitude, address_longitude, travel_fee, duration_minutes, products, package_id",
    )
    .eq("id", opts.groupId)
    .eq("provider_id", opts.providerId)
    .maybeSingle();
  if (groupErr || !group) return result;

  const g = group as Record<string, unknown>;

  const { data: allParticipants, error: pErr } = await admin
    .from("booking_participants")
    .select(
      "id, booking_id, customer_id, participant_name, participant_phone, participant_email, service_id, service_name, price, duration_minutes, addons, is_primary_contact",
    )
    .eq("group_booking_id", opts.groupId);
  const participants = (allParticipants ?? []).filter(
    (row) => !(row as { booking_id?: string | null }).booking_id,
  );
  if (pErr || participants.length === 0) return result;

  const alreadyLinkedIds = (allParticipants ?? [])
    .map((row) => (row as { booking_id?: string | null }).booking_id)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  let productsAlreadyInvoiced = false;
  let travelAlreadyInvoiced = false;
  if (alreadyLinkedIds.length > 0) {
    const { data: existingChildren } = await admin
      .from("bookings")
      .select("id, booking_source, travel_fee")
      .in("id", alreadyLinkedIds);
    if (
      (existingChildren ?? []).some(
        (row) => String((row as { booking_source?: string | null }).booking_source ?? "") === "online",
      )
    ) {
      return result;
    }
    travelAlreadyInvoiced = (existingChildren ?? []).some(
      (row) => Number((row as { travel_fee?: unknown }).travel_fee ?? 0) > 0.009,
    );
    const { data: existingProducts } = await admin
      .from("booking_products")
      .select("id")
      .in("booking_id", alreadyLinkedIds)
      .limit(1);
    productsAlreadyInvoiced = (existingProducts ?? []).length > 0;
  }

  // The session travel fee is charged once, on the key payer's booking. Prefer
  // the explicit primary contact; fall back to the first participant so an
  // at-home travel fee is never stranded uncollected.
  const primaryParticipantId = (() => {
    const rosterRows = allParticipants ?? participants;
    const explicit = rosterRows.find(
      (row) => (row as Record<string, unknown>).is_primary_contact === true,
    );
    const chosen = explicit ?? participants[0];
    return chosen ? String((chosen as Record<string, unknown>).id) : null;
  })();

  const locationType = g.location_type === "at_home" ? "at_home" : "at_salon";
  const session: GroupSessionContext = {
    providerId: opts.providerId,
    groupBookingId: String(g.id),
    groupRef: String(g.ref_number ?? g.id),
    scheduledAt: String(g.scheduled_at),
    staffId: (g.staff_id as string | null) ?? null,
    locationId: (g.location_id as string | null) ?? null,
    locationType,
    address:
      locationType === "at_home"
        ? {
            line1: (g.address_line1 as string | null) ?? null,
            city: (g.address_city as string | null) ?? null,
            state: (g.address_state as string | null) ?? null,
            country: (g.address_country as string | null) ?? null,
            postal_code: (g.address_postal_code as string | null) ?? null,
            latitude: g.address_latitude != null ? Number(g.address_latitude) : null,
            longitude: g.address_longitude != null ? Number(g.address_longitude) : null,
          }
        : undefined,
    travelFee: Number(g.travel_fee ?? 0),
    currency: opts.currency,
    tenantId: opts.tenantId,
  };

  const wantsTravelFee =
    locationType === "at_home" && Number(g.travel_fee ?? 0) > 0 && !travelAlreadyInvoiced;
  let travelFeeApplied = false;
  let productsApplied = productsAlreadyInvoiced;
  const createdBookingIds: string[] = [];
  const groupProducts = productsAlreadyInvoiced ? [] : Array.isArray(g.products) ? g.products : [];
  const roster = allParticipants ?? participants;
  const participantTotal = roster.reduce(
    (sum, row) => addMoney(sum, Math.max(0, Number((row as { price?: unknown }).price) || 0)),
    0,
  );
  let packageDiscount = 0;
  if (g.package_id) {
    const pkgPricing = await validateAndPriceGroupPackage({
      supabaseAdmin: admin,
      providerId: opts.providerId,
      packageId: String(g.package_id),
      locationType,
      locationId: (g.location_id as string | null) ?? null,
      participantRows: roster as Array<Record<string, unknown>>,
      fallbackServiceId: (g.service_id as string | null) ?? null,
      productRows: (Array.isArray(g.products) ? g.products : []) as Array<Record<string, unknown>>,
      participantTotal,
    });
    if (pkgPricing.ok) packageDiscount = pkgPricing.packageDiscount;
  }
  const discountShares = allocateGroupPackageDiscount(
    roster.map((row) => Math.max(0, Number((row as { price?: unknown }).price) || 0)),
    packageDiscount,
  );
  const discountByParticipantId = new Map<string, number>();
  roster.forEach((row, index) => {
    discountByParticipantId.set(String((row as { id: string }).id), discountShares[index] ?? 0);
  });

  for (const raw of participants) {
    const p = raw as Record<string, unknown>;
    const participantId = String(p.id);
    const serviceId =
      (p.service_id as string | null) || (g.service_id as string | null) || null;
    if (!serviceId) {
      result.skipped.push({ participantId, reason: "missing_service" });
      continue;
    }

    let customerId = (p.customer_id as string | null) || null;
    if (!customerId) {
      const name = (p.participant_name as string | null) ?? null;
      const phone = (p.participant_phone as string | null) ?? null;
      if (!name && !phone) {
        result.skipped.push({ participantId, reason: "missing_customer" });
        continue;
      }
      const walkIn = await ensureWalkInCustomerLinkedForProductSale({
        supabaseAdmin: admin,
        providerId: opts.providerId,
        staffUserId: opts.staffUserId,
        walletCurrency: opts.currency,
        customerName: name,
        customerPhone: phone,
      });
      if (!walkIn.ok) {
        const reason =
          (walkIn as { message?: string }).message ?? "Could not create walk-in customer.";
        result.skipped.push({ participantId, reason });
        continue;
      }
      customerId = walkIn.customerId;
    }

    const carriesTravelFee = wantsTravelFee && participantId === primaryParticipantId;
    const created = await createGroupParticipantChildBooking(admin, session, {
      customerId,
      serviceId,
      serviceName: (p.service_name as string | null) ?? null,
      price: Number(p.price ?? 0) || 0,
      durationMinutes: Number(p.duration_minutes ?? g.duration_minutes ?? 60) || 60,
      addons: Array.isArray(p.addons) ? (p.addons as unknown[]) : [],
      products: participantId === primaryParticipantId ? groupProducts : [],
      discountAmount: discountByParticipantId.get(participantId) ?? 0,
      includeSessionTravelFee: carriesTravelFee,
    });
    if ("error" in created) {
      result.skipped.push({ participantId, reason: created.error });
      continue;
    }
    if (carriesTravelFee) travelFeeApplied = true;
    if (participantId === primaryParticipantId && groupProducts.length > 0) productsApplied = true;
    createdBookingIds.push(created.bookingId);

    await admin
      .from("booking_participants")
      .update({ booking_id: created.bookingId, customer_id: customerId })
      .eq("id", participantId);
    result.createdCount += 1;
  }

  // Fallback: the primary participant was skipped (no service/customer), so the
  // travel fee never landed on a booking. Attach it to the first created booking
  // so the at-home travel fee is still collected via mark_paid.
  if (wantsTravelFee && !travelFeeApplied && createdBookingIds.length > 0) {
    const fallbackId = createdBookingIds[0];
    const fee = Number(g.travel_fee ?? 0);
    const { data: fb } = await admin
      .from("bookings")
      .select("total_amount")
      .eq("id", fallbackId)
      .maybeSingle();
    const currentTotal = Number((fb as { total_amount?: number } | null)?.total_amount ?? 0);
    await admin
      .from("bookings")
      .update({
        travel_fee: fee,
        total_amount: addMoney(currentTotal, fee),
        updated_at: new Date().toISOString(),
      })
      .eq("id", fallbackId);
  }

  if (!productsApplied && groupProducts.length > 0 && createdBookingIds.length > 0) {
    const fallbackId = createdBookingIds[0];
    const productRows = groupProducts
      .map((row) => {
        if (!row || typeof row !== "object") return null;
        const r = row as Record<string, unknown>;
        const productId =
          (typeof r.product_id === "string" && r.product_id) ||
          (typeof r.productId === "string" && r.productId) ||
          null;
        if (!productId) return null;
        const quantity = Math.max(1, Number(r.quantity ?? 1) || 1);
        const unitPrice = Math.max(0, Number(r.unit_price ?? r.unitPrice ?? 0) || 0);
        const totalPrice = Math.max(
          0,
          Number(r.total_price ?? r.totalPrice ?? multiplyMoney(unitPrice, quantity)) || 0,
        );
        return {
          booking_id: fallbackId,
          product_id: productId,
          product_variant_id:
            (typeof r.product_variant_id === "string" && r.product_variant_id) || null,
          quantity,
          unit_price: unitPrice,
          total_price: totalPrice,
          currency: opts.currency,
          staff_id: null,
        };
      })
      .filter(Boolean);
    const productTotal = productRows.reduce(
      (sum, row) => addMoney(sum, Number((row as { total_price?: number }).total_price) || 0),
      0,
    );
    if (productRows.length > 0 && productTotal > 0) {
      const { error: productInsertError } = await admin.from("booking_products").insert(productRows);
      if (!productInsertError) {
        const { data: fb } = await admin
          .from("bookings")
          .select("subtotal, total_amount")
          .eq("id", fallbackId)
          .maybeSingle();
        await admin
          .from("bookings")
          .update({
            subtotal: addMoney(Number((fb as { subtotal?: number } | null)?.subtotal ?? 0), productTotal),
            total_amount: addMoney(
              Number((fb as { total_amount?: number } | null)?.total_amount ?? 0),
              productTotal,
            ),
            updated_at: new Date().toISOString(),
          })
          .eq("id", fallbackId);
      }
    }
  }

  return result;
}

/**
 * Correct unpaid provider group invoices created before add-ons, products,
 * and package discounts were stored on the child booking.
 * Paid bookings are left unchanged.
 */
export async function repairUnpaidProviderGroupChildTotals(
  admin: SupabaseClient,
  groupId: string,
): Promise<void> {
  const { data: group } = await admin
    .from("group_bookings")
    .select("id, provider_id, products, package_id, location_id, location_type, service_id")
    .eq("id", groupId)
    .maybeSingle();
  if (!group) return;

  const { data: participants } = await admin
    .from("booking_participants")
    .select("id, booking_id, price, service_id, is_primary_contact")
    .eq("group_booking_id", groupId);
  const linked = (participants ?? []).filter((row) => (row as { booking_id?: string | null }).booking_id);
  if (linked.length === 0) return;

  const bookingIds = linked.map((row) => String((row as { booking_id: string }).booking_id));
  const bookingSelectWithCharges =
    "id, booking_source, subtotal, discount_amount, tax_amount, tax_rate, tax_inclusive, travel_fee, tip_amount, service_fee_amount, additional_charges_amount, cancellation_fee, total_amount, total_paid, payment_status, status, currency";
  const bookingSelectWithoutCharges =
    "id, booking_source, subtotal, discount_amount, tax_amount, tax_rate, tax_inclusive, travel_fee, tip_amount, service_fee_amount, cancellation_fee, total_amount, total_paid, payment_status, status, currency";
  let { data: bookings, error: bookingsError } = await admin
    .from("bookings")
    .select(bookingSelectWithCharges)
    .in("id", bookingIds);
  if (
    bookingsError &&
    (bookingsError.code === "42703" ||
      String(bookingsError.message ?? "").includes("additional_charges_amount"))
  ) {
    const retry = await admin.from("bookings").select(bookingSelectWithoutCharges).in("id", bookingIds);
    // The missing column reads as undefined and is treated as 0 below.
    bookings = retry.data as typeof bookings;
    bookingsError = retry.error;
  }
  if (bookingsError) {
    console.warn("[group booking] unpaid total repair could not load child bookings", bookingsError);
    return;
  }
  const bookingById = new Map((bookings ?? []).map((row) => [String((row as { id: string }).id), row as Record<string, unknown>]));

  const online = [...bookingById.values()].some((row) => String(row.booking_source ?? "") === "online");
  if (online) return;

  const [{ data: addonRows }, { data: productRows }] = await Promise.all([
    admin.from("booking_addons").select("booking_id, price").in("booking_id", bookingIds),
    admin.from("booking_products").select("booking_id, total_price").in("booking_id", bookingIds),
  ]);
  const addonByBooking = new Map<string, number>();
  for (const row of addonRows ?? []) {
    const id = String((row as { booking_id: string }).booking_id);
    addonByBooking.set(id, addMoney(addonByBooking.get(id) ?? 0, Math.max(0, Number((row as { price?: unknown }).price) || 0)));
  }
  const productByBooking = new Map<string, number>();
  for (const row of productRows ?? []) {
    const id = String((row as { booking_id: string }).booking_id);
    productByBooking.set(
      id,
      addMoney(productByBooking.get(id) ?? 0, Math.max(0, Number((row as { total_price?: unknown }).total_price) || 0)),
    );
  }

  const serviceTotals = linked.map((row) => Math.max(0, Number((row as { price?: unknown }).price) || 0));
  let packageDiscount = 0;
  const g = group as Record<string, unknown>;
  if (g.package_id && g.provider_id) {
    const pkgPricing = await validateAndPriceGroupPackage({
      supabaseAdmin: admin,
      providerId: String(g.provider_id),
      packageId: String(g.package_id),
      locationType: String(g.location_type || "at_salon"),
      locationId: (g.location_id as string | null) ?? null,
      participantRows: linked as Array<Record<string, unknown>>,
      fallbackServiceId: (g.service_id as string | null) ?? null,
      productRows: Array.isArray(g.products) ? (g.products as Array<Record<string, unknown>>) : [],
      participantTotal: serviceTotals.reduce((sum, value) => addMoney(sum, value), 0),
    });
    if (pkgPricing.ok) packageDiscount = pkgPricing.packageDiscount;
  }
  const discountShares = allocateGroupPackageDiscount(serviceTotals, packageDiscount);
  const groupProducts = Array.isArray(g.products) ? g.products : [];
  const primary = linked.find((row) => (row as { is_primary_contact?: boolean }).is_primary_contact) ?? linked[0];
  const primaryBookingId = primary ? String((primary as { booking_id: string }).booking_id) : null;

  for (let index = 0; index < linked.length; index++) {
    const participant = linked[index] as Record<string, unknown>;
    const bookingId = String(participant.booking_id);
    const booking = bookingById.get(bookingId);
    if (!booking) continue;
    if (String(booking.booking_source ?? "") !== "provider") continue;
    if (Number(booking.total_paid ?? 0) > 0.009) continue;
    if (["cancelled", "no_show", "completed"].includes(String(booking.status ?? ""))) continue;
    if (String(booking.payment_status ?? "") === "paid") continue;

    const participantPrice = Math.max(0, Number(participant.price) || 0);
    const addonTotal = addonByBooking.get(bookingId) ?? 0;
    let productTotal = productByBooking.get(bookingId) ?? 0;
    const currentSubtotal = Math.max(0, Number(booking.subtotal ?? 0) || 0);
    const doubleCountedAddons =
      addonTotal > 0.009 && Math.abs(currentSubtotal - addMoney(participantPrice, addonTotal)) <= 0.02;

    if (
      bookingId === primaryBookingId &&
      productTotal <= 0.009 &&
      groupProducts.length > 0
    ) {
      const rows = groupProducts
        .map((row) => {
          if (!row || typeof row !== "object") return null;
          const r = row as Record<string, unknown>;
          const productId =
            (typeof r.product_id === "string" && r.product_id) ||
            (typeof r.productId === "string" && r.productId) ||
            null;
          if (!productId) return null;
          const quantity = Math.max(1, Number(r.quantity ?? 1) || 1);
          const unitPrice = Math.max(0, Number(r.unit_price ?? r.unitPrice ?? 0) || 0);
          const totalPrice = Math.max(
            0,
            Number(r.total_price ?? r.totalPrice ?? multiplyMoney(unitPrice, quantity)) || 0,
          );
          return {
            booking_id: bookingId,
            product_id: productId,
            product_variant_id:
              (typeof r.product_variant_id === "string" && r.product_variant_id) || null,
            quantity,
            unit_price: unitPrice,
            total_price: totalPrice,
            currency: String(booking.currency ?? "ZAR"),
            staff_id: null,
          };
        })
        .filter(Boolean);
      if (rows.length > 0) {
        const { error } = await admin.from("booking_products").insert(rows);
        if (!error) {
          productTotal = rows.reduce(
            (sum, row) => addMoney(sum, Number((row as { total_price?: number }).total_price) || 0),
            0,
          );
        }
      }
    }

    const expectedSubtotal = addMoney(participantPrice, productTotal);
    const expectedDiscount = discountShares[index] ?? 0;
    const travelFee = Math.max(0, Number(booking.travel_fee ?? 0) || 0);
    const tipAmount = Math.max(0, Number(booking.tip_amount ?? 0) || 0);
    const serviceFee = Math.max(0, Number(booking.service_fee_amount ?? 0) || 0);
    const additionalCharges = Math.max(0, Number(booking.additional_charges_amount ?? 0) || 0);
    const cancellationFee = Math.max(0, Number(booking.cancellation_fee ?? 0) || 0);
    const net = Math.max(0, subtractMoney(expectedSubtotal, expectedDiscount));
    const taxInclusive = booking.tax_inclusive !== false;
    const taxRate = Math.max(0, Number(booking.tax_rate ?? 0) || 0);
    const vatSplit = computeVat({
      baseAmount: net,
      ratePercent: taxRate,
      inclusive: taxInclusive,
      currency: String(booking.currency ?? "ZAR"),
    });
    const taxAmount = taxRate > 0 ? vatSplit.taxAmount : 0;
    const merchandiseGross = taxInclusive || taxRate <= 0 ? net : vatSplit.grossAmount;
    const expectedTotal = Math.max(
      0,
      subtractMoney(
        addMoney(merchandiseGross, addMoney(travelFee, addMoney(tipAmount, addMoney(serviceFee, additionalCharges)))),
        cancellationFee,
      ),
    );
    const needsRepair =
      doubleCountedAddons ||
      Math.abs(currentSubtotal - expectedSubtotal) > 0.02 ||
      Math.abs(Number(booking.discount_amount ?? 0) - expectedDiscount) > 0.02 ||
      Math.abs(Number(booking.tax_amount ?? 0) - taxAmount) > 0.02 ||
      Math.abs(Number(booking.total_amount ?? 0) - expectedTotal) > 0.02;
    if (!needsRepair) continue;

    await admin
      .from("bookings")
      .update({
        subtotal: expectedSubtotal,
        discount_amount: expectedDiscount,
        tax_amount: taxAmount,
        total_amount: expectedTotal,
        updated_at: new Date().toISOString(),
      })
      .eq("id", bookingId)
      .eq("payment_status", "pending");

    if (doubleCountedAddons) {
      await admin
        .from("booking_services")
        .update({ price: Math.max(0, subtractMoney(participantPrice, addonTotal)) })
        .eq("booking_id", bookingId);
    }
  }
}

/** Repair unpaid provider-group child invoices for one booking, if it belongs to a group. */
export async function repairUnpaidGroupTotalsForBooking(
  admin: SupabaseClient,
  bookingId: string,
): Promise<boolean> {
  const { data } = await admin
    .from("bookings")
    .select("group_booking_id")
    .eq("id", bookingId)
    .maybeSingle();
  const groupId = (data as { group_booking_id?: string | null } | null)?.group_booking_id;
  if (typeof groupId !== "string" || !groupId) return false;
  await repairUnpaidProviderGroupChildTotals(admin, groupId);
  return true;
}

export async function notifyGroupParticipantBooking(
  bookingId: string,
  customerId: string,
  providerId: string
): Promise<void> {
  const { insertNotification } = await import("@/lib/notifications/insert-notification");
  const { notifyBookingConfirmed } = await import("@/lib/notifications/notification-service");

  await insertNotification({
    user_id: customerId,
    type: "new_appointment",
    title: "New Appointment Created",
    message: `You have been added to a group appointment.`,
    data: {
      booking_id: bookingId,
      provider_id: providerId,
      is_group_booking: true,
    },
    action_url: `/account-settings/bookings/${bookingId}`,
  }).catch((e) => console.warn("Group participant in-app notification:", e));

  const { getSupabaseAdmin } = await import("@/lib/supabase/admin");
  const admin = getSupabaseAdmin();
  const { data: bookingMeta } = await admin
    .from("bookings")
    .select("tenant_id, booking_number, scheduled_at")
    .eq("id", bookingId)
    .maybeSingle();
  const tenantId = (bookingMeta?.tenant_id as string | null) ?? null;
  const { customerConfirmChannelsForGuestDedupe } = await import(
    "@/lib/notifications/customer-booking-channels"
  );
  await notifyBookingConfirmed(
    bookingId,
    await customerConfirmChannelsForGuestDedupe(admin, customerId, tenantId),
  ).catch((e) => console.warn("Group participant confirmation:", e));

  try {
    const { shouldDeliverGuestLinkForCustomer, deliverGuestBookingLink } = await import(
      "@/lib/portal/guest-booking-link-delivery"
    );
    if (await shouldDeliverGuestLinkForCustomer(admin, customerId) && bookingMeta?.scheduled_at) {
      const { data: customerRow } = await admin
        .from("users")
        .select("full_name, email, phone")
        .eq("id", customerId)
        .maybeSingle();
      const { data: providerRow } = await admin
        .from("providers")
        .select("business_name")
        .eq("id", providerId)
        .maybeSingle();
      await deliverGuestBookingLink({
        supabaseAdmin: admin,
        bookingId,
        bookingNumber: (bookingMeta.booking_number as string) || bookingId.slice(0, 8),
        scheduledAt: String(bookingMeta.scheduled_at),
        customerId,
        customerName: (customerRow?.full_name as string) || "Guest",
        customerEmail: (customerRow?.email as string) || null,
        customerPhone: (customerRow?.phone as string) || null,
        providerName: (providerRow?.business_name as string) || "Your provider",
        tenantId,
      });
    }
  } catch (guestErr) {
    console.warn("Group participant guest link:", guestErr);
  }

  try {
    const { data: bookingRow } = await admin
      .from("bookings")
      .select("booking_number, tenant_id, providers(business_name)")
      .eq("id", bookingId)
      .maybeSingle();
    const providerName =
      (bookingRow as { providers?: { business_name?: string } | Array<{ business_name?: string }> } | null)
        ?.providers;
    const businessName = Array.isArray(providerName)
      ? providerName[0]?.business_name
      : providerName?.business_name;
    const { maybeSendWalkInAppNudge } = await import("@/lib/portal/walk-in-app-nudge");
    await maybeSendWalkInAppNudge({
      supabaseAdmin: admin,
      customerId,
      bookingId,
      bookingNumber: (bookingRow as { booking_number?: string } | null)?.booking_number ?? bookingId.slice(0, 8),
      providerId,
      providerName: businessName ?? "Your salon",
      tenantId: (bookingRow as { tenant_id?: string | null } | null)?.tenant_id ?? null,
      trigger: "booking_created",
    });
  } catch (nudgeErr) {
    console.warn("Group participant walk-in nudge:", nudgeErr);
  }
}
