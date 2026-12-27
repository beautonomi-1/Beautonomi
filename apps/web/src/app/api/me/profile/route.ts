import { NextRequest } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import {
  successResponse,
  notFoundResponse,
  handleApiError,
  requireRoleInApi,
  getProviderIdForUser,
} from "@/lib/supabase/api-helpers";
import { getMapboxService } from "@/lib/mapbox/mapbox";
import { resolveIdentityVerificationDisplay } from "@/lib/verification/resolve-identity-verification-display";
import { getUserAuthSecurityState } from "@/lib/auth/user-auth-security-state";
import { bootstrapPreferredHomeTenantForAuthedUser } from "@/lib/tenant/assign-preferred-home-tenant-from-host";
import { syncUserAuthMetadataToPublicProfile } from "@/lib/auth/sync-user-auth-metadata";
import type { User } from "@/types/beautonomi";
import { isSupportedLanguageCode, normalizeLanguageCode } from "@/lib/i18n/config";
import { isSelectableIanaTimeZone } from "@/lib/preferences/iana-timezone-options";
import { phoneVerifiedResetPatch } from "@/lib/account/phone-verified-reset";
import { providerOnboardingDobError } from "@/lib/provider/provider-onboarding-age";

/**
 * §Release-audit 2026-04: PATCH /api/me/profile updates the customer's
 * default `user_addresses` row when `body.address` is present, but it
 * previously never geocoded. That left the `latitude` / `longitude` cols
 * stale on updates and null on inserts — which silently corrupts travel
 * fee calculations in the provider app (see `calculateTravelFeeForHold`
 * and `computeTravelFee`, both of which key off those exact coords).
 *
 * This helper mirrors the geocoding step in /api/me/addresses so the two
 * profile surfaces agree on coordinates for every persisted address.
 */
/**
 * Shape the customer's default address for /api/me/profile responses.
 * §Release-audit 2026-04: expose `latitude` / `longitude` too — without
 * them the customer booking flow can't supply coords to POST
 * /api/public/booking-holds, which then skips travel-fee computation
 * entirely and ships `travel_fee: 0` into the booking.
 */
/** Bad input: returned as a 400 with this message instead of a generic 500. */
function validationError(message: string): Error {
  return Object.assign(new Error(message), { status: 400, code: "VALIDATION_ERROR" });
}

function formatDefaultAddress(defaultAddress: unknown): {
  country: string;
  line1: string;
  line2: string;
  city: string;
  state: string;
  postal_code: string;
  street: string;
  apt: string;
  zip: string;
  latitude: number | null;
  longitude: number | null;
} | null {
  if (!defaultAddress || typeof defaultAddress !== "object") return null;
  const a = defaultAddress as {
    country?: string | null;
    address_line1?: string | null;
    address_line2?: string | null;
    city?: string | null;
    state?: string | null;
    postal_code?: string | null;
    latitude?: number | string | null;
    longitude?: number | string | null;
  };
  const lat =
    typeof a.latitude === "number"
      ? a.latitude
      : a.latitude != null && a.latitude !== ""
        ? Number(a.latitude)
        : null;
  const lng =
    typeof a.longitude === "number"
      ? a.longitude
      : a.longitude != null && a.longitude !== ""
        ? Number(a.longitude)
        : null;
  return {
    country: a.country || "",
    line1: a.address_line1 || "",
    line2: a.address_line2 || "",
    city: a.city || "",
    state: a.state || "",
    postal_code: a.postal_code || "",
    street: a.address_line1 || "",
    apt: a.address_line2 || "",
    zip: a.postal_code || "",
    latitude: Number.isFinite(lat) ? (lat as number) : null,
    longitude: Number.isFinite(lng) ? (lng as number) : null,
  };
}

