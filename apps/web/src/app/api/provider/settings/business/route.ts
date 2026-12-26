import { NextRequest } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { isTrustedOnboardingImageUrl } from "@/lib/provider/onboarding-image-url";
import {
  requireRoleInApi,
  successResponse,
  handleApiError,
  getProviderIdForUser,
  notFoundResponse,
  errorResponse,
} from "@/lib/supabase/api-helpers";
import { requirePermission } from "@/lib/auth/requirePermission";
import { normalizeProviderTimezone } from "@/lib/availability/time-utils";
import { inferProviderTimezoneFromLocation } from "@/lib/regions/infer-provider-timezone";
import { resolveProviderMoneyLocale } from "@/lib/invoices/provider-money-locale";
import { normalizeImageUploadBuffer } from "@/lib/uploads/normalize-image-buffer";

/**
 * GET /api/provider/settings/business
 * Returns business details for the current provider in the shape expected by the provider app (snake_case).
 * Used by More → Settings → Business so persisted data is visible before editing.
 */
export async function GET(request: NextRequest) {
  try {
    const { user } = await requireRoleInApi(
      ["provider_owner", "provider_staff"],
      request
    );
    const supabase = await getSupabaseServer(request);
    const providerId = await getProviderIdForUser(user.id, supabase);

    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    // Get all provider business fields (match providers table columns)
    const admin = getSupabaseAdmin();
    const { data: provider, error: providerError } = await admin
      .from("providers")
      .select(
        "id, business_name, business_type, description, email, phone, website, thumbnail_url, avatar_url, timezone, time_format, week_start, appointment_color_source, client_notification_language, default_team_language, social_media_links, years_in_business, languages_spoken"
      )
      .eq("id", providerId)
      .single();

    if (providerError) {
      throw providerError;
    }

    const socialMediaLinks = provider?.social_media_links
      ? typeof provider.social_media_links === "string"
        ? JSON.parse(provider.social_media_links || "{}")
        : provider.social_media_links
      : {};

    // Primary or first location for address (optional)
    let loc: { address_line1?: string; city?: string; state?: string; postal_code?: string; country?: string } | null = null;
    const { data: primaryLocation } = await supabase
      .from("provider_locations")
      .select("address_line1, city, state, postal_code, country")
      .eq("provider_id", providerId)
      .eq("is_primary", true)
      .maybeSingle();
    if (primaryLocation) {
      loc = primaryLocation;
    } else {
      const { data: firstLocation } = await supabase
        .from("provider_locations")
        .select("address_line1, city, state, postal_code, country")
        .eq("provider_id", providerId)
        .limit(1)
        .maybeSingle();
      loc = firstLocation;
    }

    // Return snake_case shape expected by provider app BusinessDetails
    const result = {
      id: provider.id,
      business_name: provider.business_name ?? "",
      business_type: provider.business_type ?? "salon",
      description: provider.description ?? null,
      email: provider.email ?? "",
      phone: provider.phone ?? "",
      website: provider.website ?? null,
      logo_url: provider.thumbnail_url ?? null,
      avatar_url: (provider as any).avatar_url ?? null,
      address_line1: loc?.address_line1 ?? null,
      city: loc?.city ?? null,
      state: loc?.state ?? null,
      postal_code: loc?.postal_code ?? null,
      country: loc?.country ?? null,
      instagram_url: socialMediaLinks.instagram ?? null,
      facebook_url: socialMediaLinks.facebook ?? null,
      tiktok_url: socialMediaLinks.tiktok ?? null,
      twitter_url: socialMediaLinks.x ?? socialMediaLinks.twitter ?? null,
      // Keep camelCase for any consumer that still uses business-details shape
      timezone: (await resolveProviderMoneyLocale(admin, providerId)).timezone,
      timeFormat: provider.time_format ?? "24h",
      weekStart: provider.week_start ?? "monday",
      appointmentColorSource: provider.appointment_color_source ?? "service",
      clientNotificationLanguage: provider.client_notification_language ?? "en",
      defaultTeamLanguage: provider.default_team_language ?? "en",
      yearsInBusiness: provider.years_in_business ?? null,
      languagesSpoken: Array.isArray(provider.languages_spoken)
        ? provider.languages_spoken
        : typeof provider.languages_spoken === "string"
          ? JSON.parse(provider.languages_spoken || "[]")
          : ["English"],
    };

    return successResponse(result);
  } catch (error) {
    return handleApiError(error, "Failed to load business details");
  }
}

/**
 * PATCH /api/provider/settings/business
 * Update business details. Accepts both snake_case (provider app) and camelCase (web) fields.
 */
