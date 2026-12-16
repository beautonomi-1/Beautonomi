import { NextRequest } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import { successResponse, notFoundResponse, handleApiError, requireRoleInApi, getProviderIdForUser } from "@/lib/supabase/api-helpers";
import { requirePermission } from "@/lib/auth/requirePermission";
import { getTenantRegionConfig } from "@/lib/regions/config";
import { resolveTenantIdWithZaFallback } from "@/lib/tenant/resolve-tenant-from-db";
import type { OfferingCard } from "@/types/beautonomi";
import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";
import { shouldSyncPricingOptionVariants, syncVariantOfferings } from "./_helpers/sync-variants";
import {
  isMissingColumnError,
  normalizeAdvancedPricingRules,
} from "./_helpers/advanced-pricing-rules";
import { defaultRebookReminderForNewOffering } from "@beautonomi/utils";

/**
 * GET /api/provider/services
 *
 * Get provider's services/offerings.
 *
 * Query params:
 * - `include_variants` — include variant rows when true.
 * - `include_inactive` — include inactive offerings when true.
 * - `include_offering_resources=true` — attach `resource_requirements[]` per offering from `offering_resources` + `resources`
 *   (rooms/equipment linked in catalogue). Defaults off so existing clients are unchanged.
 */
export async function GET(request: NextRequest) {
  try {
    const { user } = await requireRoleInApi(['provider_owner', 'provider_staff'], request);
    const supabase = await getSupabaseServer(request);

    // Get provider ID for user
    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    const includeVariants = request.nextUrl?.searchParams.get("include_variants") === "true";
    const includeInactive = request.nextUrl?.searchParams.get("include_inactive") === "true";
    const includeOfferingResources = request.nextUrl?.searchParams.get("include_offering_resources") === "true";
    const includeAddons = request.nextUrl?.searchParams.get("include_addons") === "true";

    let query = supabase
      .from("offerings")
      .select(`
        *,
        provider_categories (
          id,
          name,
          slug,
          color,
          description,
          display_order
        )
      `)
      .eq("provider_id", providerId);

    if (!includeInactive) {
      query = query.eq("is_active", true);
    }

    if (!includeVariants) {
      // Exclude child variant rows — variants are managed via the service detail screen
      query = query.is("parent_service_id", null).neq("service_type", "variant");
    }

    const { data: services, error } = await query
      .order("display_order", { ascending: true, nullsFirst: false })
      .order("title", { ascending: true });

    if (error) {
      console.error("Error fetching services:", error);
      throw error;
    }

    console.log(`Fetched ${(services || []).length} services for provider ${providerId}`);

    let payload = (services || []) as OfferingCard[];

    if (includeOfferingResources && payload.length > 0) {
      const offeringIds = payload.map((s: { id?: string }) => s.id).filter(Boolean) as string[];
      const { data: orows, error: orErr } = await supabase
        .from("offering_resources")
        .select(
          `
          offering_id,
          required,
          resources (
            id,
            name,
            capacity,
            is_active,
            location_id,
            resource_type
          )
        `,
        )
        .in("offering_id", offeringIds);

      if (orErr) {
        console.warn("include_offering_resources join failed:", orErr.message);
      } else {
        const byOffering = new Map<
          string,
          Array<{
            resource_id: string;
            required: boolean;
            name: string;
            capacity: number;
            is_active: boolean;
            location_id: string | null;
            resource_type: string;
          }>
        >();

        type ResourceEmbed = {
          id?: string;
          name?: string | null;
          capacity?: number | null;
          is_active?: boolean | null;
          location_id?: string | null;
          resource_type?: string | null;
        };

        type OrRow = {
          offering_id?: string;
          required?: boolean | null;
          resources?: ResourceEmbed | ResourceEmbed[] | null;
        };

        for (const row of (orows || []) as OrRow[]) {
          const oid = row.offering_id;
          const rawRes = row.resources;
          const req = Boolean(row.required);
          const res: ResourceEmbed | null = Array.isArray(rawRes)
            ? rawRes[0] ?? null
            : rawRes ?? null;
          if (!oid || !res || typeof res !== "object") continue;
          const rid = String(res.id ?? "");
          if (!rid) continue;
          const list = byOffering.get(oid) ?? [];
          list.push({
            resource_id: rid,
            required: req,
            name: String(res.name ?? "Resource"),
            capacity: Number(res.capacity ?? 1),
            is_active: res.is_active !== false,
            location_id: res.location_id ?? null,
            resource_type: res.resource_type ?? "room",
          });
          byOffering.set(oid, list);
        }

        payload = payload.map((s) => ({
          ...s,
          resource_requirements: byOffering.get(s.id) ?? [],
        })) as unknown as OfferingCard[];
      }
    }

    if (payload.length > 0) {
      const { overlayTeamMemberIdsFromStaffServices } = await import(
        "@/lib/provider/sync-staff-services"
      );
      payload = await overlayTeamMemberIdsFromStaffServices(supabase, providerId, payload);
    }

    if (includeAddons && payload.length > 0) {
      const { data: addonRows, error: addonErr } = await supabase
        .from("offerings")
        .select("id, title, price, duration_minutes, currency, applicable_service_ids")
        .eq("provider_id", providerId)
        .eq("service_type", "addon")
        .eq("is_active", true);

      if (!addonErr && addonRows?.length) {
        const { addonAppliesTo } = await import("@/lib/offerings/addon-applicability");
        payload = payload.map((row) => {
          if ((row as { service_type?: string | null }).service_type === "addon") return row;
          const target = {
            id: String(row.id),
            parent_service_id: (row as { parent_service_id?: string | null }).parent_service_id,
            master_service_id: (row as { master_service_id?: string | null }).master_service_id,
          };
          const add_ons = addonRows
            .filter((a) =>
              addonAppliesTo(
                { applicable_service_ids: (a as { applicable_service_ids?: string[] | null }).applicable_service_ids },
                target,
              ),
            )
            .map((a) => ({
              id: a.id,
              name: a.title,
              price: a.price,
              duration_minutes: a.duration_minutes,
              currency: a.currency,
            }));
          return { ...row, add_ons };
        }) as typeof payload;
      }
    }

    return successResponse(payload);
  } catch (error) {
    return handleApiError(error, "Failed to fetch services");
  }
}

