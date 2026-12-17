import { NextRequest } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { requireRoleInApi, getProviderIdForUser, successResponse, notFoundResponse, handleApiError, errorResponse } from "@/lib/supabase/api-helpers";
import { requirePermission } from "@/lib/auth/requirePermission";
import { getMapboxService } from "@/lib/mapbox/mapbox";
import { ensureProviderHasPrimaryLocation } from "@/lib/provider/location-maintenance";
import { normalizeWorkingHours } from "@/lib/availability/normalize-working-hours";
import { applyPlaceFieldsOnPatch, normCompare } from "@/lib/provider/resolve-location-place-fields";
import type { MapboxGeocodeFeatureLike } from "@beautonomi/utils";

/**
 * GET /api/provider/locations/[id]
 * 
 * Get a single location by ID
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { user } = await requireRoleInApi(['provider_owner', 'provider_staff', 'superadmin'], request);

    const supabase = await getSupabaseServer(request);
    const { id } = await params;

    // Get provider ID
    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    // Get location
    const { data: location, error } = await getSupabaseAdmin()
      .from("provider_locations")
      .select("*")
      .eq("id", id)
      .eq("provider_id", providerId)
      .single();

    if (error || !location) {
      return notFoundResponse("Location not found");
    }

    // Map working_hours to operating_hours for frontend consistency
    const mappedLocation = {
      ...location,
      operating_hours: (location as any).working_hours || {},
    };

    return successResponse(mappedLocation);
  } catch (error) {
    return handleApiError(error, "Failed to fetch location");
  }
}

/**
 * PATCH /api/provider/locations/[id]
 * 
 * Update a location
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // Check permission to edit settings (locations are settings)
    const permissionCheck = await requirePermission('edit_settings', request);
    if (!permissionCheck.authorized) {
      return permissionCheck.response!;
    }
    const { user } = permissionCheck;

    const supabase = await getSupabaseServer(request);
    const { id } = await params;
    const body = await request.json();

    // Get provider ID
    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    // Verify location belongs to provider
    const { data: existingLocation } = await getSupabaseAdmin()
      .from("provider_locations")
      .select("id")
      .eq("id", id)
      .eq("provider_id", providerId)
      .single();

    if (!existingLocation) {
      return notFoundResponse("Location not found");
    }

    // Get existing location data for geocoding
    const { data: existingLocationData } = await getSupabaseAdmin()
      .from("provider_locations")
      .select("*")
      .eq("id", id)
      .single();

    // Update location
    const updateData: any = {};
    if (body.name !== undefined) updateData.name = body.name;
    if (body.address_line1 !== undefined) updateData.address_line1 = body.address_line1;
    if (body.address_line2 !== undefined) updateData.address_line2 = body.address_line2;
    if (body.city !== undefined) updateData.city = body.city;
    if (body.state !== undefined) updateData.state = body.state;
    if (body.postal_code !== undefined) updateData.postal_code = body.postal_code;
    if (body.country !== undefined) updateData.country = body.country;
    if (body.phone !== undefined) updateData.phone = body.phone;
    if (body.is_active !== undefined) updateData.is_active = body.is_active;
    if (body.is_primary !== undefined) updateData.is_primary = body.is_primary;
    if (body.location_type !== undefined && (body.location_type === "salon" || body.location_type === "base")) {
      updateData.location_type = body.location_type;
    }
    if (body.operating_hours !== undefined) {
      updateData.working_hours = normalizeWorkingHours(body.operating_hours) ?? body.operating_hours;
    }

    const coordsInBody = body.latitude !== undefined || body.longitude !== undefined;

    // Handle coordinates (preserve existing when not sent)
    let finalLatitude =
      body.latitude !== undefined
        ? body.latitude != null && String(body.latitude) !== ""
          ? parseFloat(body.latitude.toString())
          : null
        : (existingLocationData as any)?.latitude;
    let finalLongitude =
      body.longitude !== undefined
        ? body.longitude != null && String(body.longitude) !== ""
          ? parseFloat(body.longitude.toString())
          : null
        : (existingLocationData as any)?.longitude;

    const existingRow = existingLocationData as any;

    const streetChanged =
      body.address_line1 !== undefined &&
      normCompare(body.address_line1) !== normCompare(existingRow?.address_line1);
    const cityChanged =
      body.city !== undefined && normCompare(body.city) !== normCompare(existingRow?.city);
    const stateChanged =
      body.state !== undefined && normCompare(body.state) !== normCompare(existingRow?.state);
    const postalChanged =
      body.postal_code !== undefined &&
      normCompare(body.postal_code) !== normCompare(existingRow?.postal_code);
    const countryChanged =
      body.country !== undefined && normCompare(body.country) !== normCompare(existingRow?.country);
    const line2Changed =
      body.address_line2 !== undefined &&
      normCompare(body.address_line2) !== normCompare(existingRow?.address_line2);

    const physicalAddressChanged =
      streetChanged || cityChanged || stateChanged || postalChanged || countryChanged || line2Changed;

    const addressChanged = physicalAddressChanged;

    let geocodeFeature: MapboxGeocodeFeatureLike | null = null;
    let didRegeocode = false;

    if (addressChanged && !coordsInBody) {
      try {
        const mapbox = await getMapboxService();
        const fullAddress = [
          body.address_line1 || (existingLocationData as any)?.address_line1,
          body.address_line2 !== undefined ? body.address_line2 : (existingLocationData as any)?.address_line2,
          body.city || (existingLocationData as any)?.city,
          body.state !== undefined ? body.state : (existingLocationData as any)?.state,
          body.postal_code !== undefined ? body.postal_code : (existingLocationData as any)?.postal_code,
          body.country || (existingLocationData as any)?.country,
        ]
          .filter(Boolean)
          .join(", ");

        const geocodeResults = await mapbox.geocode(fullAddress, {
          country: body.country || (existingLocationData as any)?.country,
          limit: 1,
        });

        if (geocodeResults.length > 0) {
          const result = geocodeResults[0];
          geocodeFeature = result as MapboxGeocodeFeatureLike;
          didRegeocode = true;
          finalLongitude = result.center[0];
          finalLatitude = result.center[1];
        }
      } catch (error) {
        console.warn("Geocoding failed:", error);
      }
    }

    updateData.latitude = finalLatitude;
    updateData.longitude = finalLongitude;

    applyPlaceFieldsOnPatch(updateData, body, existingRow ?? {}, {
      geocodeFeature,
      didRegeocode,
      finalLatitude: finalLatitude ?? null,
      finalLongitude: finalLongitude ?? null,
    });

    if (body.is_primary === true) {
      await getSupabaseAdmin()
        .from("provider_locations")
        .update({ is_primary: false } as any)
        .eq("provider_id", providerId)
        .neq("id", id);
    }

    const { data: updatedLocation, error: updateError } = await (getSupabaseAdmin()
      .from("provider_locations") as any)
      .update(updateData)
      .eq("id", id)
      .select()
      .single();

    if (updateError || !updatedLocation) {
      throw updateError || new Error("Failed to update location");
    }

    await ensureProviderHasPrimaryLocation(supabase, providerId);

    // Map working_hours to operating_hours for frontend consistency
    const mappedLocation = {
      ...updatedLocation,
      operating_hours: (updatedLocation as any).working_hours || {},
    };

    // If this location is being set as primary or address changed, check for suggested zones
    const isPrimary = (updatedLocation as any).is_primary;
    
    if ((isPrimary || addressChanged) && finalLatitude != null && finalLongitude != null) {
      try {
        const { getMapboxService: getMapbox } = await import("@/lib/mapbox/mapbox");
        const mapbox = await getMapbox();
        
        const providerCoordinates = {
          latitude: finalLatitude,
          longitude: finalLongitude,
        };

        const city = body.city || (existingLocationData as any)?.city;
        const postal_code = body.postal_code !== undefined ? body.postal_code : (existingLocationData as any)?.postal_code;

        // Get all active platform zones
        const { data: platformZones } = await supabase
          .from("platform_zones")
          .select("*")
          .eq("is_active", true);

        // Get provider's existing selections
        const { data: existingSelections } = await supabase
          .from("provider_zone_selections")
          .select("platform_zone_id")
          .eq("provider_id", providerId);

        const selectedZoneIds = new Set((existingSelections || []).map((s: any) => s.platform_zone_id));
        const suggestedZones: any[] = [];

        for (const zone of platformZones || []) {
          if (selectedZoneIds.has(zone.id)) continue;

          let isMatch = false;
          let matchReason = "";

          // Check matches (same logic as suggest endpoint)
          if (zone.zone_type === "postal_code" && zone.postal_codes && postal_code) {
            const normalizedPostal = postal_code.replace(/\s/g, "");
            isMatch = zone.postal_codes.some((pc: string) => pc.replace(/\s/g, "") === normalizedPostal);
            if (isMatch) matchReason = `Your postal code (${postal_code}) is in this zone`;
          } else if (zone.zone_type === "city" && zone.cities && city) {
            const normalizedCity = city.toLowerCase().trim();
            isMatch = zone.cities.some((c: string) => c.toLowerCase().trim() === normalizedCity);
            if (isMatch) matchReason = `Your city (${city}) is in this zone`;
          } else if (zone.zone_type === "radius" && zone.center_latitude && zone.center_longitude && zone.radius_km) {
            const zoneCenter = {
              latitude: parseFloat(zone.center_latitude.toString()),
              longitude: parseFloat(zone.center_longitude.toString()),
            };
            const distance = mapbox.calculateDistance(zoneCenter, providerCoordinates);
            isMatch = distance <= zone.radius_km;
            if (isMatch) matchReason = `Your location is ${distance.toFixed(1)}km from zone center`;
          } else if (zone.zone_type === "polygon" && zone.polygon_coordinates) {
            const polygon = zone.polygon_coordinates;
            if (Array.isArray(polygon) && polygon.length > 0) {
              const ring = Array.isArray(polygon[0]) ? polygon[0] : polygon;
              const polygonCoords = ring.map((coord: any) => {
                if (Array.isArray(coord)) {
                  return { longitude: coord[0], latitude: coord[1] };
                }
                return { longitude: coord.lng || coord.longitude, latitude: coord.lat || coord.latitude };
              });

              let inside = false;
              for (let i = 0, j = polygonCoords.length - 1; i < polygonCoords.length; j = i++) {
                const xi = polygonCoords[i].longitude;
                const yi = polygonCoords[i].latitude;
                const xj = polygonCoords[j].longitude;
                const yj = polygonCoords[j].latitude;

                const intersect =
                  yi > providerCoordinates.latitude !== yj > providerCoordinates.latitude &&
                  providerCoordinates.longitude < ((xj - xi) * (providerCoordinates.latitude - yi)) / (yj - yi) + xi;

                if (intersect) inside = !inside;
              }
              isMatch = inside;
              if (isMatch) matchReason = "Your location is within this polygon zone";
            }
          }

          if (isMatch) {
            suggestedZones.push({
              ...zone,
              match_reason: matchReason,
            });
          }
        }

        // Return location with suggested zones if any found
        if (suggestedZones.length > 0) {
          return successResponse({
            ...mappedLocation,
            coordinates_missing:
              finalLatitude == null || finalLongitude == null,
            _metadata: {
              suggested_zones: suggestedZones,
              has_zone_suggestions: true,
            },
          } as any);
        }
      } catch (error) {
        console.warn("Failed to get zone suggestions:", error);
        // Continue without suggestions
      }
    }

    return successResponse({
      ...mappedLocation,
      coordinates_missing: finalLatitude == null || finalLongitude == null,
    });
  } catch (error) {
    return handleApiError(error, "Failed to update location");
  }
}

/**
 * DELETE /api/provider/locations/[id]
 * 
 * Delete a location
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // Check permission to edit settings (locations are settings)
    const permissionCheck = await requirePermission('edit_settings', request);
    if (!permissionCheck.authorized) {
      return permissionCheck.response!;
    }
    const { user } = permissionCheck;

    const supabase = await getSupabaseServer(request);
    const { id } = await params;

    // Get provider ID
    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    // Verify location belongs to provider
    const { data: existingLocation } = await getSupabaseAdmin()
      .from("provider_locations")
      .select("id, is_primary")
      .eq("id", id)
      .eq("provider_id", providerId)
      .single();

    if (!existingLocation) {
      return notFoundResponse("Location not found");
    }

    // Try hard delete first; if location is referenced (bookings, sales, staff, etc.), soft-delete instead
    const { error: deleteError } = await getSupabaseAdmin()
      .from("provider_locations")
      .delete()
      .eq("id", id);

    if (deleteError) {
      const errAny = deleteError as { code?: string; message?: string };
      const code = errAny.code;
      const msg = (errAny.message || "").toLowerCase();
      // PostgreSQL FK violation = location is in use (code shape varies by PostgREST/driver)
      if (code === "23503" || msg.includes("foreign key") || msg.includes("violates foreign key")) {
        const { error: updateError } = await (getSupabaseAdmin()
          .from("provider_locations") as any)
          .update({ is_active: false })
          .eq("id", id);
        if (updateError) {
          return errorResponse(
            "This location is in use (bookings, staff, or sales) and could not be deactivated. Please remove or reassign dependencies first.",
            "LOCATION_IN_USE",
            400
          );
        }
        await ensureProviderHasPrimaryLocation(supabase, providerId);
        return successResponse({ success: true, deactivated: true });
      }
      throw deleteError;
    }

    await ensureProviderHasPrimaryLocation(supabase, providerId);
    return successResponse({ success: true });
  } catch (error) {
    return handleApiError(error, "Failed to delete location");
  }
}