async function geocodeCustomerAddress(
  line1: string,
  line2: string,
  city: string,
  state: string,
  postalCode: string,
  country: string,
): Promise<{ latitude: number | null; longitude: number | null }> {
  if (!line1.trim() || !city.trim()) {
    return { latitude: null, longitude: null };
  }
  try {
    const mapbox = await getMapboxService();
    const q = [line1, line2, city, state, postalCode, country]
      .map((s) => (typeof s === "string" ? s.trim() : ""))
      .filter(Boolean)
      .join(", ");
    const iso =
      country && /^[A-Za-z]{2}$/.test(country.trim())
        ? country.trim().toUpperCase()
        : undefined;
    const results = await mapbox.geocode(q, {
      country: iso,
      limit: 1,
    });
    const first = results[0];
    if (first?.center) {
      return { longitude: first.center[0], latitude: first.center[1] };
    }
  } catch (err) {
    console.warn("[/api/me/profile] address geocode failed:", err);
  }
  return { latitude: null, longitude: null };
}

/** User row from users table (select *) with optional profile fields */
type UserRow = {
  id: string;
  full_name?: string | null;
  email?: string | null;
  preferred_name?: string | null;
  handle?: string | null;
  email_verified?: boolean;
  phone_verified?: boolean;
  emergency_contact_name?: string | null;
  emergency_contact_relationship?: string | null;
  emergency_contact_phone?: string | null;
  emergency_contact_email?: string | null;
  emergency_contact_country_code?: string | null;
  preferred_language?: string | null;
  signup_source?: string | null;
  identity_verification_status?: string | null;
  password_changed_at?: string | null;
  preferred_home_tenant_id?: string | null;
  [key: string]: unknown;
};

/**
 * GET /api/me/profile
 * 
 * Get current user's profile
 */