export async function PATCH(request: NextRequest) {
  try {
    const permissionCheck = await requirePermission("edit_settings", request);
    if (!permissionCheck.authorized) {
      return permissionCheck.response!;
    }
    const { user } = permissionCheck;
    const supabase = await getSupabaseServer(request);
    const body = await request.json();
    const providerId = await getProviderIdForUser(user.id, supabase);

    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    const updates: Record<string, any> = {};

    // Snake_case (provider app)
    if (body.business_name !== undefined) updates.business_name = body.business_name;
    if (body.business_type !== undefined) updates.business_type = body.business_type;
    if (body.description !== undefined) updates.description = body.description;
    if (body.email !== undefined) updates.email = body.email;
    if (body.phone !== undefined) updates.phone = body.phone;
    if (body.website !== undefined) updates.website = body.website;

    // CamelCase (web / business-details)
    if (body.businessName !== undefined) updates.business_name = body.businessName;
    if (body.timezone !== undefined) {
      // §Launch-audit 2026-04-18: reject non-IANA timezone strings at
      // write time so the availability engine can trust the stored
      // value. `Intl.DateTimeFormat` throws on legacy offset forms like
      // "GMT+2" / "+0200"; saving those silently broke /api/availability
      // with a 500 (see normalizeProviderTimezone / combineDateAndTime).
      const raw = String(body.timezone).trim();
      if (raw) {
        try {
          new Intl.DateTimeFormat("en-US", { timeZone: raw });
          updates.timezone = raw;
        } catch {
          return handleApiError(
            new Error(
              `Invalid IANA timezone "${raw}". Expected a value like "Africa/Johannesburg".`,
            ),
            "Invalid timezone",
            400,
          );
        }
      } else {
        updates.timezone = null;
      }
    }
    if (body.timeFormat !== undefined) updates.time_format = body.timeFormat;
    if (body.weekStart !== undefined) updates.week_start = body.weekStart;
    if (body.appointmentColorSource !== undefined) {
      updates.appointment_color_source = body.appointmentColorSource;
    }
    if (body.clientNotificationLanguage !== undefined) {
      updates.client_notification_language = body.clientNotificationLanguage;
    }
    if (body.defaultTeamLanguage !== undefined) {
      updates.default_team_language = body.defaultTeamLanguage;
    }
    if (body.yearsInBusiness !== undefined) {
      updates.years_in_business =
        body.yearsInBusiness === "" || body.yearsInBusiness === null
          ? null
          : Number(body.yearsInBusiness);
    }
    if (body.languagesSpoken !== undefined) {
      updates.languages_spoken = Array.isArray(body.languagesSpoken)
        ? body.languagesSpoken
        : [];
    }

    // Social: snake_case (app) and camelCase (web)
    const hasSocial =
      body.facebook !== undefined ||
      body.instagram !== undefined ||
      body.x !== undefined ||
      body.linkedin !== undefined ||
      body.other !== undefined ||
      body.facebook_url !== undefined ||
      body.instagram_url !== undefined ||
      body.twitter_url !== undefined ||
      body.tiktok_url !== undefined;
    if (hasSocial) {
      const { data: existing } = await supabase
        .from("providers")
        .select("social_media_links")
        .eq("id", providerId)
        .single();

      const existingLinks = existing?.social_media_links
        ? typeof existing.social_media_links === "string"
          ? JSON.parse(existing.social_media_links || "{}")
          : existing.social_media_links
        : {};

      const socialMediaLinks = {
        ...existingLinks,
        ...(body.facebook !== undefined && { facebook: body.facebook }),
        ...(body.instagram !== undefined && { instagram: body.instagram }),
        ...(body.x !== undefined && { x: body.x }),
        ...(body.linkedin !== undefined && { linkedin: body.linkedin }),
        ...(body.other !== undefined && { other: body.other }),
        ...(body.facebook_url !== undefined && { facebook: body.facebook_url }),
        ...(body.instagram_url !== undefined && { instagram: body.instagram_url }),
        ...(body.twitter_url !== undefined && { x: body.twitter_url }),
        ...(body.tiktok_url !== undefined && { tiktok: body.tiktok_url }),
      };

      updates.social_media_links = socialMediaLinks;
    }

    // Logo: accept HTTP URL (web) or data URL (mobile app base64). Data URLs are uploaded to storage.
    if (body.logo_base64 !== undefined && body.logo_base64 !== "") {
      const logo = body.logo_base64 as string;
      if (logo.startsWith("http")) {
        if (!isTrustedOnboardingImageUrl(logo)) {
          return errorResponse(
            "Logo must be uploaded to your gallery or storage",
            "VALIDATION_ERROR",
            400,
          );
        }
        updates.thumbnail_url = logo;
      } else if (logo.startsWith("data:")) {
        try {
          const response = await fetch(logo);
          const blob = await response.blob();
          const normalized = await normalizeImageUploadBuffer(
            Buffer.from(await blob.arrayBuffer()),
            blob.type,
            `logo.${blob.type?.split("/")[1] || "jpg"}`,
          );
          const fileName = `${providerId}/thumbnail-${Date.now()}.${normalized.ext}`;
          const supabaseAdmin = getSupabaseAdmin();
          const { data: uploadData, error: uploadError } = await supabaseAdmin.storage
            .from("provider-gallery")
            .upload(fileName, normalized.buffer, {
              contentType: normalized.mime,
              cacheControl: "3600",
              upsert: true,
            });
          if (uploadError || !uploadData?.path) {
            return errorResponse(
              uploadError?.message || "Failed to upload logo",
              "UPLOAD_ERROR",
              500,
            );
          }
          const { data: { publicUrl } } = supabaseAdmin.storage
            .from("provider-gallery")
            .getPublicUrl(uploadData.path);
          updates.thumbnail_url = publicUrl;
        } catch (e) {
          console.error("Business logo upload failed:", e);
          return errorResponse("Failed to upload logo", "UPLOAD_ERROR", 500);
        }
      }
    }

    const { data: existingProvider, error: existingProviderError } = await supabase
      .from("providers")
      .select("timezone")
      .eq("id", providerId)
      .single();
    if (existingProviderError) {
      throw existingProviderError;
    }

    const hasAddress =
      body.address_line1 !== undefined ||
      body.city !== undefined ||
      body.state !== undefined ||
      body.postal_code !== undefined ||
      body.country !== undefined;

    let locRow: {
      id: string;
      country: string | null;
      city: string | null;
      latitude: number | null;
      longitude: number | null;
    } | null = null;

    const { data: primaryLocRow } = await supabase
      .from("provider_locations")
      .select("id, country, city, latitude, longitude")
      .eq("provider_id", providerId)
      .eq("is_primary", true)
      .maybeSingle();
    if (primaryLocRow?.id) {
      locRow = primaryLocRow as typeof locRow;
    } else {
      const { data: firstLocRow } = await supabase
        .from("provider_locations")
        .select("id, country, city, latitude, longitude")
        .eq("provider_id", providerId)
        .limit(1)
        .maybeSingle();
      if (firstLocRow?.id) {
        locRow = firstLocRow as typeof locRow;
      }
    }

    if (hasAddress && locRow?.id) {
      const locUpdates: Record<string, any> = {};
      if (body.address_line1 !== undefined) locUpdates.address_line1 = body.address_line1;
      if (body.city !== undefined) locUpdates.city = body.city;
      if (body.state !== undefined) locUpdates.state = body.state;
      if (body.postal_code !== undefined) locUpdates.postal_code = body.postal_code;
      if (body.country !== undefined) locUpdates.country = body.country;
      if (Object.keys(locUpdates).length > 0) {
        await supabase.from("provider_locations").update(locUpdates).eq("id", locRow.id);
      }
    }

    const mergedForInference = {
      country: body.country !== undefined ? body.country : locRow?.country ?? null,
      city: body.city !== undefined ? body.city : locRow?.city ?? null,
      latitude: locRow?.latitude ?? null,
      longitude: locRow?.longitude ?? null,
    };

    const timezoneCandidate =
      body.timezone !== undefined ? (updates.timezone ?? null) : existingProvider?.timezone ?? null;
    if (!normalizeProviderTimezone(timezoneCandidate)) {
      const inferred = inferProviderTimezoneFromLocation(mergedForInference);
      if (inferred) {
        updates.timezone = inferred;
      }
    }

    const admin = getSupabaseAdmin();
    const { error: updateError } = await supabase
      .from("providers")
      .update(updates)
      .eq("id", providerId);
    if (updateError) throw updateError;

    const { data: provider, error } = await admin
      .from("providers")
      .select(
        "id, business_name, business_type, description, email, phone, website, thumbnail_url, avatar_url, timezone, time_format, week_start, appointment_color_source, client_notification_language, default_team_language, social_media_links, years_in_business, languages_spoken"
      )
      .eq("id", providerId)
      .single();

    if (error) {
      throw error;
    }

    return successResponse(provider);
  } catch (error) {
    return handleApiError(error, "Failed to update business details");
  }
}