/**
 * POST /api/provider/services
 * 
 * Create a new service/offering
 */
export async function POST(request: Request) {
  try {
    // Check permission to edit services
    const permissionCheck = await requirePermission('edit_services', request);
    if (!permissionCheck.authorized) {
      return permissionCheck.response!;
    }
    const { user } = permissionCheck;
    const supabase = await getSupabaseServer(request);
    const body = await request.json();
    const {
      title,
      name,
      service_type,
      description,
      aftercare_description,
      price,
      duration_minutes,
      buffer_minutes,
      master_service_id,
      category_id,
      provider_category_id,
      subcategory_id,
      supports_at_home,
      supports_at_salon,
      at_home_radius_km,
      at_home_price_adjustment,
      currency,
      is_active,
      online_booking_enabled,
      service_available_for,
      team_member_ids,
      team_member_commission_enabled,
      price_type,
      pricing_name,
      pricing_options,
      extra_time_enabled,
      extra_time_duration,
      reminder_to_rebook_enabled,
      reminder_to_rebook_weeks,
      service_cost_percentage,
      tax_rate,
      included_services,
      display_order,
      // Add-on fields
      addon_category,
      applicable_service_ids,
      is_recommended,
      // Variant fields
      parent_service_id,
      variant_name,
      variant_sort_order,
      advanced_pricing_rules,
    } = body;

    const serviceTitle = title || name;
    if (!serviceTitle || duration_minutes == null || duration_minutes === "") {
      return handleApiError(new Error("title/name and duration_minutes are required"), "Validation failed", "VALIDATION_ERROR", 400);
    }
    if (price == null || price === "" || Number.isNaN(parseFloat(String(price)))) {
      return handleApiError(new Error("price is required"), "Validation failed", "VALIDATION_ERROR", 400);
    }
    
    // Validate variant fields
    if (service_type === 'variant' && !parent_service_id) {
      return handleApiError(new Error("parent_service_id is required for variant services"), "Validation failed", "VALIDATION_ERROR", 400);
    }

    // Get provider ID
    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    const { data: prow } = await supabase
      .from("providers")
      .select("tenant_id")
      .eq("id", providerId)
      .maybeSingle();
    const effectiveTenantId =
      (prow as { tenant_id?: string | null } | null)?.tenant_id ??
      (await resolveTenantIdWithZaFallback(request));
    const tenantRegion = await getTenantRegionConfig(effectiveTenantId);
    const lastResortCurrency = tenantRegion?.defaultCurrency ?? LAST_RESORT_CURRENCY;

    // Use provider_category_id if provided, otherwise fall back to category_id
    const finalCategoryId = provider_category_id || category_id || null;

    const normalizedAdvancedRules = normalizeAdvancedPricingRules(advanced_pricing_rules);

    let categorySlug: string | null = null;
    if (finalCategoryId) {
      const { data: catRow } = await supabase
        .from("provider_categories")
        .select("slug")
        .eq("id", finalCategoryId)
        .maybeSingle();
      categorySlug = (catRow as { slug?: string | null } | null)?.slug ?? null;
    }
    const rebookDefaults = defaultRebookReminderForNewOffering({
      categorySlug,
      title: serviceTitle,
      reminder_to_rebook_enabled,
      reminder_to_rebook_weeks,
    });

    const insertPayload: Record<string, unknown> = {
        provider_id: providerId,
        title: serviceTitle,
        service_type: service_type || 'basic',
        description: description || null,
        aftercare_description: aftercare_description || null,
        price: parseFloat(price),
        duration_minutes: parseInt(duration_minutes),
        buffer_minutes: buffer_minutes || 15,
        master_service_id: master_service_id || null,
        category_id: category_id || null, // Keep for backward compatibility
        provider_category_id: finalCategoryId,
        subcategory_id: subcategory_id || null,
        supports_at_home: supports_at_home ?? false,
        supports_at_salon: supports_at_salon ?? true,
        at_home_radius_km: at_home_radius_km || null,
        at_home_price_adjustment: at_home_price_adjustment || 0,
        currency: currency || lastResortCurrency,
        is_active: is_active ?? true,
        online_booking_enabled: online_booking_enabled ?? true,
        service_available_for: service_available_for || 'everyone',
        team_member_commission_enabled: team_member_commission_enabled ?? false,
        price_type: price_type || 'fixed',
        pricing_name: pricing_name || null,
        extra_time_enabled: extra_time_enabled ?? false,
        extra_time_duration: extra_time_duration || 0,
        reminder_to_rebook_enabled: rebookDefaults.reminder_to_rebook_enabled,
        reminder_to_rebook_weeks: rebookDefaults.reminder_to_rebook_weeks,
        service_cost_percentage: service_cost_percentage || 0,
        tax_rate: tax_rate || 0,
        included_services: included_services || [],
        team_member_ids: team_member_ids && Array.isArray(team_member_ids) ? team_member_ids : [],
        pricing_options: pricing_options && Array.isArray(pricing_options) ? pricing_options : [],
        advanced_pricing_rules: normalizedAdvancedRules,
        display_order: display_order || 0,
        // Add-on fields
        addon_category: service_type === 'addon' ? (addon_category || 'general') : null,
        applicable_service_ids: service_type === 'addon' && applicable_service_ids?.length > 0 ? applicable_service_ids : null,
        is_recommended: is_recommended ?? false,
        // Variant fields
        parent_service_id: service_type === 'variant' ? (parent_service_id || null) : null,
        variant_name: service_type === 'variant' ? (variant_name || null) : null,
        variant_sort_order: variant_sort_order || 0,
      };

    let { data: service, error } = await supabase
      .from("offerings")
      .insert(insertPayload)
      .select()
      .single();

    if (error && isMissingColumnError(error, "advanced_pricing_rules")) {
      console.warn(
        "[POST /api/provider/services] advanced_pricing_rules column missing — creating without rules. Apply migration 638_offerings_advanced_pricing_rules.sql.",
      );
      const { advanced_pricing_rules: _dropped, ...insertWithoutRules } = insertPayload;
      ({ data: service, error } = await supabase
        .from("offerings")
        .insert(insertWithoutRules)
        .select()
        .single());
    }

    if (error || !service) {
      throw error || new Error("Failed to create service");
    }

    // Sync child variant offerings from pricing_options so the booking flow can find them
    let variant_sync = null;
    if (shouldSyncPricingOptionVariants(service_type)) {
      const opts = Array.isArray(pricing_options) ? pricing_options : [];
      variant_sync = await syncVariantOfferings(
        supabase,
        service as Record<string, unknown>,
        opts,
      );
      const { syncVariantStaffServicesFromParent } = await import(
        "@/lib/provider/sync-staff-services"
      );
      await syncVariantStaffServicesFromParent(supabase, providerId, service.id);
    }

    if (Array.isArray(team_member_ids)) {
      const { replaceStaffForOffering } = await import("@/lib/provider/sync-staff-services");
      await replaceStaffForOffering(supabase, providerId, service.id, team_member_ids);
    }

    return successResponse({ ...(service as OfferingCard), variant_sync });
  } catch (error) {
    return handleApiError(error, "Failed to create service");
  }
}