export async function GET(request: NextRequest) {
  try {
    const { user } = await requireRoleInApi(
      // §provider-setup-seamless-ux 2026-05: include `provider_onboarding`
      // so brand-new providers can read their profile before promotion.
      ['customer', 'provider_owner', 'provider_staff', 'superadmin', 'provider_onboarding'],
      request,
    );
    const supabase = await getSupabaseServer(request);

    // Signup / first session: bind customer to Host-mapped market when still unset.
    await bootstrapPreferredHomeTenantForAuthedUser(user.id, request);

    const { data: { user: authUser } } = await supabase.auth.getUser();
    if (authUser) {
      await syncUserAuthMetadataToPublicProfile(getSupabaseAdmin(), user.id, authUser);
    }

    const { data: userData, error } = await supabase
      .from("users")
      .select("*")
      .eq("id", user.id)
      .single();

    if (error || !userData) {
      return notFoundResponse("User not found");
    }

    const u = userData as UserRow;
    const emailChangePending = Boolean(
      authUser && typeof (authUser as { new_email?: string | null }).new_email === "string" && (authUser as { new_email?: string | null }).new_email,
    );
    if (authUser?.email && u.email !== authUser.email) {
      await supabase
        .from("users")
        .update({ email: authUser.email })
        .eq("id", user.id);
      u.email = authUser.email;
    }
    const authSecurity = authUser
      ? await getUserAuthSecurityState(supabase, authUser, u)
      : null;

    // Get default address, verification, and profile data in parallel for better performance
    const [addressResult, verificationResult, profileResult] = await Promise.allSettled([
      supabase
        .from("user_addresses")
        .select("*")
        .eq("user_id", user.id)
        .eq("is_default", true)
        .maybeSingle(), // Use maybeSingle to avoid errors if no address exists
      supabase
        .from("user_verifications")
        .select("id, status, submitted_at, rejection_reason, document_url, document_type")
        .eq("user_id", user.id)
        .order("submitted_at", { ascending: false })
        .limit(1)
        .maybeSingle(), // Use maybeSingle to avoid errors if no verification exists
      supabase
        .from("user_profiles")
        .select("beauty_preferences, privacy_settings, business_preferences, about, interests")
        .eq("user_id", user.id)
        .maybeSingle(),
    ]);

    const defaultAddress = addressResult.status === 'fulfilled' ? addressResult.value.data : null;
    const verification = verificationResult.status === 'fulfilled' ? verificationResult.value.data : null;
    const profileData = profileResult.status === 'fulfilled' ? profileResult.value.data : null;

    // Parse full_name into first_name and last_name
    const fullName = userData.full_name || "";
    const nameParts = fullName.trim().split(/\s+/);
    const first_name = nameParts[0] || "";
    const last_name = nameParts.slice(1).join(" ") || "";

    const identityFields = resolveIdentityVerificationDisplay(u, verification);

    const formattedData = {
      ...userData,
      first_name,
      last_name,
      preferred_name: u.preferred_name ?? null,
      handle: u.handle ?? null,
      // Derive email_verified from both the users row and auth.users.email_confirmed_at.
      // users.email_verified may lag when Supabase auth confirms the email (no trigger
      // syncs it back automatically). profile-completion uses the same dual-source check.
      email_verified:
        u.email_verified ||
        !!(authUser as { email_confirmed_at?: string | null } | null)?.email_confirmed_at ||
        false,
      phone_verified: u.phone_verified ?? false,
      address: formatDefaultAddress(defaultAddress),
      emergency_contact: {
        name: u.emergency_contact_name || "",
        relationship: u.emergency_contact_relationship || "",
        language: u.emergency_contact_language || "",
        email: u.emergency_contact_email ?? "",
        country_code: u.emergency_contact_country_code ?? "",
        phone: u.emergency_contact_phone || "",
      },
      ...identityFields,
      about: profileData?.about ?? null,
      interests: profileData?.interests ?? null,
      beauty_preferences: profileData?.beauty_preferences || {},
      privacy_settings: profileData?.privacy_settings || { services_booked_visible: false },
      business_preferences: profileData?.business_preferences || { email: null, enabled: false },
      password_changed_at: u.password_changed_at ?? null,
      auth_security: authSecurity,
      email_change_pending: emailChangePending,
    };

    const providerId = await getProviderIdForUser(user.id, supabase, { request });
    if (providerId) {
      const { data: providerRow } = await supabase
        .from("providers")
        .select("rating_average, review_count")
        .eq("id", providerId)
        .maybeSingle();
      const pr = providerRow as { rating_average: number | null; review_count: number | null } | null;
      Object.assign(formattedData, {
        provider_rating_average: pr != null ? Number(pr.rating_average) || 0 : null,
        provider_review_count: pr != null ? Number(pr.review_count) || 0 : null,
      });
    } else {
      Object.assign(formattedData, {
        provider_rating_average: null,
        provider_review_count: null,
      });
    }

    const userEmail = (u.email ?? authUser?.email ?? "").trim().toLowerCase();
    if (userEmail && userEmail.includes("@") && !userEmail.includes("beautonomi.invalid")) {
      try {
        const admin = getSupabaseAdmin();
        const { data: waitingGiftCards } = await admin
          .from("gift_cards")
          .select("id, code, balance, currency, metadata")
          .gt("balance", 0)
          .eq("is_active", true)
          .filter("metadata->>recipient_email", "eq", userEmail);
        const waiting = waitingGiftCards ?? [];
        Object.assign(formattedData, {
          pending_gift_cards: waiting.map((gc) => ({
            id: gc.id,
            code: gc.code,
            balance: Number(gc.balance ?? 0),
            currency: gc.currency,
          })),
        });
      } catch {
        Object.assign(formattedData, { pending_gift_cards: [] });
      }
    } else {
      Object.assign(formattedData, { pending_gift_cards: [] });
    }

    const res = successResponse(formattedData);
    res.headers.set("Cache-Control", "private, max-age=30, stale-while-revalidate=60");
    return res;
  } catch (error) {
    // Log the error for debugging
    console.error("Error in GET /api/me/profile:", error);
    return handleApiError(error, "Failed to fetch profile");
  }
}

/**
 * PATCH /api/me/profile
 * 
 * Update current user's profile
 */
export async function PATCH(request: NextRequest) {
  try {
    const { user } = await requireRoleInApi(
      // §provider-setup-seamless-ux 2026-05: include `provider_onboarding` so
      // brand-new providers can complete their personal profile bio (which
      // gates the freelancer `personal-profile` setup step) without waiting
      // for role promotion.
      ['customer', 'provider_owner', 'provider_staff', 'superadmin', 'provider_onboarding'],
      request,
    );
    const body = await request.json();
    const supabase = await getSupabaseServer(request);

    if (body.preferred_home_tenant_id === undefined) {
      await bootstrapPreferredHomeTenantForAuthedUser(user.id, request);
    }

    const updates: Record<string, any> = {};

    // Handle first_name and last_name (combine into full_name)
    if (body.first_name !== undefined || body.last_name !== undefined) {
      const { data: currentUser } = await supabase
        .from("users")
        .select("full_name")
        .eq("id", user.id)
        .single();
      
      const currentFullName = currentUser?.full_name || "";
      const nameParts = currentFullName.trim().split(/\s+/);
      const currentFirst = nameParts[0] || "";
      const currentLast = nameParts.slice(1).join(" ") || "";
      
      const first = body.first_name !== undefined ? body.first_name : currentFirst;
      const last = body.last_name !== undefined ? body.last_name : currentLast;
      updates.full_name = `${first} ${last}`.trim();
    }

    // Handle preferred_name
    if (body.preferred_name !== undefined) {
      updates.preferred_name = body.preferred_name || null;
    }

    // Handle handle (username)
    if (body.handle !== undefined) {
      const handle = body.handle?.trim() || null;
      if (handle) {
        // Validate handle format (alphanumeric + underscore, 3-50 chars)
        if (!/^[a-zA-Z0-9_]{3,50}$/.test(handle)) {
          throw validationError("Handle must be 3-50 characters and contain only letters, numbers, and underscores");
        }
        // Check if handle is already taken (case-insensitive)
        const { data: existingUser } = await supabase
          .from("users")
          .select("id")
          .eq("handle", handle)
          .neq("id", user.id)
          .maybeSingle();
        
        if (existingUser) {
          throw validationError("This handle is already taken");
        }
      }
      updates.handle = handle;
    }

    // Handle other user fields
    if (body.phone !== undefined) {
      const { data: currentPhoneRow } = await supabase
        .from("users")
        .select("phone")
        .eq("id", user.id)
        .maybeSingle();
      Object.assign(
        updates,
        phoneVerifiedResetPatch(
          (currentPhoneRow as { phone?: string | null } | null)?.phone,
          body.phone,
        ),
      );
    }
    if (body.avatar_url !== undefined) updates.avatar_url = body.avatar_url;
    if (body.date_of_birth !== undefined) {
      // Customers stay 13+. Provider owners and onboarding accounts must be 18+
      // to match Didit legal details and provider listing rules.
      if (body.date_of_birth !== null) {
        const dob = new Date(body.date_of_birth as string);
        if (isNaN(dob.getTime())) {
          throw validationError("Invalid date_of_birth format. Expected YYYY-MM-DD.");
        }
        const requiresProviderAge =
          user.role === "provider_owner" || user.role === "provider_onboarding";
        if (requiresProviderAge) {
          const dobError = providerOnboardingDobError(String(body.date_of_birth));
          if (dobError) throw validationError(dobError);
        } else {
          const minAgeDate = new Date();
          minAgeDate.setFullYear(minAgeDate.getFullYear() - 13);
          if (dob > minAgeDate) {
            throw validationError("You must be at least 13 years old to use Beautonomi.");
          }
        }
      }
      updates.date_of_birth = body.date_of_birth;
    }
    if (body.preferred_language !== undefined) {
      const lang = String(body.preferred_language ?? "").trim();
      if (lang && !isSupportedLanguageCode(lang)) {
        throw validationError("Unsupported preferred_language");
      }
      updates.preferred_language = lang ? normalizeLanguageCode(lang) : null;
    }
    if (body.signup_source !== undefined) {
      const allowed: string[] = [
        "google", "social_instagram", "social_facebook", "social_twitter",
        "friend_or_family", "blog_or_article", "app_store", "provider_referral", "other",
      ];
      const v = body.signup_source === null || body.signup_source === "" ? null : String(body.signup_source).trim();
      const normalized = v && allowed.includes(v) ? v : (v ? "other" : null);
      // First-write wins — do not overwrite an existing signup source.
      const { data: existingSignup } = await supabase
        .from("users")
        .select("signup_source")
        .eq("id", user.id)
        .maybeSingle();
      const currentSignup = (existingSignup as { signup_source?: string | null } | null)?.signup_source;
      if (!currentSignup && normalized) {
        updates.signup_source = normalized;
      }
    }
    if (body.preferred_currency !== undefined) {
      const currency = String(body.preferred_currency ?? "").trim().toUpperCase();
      if (currency && !/^[A-Z]{3}$/.test(currency)) {
        throw validationError("Invalid preferred_currency");
      }
      updates.preferred_currency = currency || null;
    }
    if (body.timezone !== undefined) {
      const tz = body.timezone == null ? "" : String(body.timezone).trim();
      if (!tz || !isSelectableIanaTimeZone(tz)) {
        throw validationError("Unsupported timezone");
      }
      updates.timezone = tz;
    }
    if (body.preferred_home_tenant_id !== undefined) {
      const v = body.preferred_home_tenant_id;
      if (v === null || v === "") {
        updates.preferred_home_tenant_id = null;
      } else {
        const admin = getSupabaseAdmin();
        const { data: trow } = await admin
          .from("tenants")
          .select("id")
          .eq("id", v)
          .eq("is_active", true)
          .maybeSingle();
        if (!trow?.id) {
          throw validationError("Invalid preferred_home_tenant_id");
        }
        updates.preferred_home_tenant_id = v;
      }
    }
    // email_verified and phone_verified are INTENTIONALLY excluded from client PATCH.
    // They are set only by trusted server paths:
    //   - email_verified: Supabase auth webhook / POST /api/me/phone/verify
    //   - phone_verified: POST /api/me/phone/verify (reads supabase.auth.getUser() phone_confirmed_at)
    // Accepting these from the request body would allow any authenticated user to bypass
    // verification by sending { phone_verified: true } directly.

    // Handle emergency_contact object
    if (body.emergency_contact !== undefined) {
      const ec = body.emergency_contact;
      if (ec.name !== undefined) updates.emergency_contact_name = ec.name || null;
      if (ec.phone !== undefined) updates.emergency_contact_phone = ec.phone || null;
      if (ec.relationship !== undefined) updates.emergency_contact_relationship = ec.relationship || null;
      if (ec.language !== undefined) {
        const lang = String(ec.language ?? "").trim();
        if (lang && !isSupportedLanguageCode(lang)) {
          throw validationError("Unsupported emergency contact language");
        }
        updates.emergency_contact_language = lang ? normalizeLanguageCode(lang) : null;
      }
      if (ec.email !== undefined) updates.emergency_contact_email = ec.email || null;
      if (ec.country_code !== undefined) updates.emergency_contact_country_code = ec.country_code || null;
    }

    // Handle address object
    if (body.address !== undefined) {
      const address = body.address;

      // Check if default address exists (also fetch current coords so we
      // only re-geocode when the address text actually changed).
      const { data: existingAddress } = await supabase
        .from("user_addresses")
        .select("id, address_line1, address_line2, city, state, postal_code, country, latitude, longitude")
        .eq("user_id", user.id)
        .eq("is_default", true)
        .maybeSingle();

      const line1 = (address.line1 || address.street || "").toString();
      const line2 = (address.line2 || address.apt || "").toString();
      const city = (address.city || "").toString();
      const state = (address.state || "").toString();
      const postalCode = (address.postal_code || address.zip || "").toString();
      const country = (address.country || "").toString();

      const clientLat =
        typeof address.latitude === "number"
          ? address.latitude
          : address.latitude != null && address.latitude !== ""
            ? Number(address.latitude)
            : null;
      const clientLng =
        typeof address.longitude === "number"
          ? address.longitude
          : address.longitude != null && address.longitude !== ""
            ? Number(address.longitude)
            : null;

      // §Release-audit 2026-04: decide whether we need to geocode.
      // Geocode iff the client didn't provide valid coords AND either:
      // (a) we're inserting a fresh row, or
      // (b) any address line changed vs. the stored row, which makes the
      //     stored lat/lng stale for travel pricing.
      const hasClientCoords =
        clientLat != null &&
        clientLng != null &&
        Number.isFinite(clientLat) &&
        Number.isFinite(clientLng) &&
        !(clientLat === 0 && clientLng === 0);

      let latitude: number | null = hasClientCoords ? clientLat : null;
      let longitude: number | null = hasClientCoords ? clientLng : null;

      let shouldGeocode = false;
      if (!existingAddress) {
        shouldGeocode = !hasClientCoords;
      } else if (!hasClientCoords) {
        const existRow = existingAddress as {
          address_line1?: string | null;
          address_line2?: string | null;
          city?: string | null;
          state?: string | null;
          postal_code?: string | null;
          country?: string | null;
          latitude?: number | null;
          longitude?: number | null;
        };
        const norm = (s: string | null | undefined) => (s ?? "").trim().toLowerCase();
        const addressTextChanged =
          norm(existRow.address_line1) !== norm(line1) ||
          norm(existRow.address_line2) !== norm(line2) ||
          norm(existRow.city) !== norm(city) ||
          norm(existRow.state) !== norm(state) ||
          norm(existRow.postal_code) !== norm(postalCode) ||
          norm(existRow.country) !== norm(country);

        if (addressTextChanged) {
          shouldGeocode = true;
        } else {
          // Preserve existing coords untouched on a no-op update.
          latitude = existRow.latitude ?? null;
          longitude = existRow.longitude ?? null;
        }
      }

      if (shouldGeocode) {
        const geo = await geocodeCustomerAddress(line1, line2, city, state, postalCode, country);
        latitude = geo.latitude;
        longitude = geo.longitude;
      }

      const addressData = {
        user_id: user.id,
        address_line1: line1,
        address_line2: line2,
        city,
        state,
        postal_code: postalCode,
        country,
        latitude,
        longitude,
        is_default: true,
        customer_managed_home: true,
      };

      if (existingAddress) {
        // Update existing default address
        const { error: addressError } = await supabase
          .from("user_addresses")
          .update(addressData)
          .eq("id", (existingAddress as { id: string }).id);

        if (addressError) {
          throw new Error(`Failed to update address: ${addressError.message}`);
        }
      } else {
        // Create new default address (unset other defaults first)
        await supabase
          .from("user_addresses")
          .update({ is_default: false })
          .eq("user_id", user.id)
          .eq("is_default", true);

        const { error: addressError } = await supabase
          .from("user_addresses")
          .insert(addressData);

        if (addressError) {
          throw new Error(`Failed to create address: ${addressError.message}`);
        }
      }
    }

    // §provider-setup-seamless-ux 2026-05: persist the freelancer personal
    // profile bio. `user_profiles.about` is what the setup-status route reads
    // for the `personal-profile` step (gates freelancer onboarding), so this
    // PATCH is what flips that step to completed.
    if (body.about !== undefined || body.biography_title !== undefined) {
      const aboutValue =
        body.about === undefined
          ? undefined
          : typeof body.about === "string"
            ? body.about.trim() || null
            : null;
      const biographyTitleValue =
        body.biography_title === undefined
          ? undefined
          : typeof body.biography_title === "string"
            ? body.biography_title.trim() || null
            : null;

      const profileUpdates: Record<string, unknown> = {};
      if (aboutValue !== undefined) profileUpdates.about = aboutValue;
      if (biographyTitleValue !== undefined)
        profileUpdates.biography_title = biographyTitleValue;

      const { data: existingProfileRow } = await supabase
        .from("user_profiles")
        .select("user_id")
        .eq("user_id", user.id)
        .maybeSingle();

      if (existingProfileRow) {
        const { error: profileError } = await supabase
          .from("user_profiles")
          .update(profileUpdates)
          .eq("user_id", user.id);
        if (profileError) {
          throw new Error(
            `Failed to update personal profile: ${profileError.message}`,
          );
        }
      } else {
        const { error: profileError } = await supabase
          .from("user_profiles")
          .insert({ user_id: user.id, ...profileUpdates });
        if (profileError) {
          throw new Error(
            `Failed to create personal profile: ${profileError.message}`,
          );
        }
      }
    }

    // Handle business preferences (Beautonomi for Business)
    if (body.business_email !== undefined || body.business_features_enabled !== undefined) {
      const { data: existingProfile } = await supabase
        .from("user_profiles")
        .select("business_preferences")
        .eq("user_id", user.id)
        .maybeSingle();
      type ProfileRow = { business_preferences?: { email?: string | null; enabled?: boolean } | null };
      const current = (existingProfile as ProfileRow)?.business_preferences ?? { email: null, enabled: false };
      const businessPreferences = {
        email: body.business_email !== undefined ? (body.business_email || null) : current.email,
        enabled: body.business_features_enabled !== undefined ? Boolean(body.business_features_enabled) : current.enabled,
      };
      if (existingProfile) {
        const { error: profileError } = await supabase
          .from("user_profiles")
          .update({ business_preferences: businessPreferences })
          .eq("user_id", user.id);
        if (profileError) throw new Error(`Failed to update business preferences: ${profileError.message}`);
      } else {
        const { error: profileError } = await supabase
          .from("user_profiles")
          .insert({ user_id: user.id, business_preferences: businessPreferences });
        if (profileError) throw new Error(`Failed to save business preferences: ${profileError.message}`);
      }
    }

    // Update email in auth: with “Secure email change”, Supabase emails both addresses;
    // the new email is applied only after the required confirmations. Do not write users.email until then.
    //
    // §provider-profile-auth-fix 2026-05: mobile clients (Expo provider/customer)
    // hit this route through a Bearer-token-only Supabase client created in
    // `getSupabaseServer`. `supabase.auth.updateUser` requires a *local* session
    // in storage (it goes through `_useSession`), which a bearer-only client
    // doesn't have, so it throws `AuthSessionMissingError("Auth session missing!")`.
    // The provider profile UI always sent `email: profile.email` even when the
    // address was the only change, which caused every Save to fail. We now:
    //   1. Resolve the *current* auth email up front.
    //   2. Only call `supabase.auth.updateUser` when the email actually changed.
    //   3. Skip the auth call entirely when the candidate matches the current
    //      address — the no-op is silently absorbed.
    let emailChangePending = false;
    if (body.email !== undefined) {
      const candidateEmail =
        typeof body.email === "string" ? body.email.trim() : body.email;
      const { data: { user: currentAuthUser } } = await supabase.auth.getUser();
      const currentEmail = (currentAuthUser?.email ?? "").trim().toLowerCase();
      const pendingNewEmail =
        typeof (currentAuthUser as { new_email?: string | null } | null)?.new_email === "string"
          ? ((currentAuthUser as { new_email?: string | null }).new_email ?? "").trim().toLowerCase()
          : "";
      const normalizedCandidate =
        typeof candidateEmail === "string" ? candidateEmail.toLowerCase() : "";

      const isSameAsCurrent =
        normalizedCandidate === "" || normalizedCandidate === currentEmail;
      const isAlreadyPending =
        normalizedCandidate !== "" && normalizedCandidate === pendingNewEmail;

      if (isAlreadyPending) {
        emailChangePending = true;
      } else if (!isSameAsCurrent) {
        const { error: emailError } = await supabase.auth.updateUser({
          email: candidateEmail,
        });
        if (emailError) {
          // Preserve AuthError.status so handleApiError can return 4xx (rate limits, weak email, etc.)
          throw emailError;
        }
        emailChangePending = true;
      }
      // Do not set updates.email – sync from auth after user confirms (see GET profile)
    }

    // If only email change, no DB update; return current profile and tell frontend to show verification message
    if (emailChangePending && Object.keys(updates).length === 0) {
      const { data: userData } = await supabase
        .from("users")
        .select("*")
        .eq("id", user.id)
        .single();
      if (userData) {
        const u = userData as UserRow;
        const fullName = u.full_name || "";
        const nameParts = fullName.trim().split(/\s+/);
        const { data: defaultAddress } = await supabase
          .from("user_addresses")
          .select("*")
          .eq("user_id", user.id)
          .eq("is_default", true)
          .maybeSingle();
        const { data: verification } = await supabase
          .from("user_verifications")
          .select("id, status")
          .eq("user_id", user.id)
          .eq("status", "approved")
          .limit(1)
          .maybeSingle();
        const { data: updatedProfileData } = await supabase
          .from("user_profiles")
          .select("beauty_preferences, privacy_settings")
          .eq("user_id", user.id)
          .maybeSingle();
        const formattedData = {
          ...userData,
          first_name: nameParts[0] || "",
          last_name: nameParts.slice(1).join(" ") || "",
          preferred_name: u.preferred_name ?? null,
          handle: u.handle ?? null,
          email_verified: u.email_verified ?? false,
          phone_verified: u.phone_verified ?? false,
          address: formatDefaultAddress(defaultAddress),
          emergency_contact: {
            name: u.emergency_contact_name || "",
            relationship: u.emergency_contact_relationship || "",
            language: u.emergency_contact_language || "",
            email: u.emergency_contact_email ?? "",
            country_code: u.emergency_contact_country_code ?? "",
            phone: u.emergency_contact_phone || "",
          },
          identity_verified: !!verification,
          identity_verification_status: verification?.status ?? u.identity_verification_status ?? null,
          beauty_preferences: updatedProfileData?.beauty_preferences || {},
          privacy_settings: updatedProfileData?.privacy_settings || { services_booked_visible: false },
          email_change_pending: true,
        };
        return successResponse(formattedData);
      }
    }

    // Update user record
    if (Object.keys(updates).length > 0) {
      const { data: userData, error } = await supabase
        .from("users")
        .update(updates)
        .eq("id", user.id)
        .select()
        .single();

      if (error || !userData) {
        throw new Error(error?.message || "Failed to update profile");
      }

      // Return formatted response
      const { data: defaultAddress } = await supabase
        .from("user_addresses")
        .select("*")
        .eq("user_id", user.id)
        .eq("is_default", true)
        .maybeSingle();

      const { data: verification } = await supabase
        .from("user_verifications")
        .select("id, status")
        .eq("user_id", user.id)
        .eq("status", "approved")
        .limit(1)
        .maybeSingle();

      const u = userData as UserRow;
      const fullName = u.full_name || "";
      const nameParts = fullName.trim().split(/\s+/);
      const first_name = nameParts[0] || "";
      const last_name = nameParts.slice(1).join(" ") || "";

      const { data: updatedProfileData } = await supabase
        .from("user_profiles")
        .select("beauty_preferences, privacy_settings")
        .eq("user_id", user.id)
        .maybeSingle();

      const formattedData = {
        ...userData,
        first_name,
        last_name,
        preferred_name: u.preferred_name ?? null,
        handle: u.handle ?? null,
        email_verified: u.email_verified ?? false,
        phone_verified: u.phone_verified ?? false,
        address: formatDefaultAddress(defaultAddress),
        emergency_contact: {
          name: u.emergency_contact_name || "",
          relationship: u.emergency_contact_relationship || "",
          language: u.emergency_contact_language || "",
          email: u.emergency_contact_email ?? "",
          country_code: u.emergency_contact_country_code ?? "",
          phone: u.emergency_contact_phone || "",
        },
        identity_verified: !!verification,
        identity_verification_status: verification?.status ?? u.identity_verification_status ?? null,
        beauty_preferences: updatedProfileData?.beauty_preferences || {},
        privacy_settings: updatedProfileData?.privacy_settings || { services_booked_visible: false },
        ...(emailChangePending ? { email_change_pending: true } : {}),
      };

      return successResponse(formattedData);
    }

    // If no updates, return current data
    const { data: userData } = await supabase
      .from("users")
      .select("*")
      .eq("id", user.id)
      .single();

    return successResponse(userData as User);
  } catch (error) {
    return handleApiError(error, "Failed to update profile");
  }
}
