"use client";

import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";

import { useState, useEffect } from "react";
import { motion } from "framer-motion";
import { Building2, Home, MapPin, AlertCircle, Check, Briefcase, Star, Loader2, LocateFixed } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { BookingState, BookingMode } from "../booking-flow";
import { fetcher, FetchError } from "@/lib/http/fetcher";
import { formatPublicLocationSubtitle, fetchProviderContactDisclosure } from "@/lib/providers/fetch-provider-contact";
import { toast } from "sonner";
import { useAuth } from "@/providers/AuthProvider";
import { useConfigBundle } from "@/providers/ConfigBundleProvider";
import { useTranslation } from "@beautonomi/i18n";
import AddressAutocomplete from "@/components/mapbox/AddressAutocomplete";
import { useSavedAddresses } from "@/hooks/useSavedAddresses";
import { HOUSE_CALL_CONFIG } from "@/lib/config/house-call-config";
import { useAtHomeAddressPrefill } from "@/hooks/use-at-home-address-prefill";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

type LocationValidatePayload = {
  data: {
    valid: boolean;
    travelFee: number;
    zoneId: string | null;
    distanceKm?: number;
    travelTimeMinutes?: number;
    coordinates?: { latitude: number; longitude: number };
    address?: {
      line1: string;
      city: string;
      country: string;
      postalCode?: string;
      fullAddress: string;
      state?: string;
    };
    reason?: string;
    breakdown?: Array<{ label: string; amount: number }>;
    quoteToken?: string | null;
  };
};

interface StepVenueChoiceProps {
  bookingState: BookingState;
  updateBookingState: (updates: Partial<BookingState>) => void;
  onNext: () => void;
  onRequireAuth?: () => void;
  providerSlug?: string;
  providerVenue?: {
    loaded: boolean;
    supportsSalon: boolean;
    supportsHouseCalls: boolean;
    salonLocations: Array<{ id: string; is_primary?: boolean }>;
  };
}

interface ProviderLocation {
  id: string;
  name: string;
  address_line1?: string;
  address_line2?: string;
  city: string;
  state?: string;
  country: string;
  is_primary: boolean;
  location_type?: "salon" | "base";
}

export default function StepVenueChoice({
  bookingState,
  updateBookingState,
  onNext: _onNext,
  onRequireAuth,
  providerSlug,
  providerVenue,
}: StepVenueChoiceProps) {
  const { t } = useTranslation();
  const { bundle } = useConfigBundle();
  const tenantCurrency = bundle?.meta?.tenant_region?.default_currency ?? LAST_RESORT_CURRENCY;
  const { user } = useAuth();
  const formatAddressLabel = (label?: string | null) => {
    if (label === "Work") return t("web.booking.stepVenueChoice.labelWork");
    if (label === "Office") return t("web.booking.stepVenueChoice.labelOffice");
    if (label === "Other") return t("web.booking.stepVenueChoice.labelOther");
    if (!label || label === "Home") return t("web.booking.stepVenueChoice.labelHome");
    return label;
  };
  const {
    addresses: savedAddresses,
    saveAddress,
    loadAddresses,
    isLoading: isLoadingSavedAddresses,
    error: savedAddressesError,
  } = useSavedAddresses();
  const [isValidating, setIsValidating] = useState(false);
  const [isLoadingLocations, setIsLoadingLocations] = useState(false);
  const [addressInput, setAddressInput] = useState("");
  const [showAddressInput, setShowAddressInput] = useState(false);
  const [zoneError, setZoneError] = useState<string | null>(null);
  const [providerLocations, setProviderLocations] = useState<ProviderLocation[]>([]);
  const [showSaveAddressDialog, setShowSaveAddressDialog] = useState(false);
  const [addressToSave, setAddressToSave] = useState<any>(null);
  const [saveAddressLabel, setSaveAddressLabel] = useState("Home");
  const [customLabel, setCustomLabel] = useState("");
  const [offersMobileServices, setOffersMobileServices] = useState<boolean | null>(null);
  const [supportsSalon, setSupportsSalon] = useState<boolean | null>(null);
  const [isLoadingProviderInfo, setIsLoadingProviderInfo] = useState(false);
  const [serviceZones, setServiceZones] = useState<Array<{
    id: string;
    name: string;
    type: string;
    description?: string | null;
    travelFee: number;
    travelTimeMinutes?: number;
    coverage: string;
  }>>([]);
  const { state: prefillState, prefillFromCurrentLocation } = useAtHomeAddressPrefill();
  const isGettingCurrentLocation = prefillState.status === "locating";

  // Load provider info to check mobile services availability
  useEffect(() => {
    if (providerSlug) {
      loadProviderInfo();
    }
  }, [providerSlug]);

  const loadProviderInfo = async () => {
    if (!providerSlug) return;
    
    try {
      setIsLoadingProviderInfo(true);
      const [providerResponse, zonesResponse] = await Promise.all([
        fetcher.get<{ data: { supports_house_calls?: boolean; supports_salon?: boolean } }>(
          `/api/public/providers/${encodeURIComponent(providerSlug)}`
        ),
        fetcher.get<{ data: { zones?: any[] } }>(
          `/api/public/providers/${encodeURIComponent(providerSlug)}/service-zones`
        ).catch(() => ({ data: { zones: [] } })), // Silently fail if zones endpoint doesn't exist
      ]);
      
      setOffersMobileServices(providerResponse.data?.supports_house_calls === true);
      setSupportsSalon(providerResponse.data?.supports_salon === true);
      setServiceZones(zonesResponse.data?.zones || []);
    } catch (error) {
      console.error("Error loading provider info:", error);
      // Default to true if we can't load (backward compatibility)
      setOffersMobileServices(true);
      setSupportsSalon(true);
      setServiceZones([]);
    } finally {
      setIsLoadingProviderInfo(false);
    }
  };

  useEffect(() => {
    if (bookingState.mode === "salon" && providerSlug) {
      loadProviderLocations();
    }
  }, [bookingState.mode, providerSlug]);

  const loadProviderLocations = async () => {
    if (!providerSlug) return;
    
    try {
      setIsLoadingLocations(true);
      const response = await fetcher.get<{ data: { locations?: ProviderLocation[] } }>(
        `/api/public/providers/${encodeURIComponent(providerSlug)}`
      );
      const allLocations = response.data?.locations || [];
      // Only show locations where clients can visit (salon); base = distance-only
      const locations = allLocations.filter((l) => (l.location_type || "salon") === "salon");
      setProviderLocations(locations);

      if (user?.id) {
        const contact = await fetchProviderContactDisclosure(providerSlug);
        if (contact?.locations?.length) {
          const merged = locations.map((loc) => {
            const enriched = contact.locations.find((c) => c.id === loc.id);
            return enriched ? { ...loc, ...enriched, is_primary: loc.is_primary } : loc;
          });
          setProviderLocations(merged);
        }
      }

      // Auto-select location:
      // 1. If only one location, select it
      // 2. If multiple locations, select primary
      // 3. If no primary, select first one
      if (locations.length === 1) {
        updateBookingState({ selectedLocationId: locations[0].id });
      } else if (locations.length > 1) {
        const primaryLocation = locations.find((loc) => loc.is_primary) || locations[0];
        if (primaryLocation) {
          updateBookingState({ selectedLocationId: primaryLocation.id });
        }
      } else if (locations.length === 0) {
        updateBookingState({ selectedLocationId: undefined });
      }
    } catch (error) {
      console.error("Error loading provider locations:", error);
      toast.error(t("web.booking.stepVenueChoice.loadLocationsFailed"));
    } finally {
      setIsLoadingLocations(false);
    }
  };

  const getAddressIcon = (label: string) => {
    const lowerLabel = label.toLowerCase();
    if (lowerLabel.includes("home") || lowerLabel === "home") {
      return <Home className="w-5 h-5 text-primary flex-shrink-0 mt-0.5" />;
    } else if (lowerLabel.includes("work") || lowerLabel.includes("office")) {
      return <Briefcase className="w-5 h-5 text-primary flex-shrink-0 mt-0.5" />;
    }
    return <MapPin className="w-5 h-5 text-primary flex-shrink-0 mt-0.5" />;
  };

  const handleSaveAddress = async () => {
    if (!addressToSave || !user) return;

    const finalLabel = saveAddressLabel === "Other" ? customLabel : saveAddressLabel;
    if (!finalLabel || finalLabel.trim() === "") {
      toast.error(t("web.booking.stepVenueChoice.enterAddressLabel"));
      return;
    }

    const struct = addressToSave.structuredAddress;
    const address_line1 = (struct?.line1 || addressToSave.fullAddress?.split(",")[0] || "").trim();
    const city = (struct?.city || "").trim();
    const country = (struct?.country || HOUSE_CALL_CONFIG.DEFAULT_COUNTRY_NAME).trim();
    if (!address_line1 || !city || !country) {
      toast.error(t("web.booking.stepVenueChoice.addressCityCountryRequired"));
      return;
    }

    try {
      const addressData = {
        label: finalLabel.trim(),
        address_line1,
        address_line2: (addressToSave as { address_line2?: string }).address_line2 || null,
        city,
        state: struct?.state || null,
        postal_code: struct?.postalCode || null,
        country,
        latitude: addressToSave.coordinates?.lat ?? null,
        longitude: addressToSave.coordinates?.lng ?? null,
        is_default: false,
      };

      await saveAddress(addressData);
      toast.success(t("web.booking.stepVenueChoice.addressSavedAs", { label: finalLabel }));
      setShowSaveAddressDialog(false);
      setAddressToSave(null);
      setSaveAddressLabel("Home");
      setCustomLabel("");
      await loadAddresses(); // Refresh saved addresses
    } catch (error: any) {
      toast.error(error.message || t("web.booking.stepVenueChoice.saveAddressFailed"));
    }
  };

  const cartBlocksSalon = bookingState.selectedServices.some(
    (s) => s.supportsAtSalon === false,
  );
  const cartBlocksHome = bookingState.selectedServices.some(
    (s) => s.supportsAtHome === false,
  );
  const salonVenueAvailable =
    (providerVenue?.supportsSalon ?? supportsSalon ?? true) && !cartBlocksSalon;
  const houseVenueAvailable =
    (providerVenue?.supportsHouseCalls ??
      offersMobileServices ??
      true) &&
    !cartBlocksHome;

  useEffect(() => {
    if (!providerVenue?.loaded && supportsSalon === null && offersMobileServices === null) {
      return;
    }
    if (salonVenueAvailable && !houseVenueAvailable && bookingState.mode !== "salon") {
      updateBookingState({ mode: "salon" });
    } else if (
      houseVenueAvailable &&
      !salonVenueAvailable &&
      bookingState.mode !== "mobile"
    ) {
      updateBookingState({ mode: "mobile" });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    salonVenueAvailable,
    houseVenueAvailable,
    providerVenue?.loaded,
    supportsSalon,
    offersMobileServices,
  ]);

  const validateLocationForBooking = async (args: {
    addressString: string;
    line1?: string;
    city?: string;
    state?: string;
    country?: string;
    postal_code?: string;
    latitude?: number | null;
    longitude?: number | null;
  }): Promise<LocationValidatePayload["data"] | null> => {
    const slug = providerSlug?.trim();
    if (!slug) {
      throw new Error(t("web.booking.stepVenueChoice.validateAddressFailed"));
    }

    if (user) {
      try {
        const response = await fetcher.post<LocationValidatePayload>("/api/location/validate", {
          address: args.addressString,
          provider_slug: slug,
          provider_id: bookingState.providerId,
        });
        return response.data;
      } catch (error) {
        if (error instanceof FetchError && error.status === 401) {
          onRequireAuth?.();
          return null;
        }
        throw error;
      }
    }

    const lat = args.latitude;
    const lng = args.longitude;
    if (lat == null || lng == null || !Number.isFinite(lat) || !Number.isFinite(lng)) {
      toast.error(
        t("web.booking.stepVenueChoice.couldNotResolveStreet", {
          defaultValue: "Select an address from the suggestions to continue.",
        }),
      );
      return null;
    }

    try {
      const response = await fetcher.post<{
        data: {
          serviceable?: boolean;
          travelFee?: number;
          zoneId?: string | null;
          distanceKm?: number;
          travelTimeMinutes?: number;
          reason?: string;
          breakdown?: Array<{ label: string; amount: number }>;
          quoteToken?: string | null;
          errorCode?: string;
          address?: {
            line1?: string;
            city?: string;
            state?: string;
            country?: string;
            postalCode?: string;
            coordinates?: { latitude: number; longitude: number };
          };
        };
      }>(`/api/public/providers/${encodeURIComponent(slug)}/travel-quote`, {
        address: args.addressString,
        line1: args.line1,
        city: args.city,
        state: args.state,
        country: args.country,
        postal_code: args.postal_code,
        latitude: lat,
        longitude: lng,
      });
      const q = response.data;
      if (q.serviceable && typeof q.travelFee === "number") {
        const coords = q.address?.coordinates ?? { latitude: lat, longitude: lng };
        return {
          valid: true,
          travelFee: q.travelFee,
          zoneId: q.zoneId ?? null,
          distanceKm: q.distanceKm,
          travelTimeMinutes: q.travelTimeMinutes,
          coordinates: coords,
          address: {
            line1: q.address?.line1 ?? args.line1 ?? "",
            city: q.address?.city ?? args.city ?? "",
            country: q.address?.country ?? args.country ?? HOUSE_CALL_CONFIG.DEFAULT_COUNTRY_NAME,
            postalCode: q.address?.postalCode ?? args.postal_code,
            fullAddress: args.addressString,
            state: q.address?.state ?? args.state,
          },
          breakdown: q.breakdown,
          quoteToken: q.quoteToken ?? null,
        };
      }
      if (q.errorCode === "PROVIDER_LOCATION_NOT_FOUND") {
        throw new FetchError(
          t("web.booking.stepVenueChoice.providerHouseCallsNotReady"),
          404,
          "PROVIDER_LOCATION_NOT_FOUND",
        );
      }
      return {
        valid: false,
        travelFee: 0,
        zoneId: null,
        distanceKm: q.distanceKm,
        reason: q.reason ?? t("web.booking.stepVenueChoice.zoneNotServiced"),
      };
    } catch (error) {
      if (error instanceof FetchError && error.status === 401) {
        onRequireAuth?.();
        return null;
      }
      throw error;
    }
  };

  const handleModeSelect = (mode: BookingMode) => {
    setZoneError(null);
    updateBookingState({ mode });
    
    if (mode === "salon") {
      updateBookingState({ address: null });
      // Can proceed immediately for salon
    } else {
      // Show saved addresses first; do not open manual input (that hid the list).
      setShowAddressInput(false);
      void loadAddresses();
    }
  };

  const handleAddressSelect = async (address: any) => {
    setZoneError(null);
    setIsValidating(true);
    
    try {
      // Build address string from saved address or autocomplete result
      let addressString: string;
      if (address.fullAddress) {
        addressString = address.fullAddress;
      } else if (address.place_name) {
        addressString = address.place_name;
      } else if (address.address_line1) {
        // Saved address from database - re-validate to ensure it's still valid
        addressString = [
          address.address_line1,
          address.address_line2,
          address.city,
          address.state,
          address.postal_code,
          address.country,
        ]
          .filter(Boolean)
          .join(", ");
      } else {
        addressString = address.address || "";
      }

      const latitude =
        address.latitude ?? address.coordinates?.lat ?? address.coordinates?.latitude ?? null;
      const longitude =
        address.longitude ?? address.coordinates?.lng ?? address.coordinates?.longitude ?? null;

      const data = await validateLocationForBooking({
        addressString,
        line1: address.address_line1,
        city: address.city,
        state: address.state,
        country: address.country,
        postal_code: address.postal_code,
        latitude,
        longitude,
      });
      if (!data) return;

      if (data.valid) {
        // Parse access_codes if it's a string (from database JSONB)
        const parseAccessCodes = (codes: any): { gate?: string; buzzer?: string; door?: string } | undefined => {
          if (!codes) return undefined;
          if (typeof codes === 'string') {
            try {
              return JSON.parse(codes);
            } catch {
              return undefined;
            }
          }
          return codes;
        };

        const validatedAddress = {
          id: address.id,
          fullAddress: data.address?.fullAddress || addressString,
          zoneId: data.zoneId || undefined,
          travelFee: data.travelFee,
          distanceKm: data.distanceKm,
          travelTimeMinutes: data.travelTimeMinutes,
          travelQuoteToken: data.quoteToken ?? null,
          breakdown: data.breakdown,
          coordinates: data.coordinates
            ? { lat: data.coordinates.latitude, lng: data.coordinates.longitude }
            : (address.coordinates || (address.latitude && address.longitude)
              ? { lat: address.latitude, lng: address.longitude }
              : undefined),
          // Store structured address for booking creation
          structuredAddress: data.address
            ? {
                line1: data.address.line1,
                city: data.address.city,
                country: data.address.country,
                postalCode: data.address.postalCode,
              }
            : undefined,
          // Preserve house call specific fields from saved address
          apartmentUnit: address.apartment_unit || undefined,
          buildingName: address.building_name || undefined,
          floorNumber: address.floor_number || undefined,
          accessCodes: parseAccessCodes(address.access_codes),
          parkingInstructions: address.parking_instructions || undefined,
          locationLandmarks: address.location_landmarks || undefined,
        };

        updateBookingState({ address: validatedAddress });
        setShowAddressInput(false);
      } else {
        setZoneError(data.reason || t("web.booking.stepVenueChoice.zoneNotServiced"));
      }
    } catch (error) {
      if (
        error instanceof FetchError &&
        error.code === "PROVIDER_LOCATION_NOT_FOUND"
      ) {
        setZoneError(t("web.booking.stepVenueChoice.providerHouseCallsNotReady"));
      } else if (error instanceof FetchError && error.status === 401) {
        onRequireAuth?.();
      } else {
        toast.error(
          error instanceof FetchError
            ? error.message
            : t("web.booking.stepVenueChoice.validateAddressFailed")
        );
      }
    } finally {
      setIsValidating(false);
    }
  };

  const handleAddressInput = async (selectedAddress: any) => {
    if (!selectedAddress) return;

    setZoneError(null);
    setIsValidating(true);

    try {
      const addressString = selectedAddress.place_name || 
        `${selectedAddress.address_line1}, ${selectedAddress.city}, ${selectedAddress.country}`;
      
      const data = await validateLocationForBooking({
        addressString,
        line1: selectedAddress.address_line1,
        city: selectedAddress.city,
        state: selectedAddress.state,
        country: selectedAddress.country,
        postal_code: selectedAddress.postal_code,
        latitude: selectedAddress.latitude,
        longitude: selectedAddress.longitude,
      });
      if (!data) return;

      if (data.valid) {
        const respAddr = data.address;
        const structuredAddress = respAddr ? {
          line1: respAddr.line1,
          city: respAddr.city,
          state: (respAddr as { state?: string }).state,
          country: respAddr.country,
          postalCode: respAddr.postalCode,
        } : undefined;
        const validatedAddress = {
          fullAddress: respAddr?.fullAddress || addressString,
          zoneId: data.zoneId || undefined,
          travelFee: data.travelFee,
          distanceKm: data.distanceKm,
          travelTimeMinutes: data.travelTimeMinutes,
          travelQuoteToken: data.quoteToken ?? null,
          breakdown: data.breakdown,
          coordinates: data.coordinates
            ? { lat: data.coordinates.latitude, lng: data.coordinates.longitude }
            : selectedAddress.latitude && selectedAddress.longitude
              ? { lat: selectedAddress.latitude, lng: selectedAddress.longitude }
              : undefined,
          structuredAddress,
          // Preserve from autocomplete for save-address dialog
          address_line2: (selectedAddress as { address_line2?: string }).address_line2,
        };

        updateBookingState({ address: validatedAddress });
        
        // If user is logged in, offer to save address
        if (user && !savedAddresses.find(addr => 
          addr.address_line1 === validatedAddress.structuredAddress?.line1 &&
          addr.city === validatedAddress.structuredAddress?.city
        )) {
          setAddressToSave(validatedAddress);
          setShowSaveAddressDialog(true);
        }
        
        setAddressInput("");
        setShowAddressInput(false);
      } else {
        setZoneError(data.reason || t("web.booking.stepVenueChoice.zoneNotServiced"));
      }
    } catch (error) {
      if (
        error instanceof FetchError &&
        error.code === "PROVIDER_LOCATION_NOT_FOUND"
      ) {
        setZoneError(t("web.booking.stepVenueChoice.providerHouseCallsNotReady"));
      } else if (error instanceof FetchError && error.status === 401) {
        onRequireAuth?.();
      } else {
        toast.error(
          error instanceof FetchError
            ? error.message
            : t("web.booking.stepVenueChoice.validateAddressFailed")
        );
      }
    } finally {
      setIsValidating(false);
    }
  };

  const handleUseCurrentLocation = async () => {
    setZoneError(null);
    const result = await prefillFromCurrentLocation();
    if (!result) {
      toast.error(t("web.booking.stepVenueChoice.unableToGetLocation"));
      return;
    }
    const { address, latitude, longitude } = result;
    setIsValidating(true);
    try {
      const addressString = [address.line1, address.city, address.country].filter(Boolean).join(", ");
      const data = await validateLocationForBooking({
        addressString: addressString || "Current location",
        line1: address.line1,
        city: address.city,
        state: address.state,
        country: address.country || HOUSE_CALL_CONFIG.DEFAULT_COUNTRY_NAME,
        postal_code: address.postal_code,
        latitude,
        longitude,
      });
      if (!data) return;
      if (data.valid) {
        const respAddr = data.address;
        const structuredAddress = respAddr
          ? {
              line1: respAddr.line1,
              city: respAddr.city,
              state: respAddr.state,
              country: respAddr.country,
              postalCode: respAddr.postalCode,
            }
          : undefined;
        updateBookingState({
          address: {
            fullAddress: respAddr?.fullAddress || addressString,
            zoneId: data.zoneId || undefined,
            travelFee: data.travelFee,
            distanceKm: data.distanceKm,
            travelTimeMinutes: data.travelTimeMinutes,
            travelQuoteToken: data.quoteToken ?? null,
            breakdown: data.breakdown,
            coordinates: data.coordinates
              ? { lat: data.coordinates.latitude, lng: data.coordinates.longitude }
              : { lat: latitude, lng: longitude },
            structuredAddress,
          },
        });
        setShowAddressInput(false);
        toast.success(t("web.booking.stepVenueChoice.currentLocationSelected"));
        return;
      }
      setZoneError(data.reason || t("web.booking.stepVenueChoice.zoneNotServiced"));
    } catch (error) {
      if (
        error instanceof FetchError &&
        error.code === "PROVIDER_LOCATION_NOT_FOUND"
      ) {
        setZoneError(t("web.booking.stepVenueChoice.providerHouseCallsNotReady"));
      } else if (error instanceof FetchError && error.status === 401) {
        onRequireAuth?.();
      } else {
        toast.error(
          error instanceof FetchError
            ? error.message
            : t("web.booking.stepVenueChoice.validateAddressFailed"),
        );
      }
    } finally {
      setIsValidating(false);
    }
  };

  return (
    <div className="px-4 py-6 space-y-6">
      <div>
        <h2 className="text-2xl font-semibold text-gray-900 mb-2">
          {t("web.booking.stepVenueChoice.title")}
        </h2>
        <p className="text-gray-600">
          {t("web.booking.stepVenueChoice.subtitle")}
        </p>
      </div>

      {/* Mode Selection */}
      <div className="grid grid-cols-2 gap-4">
        <motion.button
          whileTap={{ scale: 0.98 }}
          onClick={() => handleModeSelect("salon")}
          disabled={!salonVenueAvailable}
          className={`p-6 rounded-xl border-2 transition-all touch-target ${
            bookingState.mode === "salon"
              ? "border-primary bg-pink-50"
              : !salonVenueAvailable
              ? "border-gray-200 bg-gray-50 opacity-60 cursor-not-allowed"
              : "border-gray-200 bg-white hover:border-gray-300"
          }`}
          aria-label={t("web.booking.stepVenueChoice.bookAtSalonAria")}
        >
          <Building2
            className={`w-8 h-8 mx-auto mb-3 ${
              bookingState.mode === "salon" ? "text-primary" : "text-gray-400"
            }`}
          />
          <h3 className="font-semibold text-gray-900 mb-1">{t("web.booking.stepVenueChoice.atTheSalon")}</h3>
          <p className="text-sm text-gray-600">
            {!salonVenueAvailable
              ? cartBlocksSalon
                ? t("web.booking.stepVenueChoice.serviceNotAtSalon")
                : t("web.booking.stepVenueChoice.salonNotAvailable")
              : t("web.booking.stepVenueChoice.atTheSalonHint")}
          </p>
        </motion.button>

        <motion.button
          whileTap={{ scale: 0.98 }}
          onClick={() => handleModeSelect("mobile")}
          disabled={!houseVenueAvailable || isLoadingProviderInfo}
          className={`p-6 rounded-xl border-2 transition-all touch-target ${
            bookingState.mode === "mobile"
              ? "border-primary bg-pink-50"
              : !houseVenueAvailable
              ? "border-gray-200 bg-gray-50 opacity-60 cursor-not-allowed"
              : "border-gray-200 bg-white hover:border-gray-300"
          }`}
          aria-label={t("web.booking.stepVenueChoice.bookAtHomeAria")}
        >
          <Home
            className={`w-8 h-8 mx-auto mb-3 ${
              bookingState.mode === "mobile" ? "text-primary" : !houseVenueAvailable ? "text-gray-300" : "text-gray-400"
            }`}
          />
          <h3 className="font-semibold text-gray-900 mb-1">{t("web.booking.stepVenueChoice.atMyHomeOffice")}</h3>
          <p className="text-sm text-gray-600">
            {!houseVenueAvailable
              ? t("web.booking.stepVenueChoice.mobileNotAvailable")
              : isLoadingProviderInfo
              ? t("web.booking.stepVenueChoice.checkingAvailability")
              : t("web.booking.stepVenueChoice.wellComeToYou")}
          </p>
        </motion.button>
      </div>

      {/* Location Selection for Salon */}
      {bookingState.mode === "salon" && (
        <motion.div
          initial={{ opacity: 0, height: 0 }}
          animate={{ opacity: 1, height: "auto" }}
          className="space-y-4"
        >
          {isLoadingLocations ? (
            <div className="flex items-center justify-center py-8">
              <div className="text-gray-500">{t("web.booking.stepVenueChoice.loadingLocations")}</div>
            </div>
          ) : providerLocations.length > 1 ? (
            <div>
              <Label className="text-sm font-medium text-gray-700 mb-3 block">
                {t("web.booking.stepVenueChoice.selectLocation")}
              </Label>
              <div className="space-y-2">
                {providerLocations.map((location) => (
                  <motion.button
                    key={location.id}
                    whileTap={{ scale: 0.98 }}
                    onClick={() => updateBookingState({ selectedLocationId: location.id })}
                    className={`w-full p-4 text-start border-2 rounded-lg transition-all touch-target ${
                      bookingState.selectedLocationId === location.id
                        ? "border-primary bg-pink-50"
                        : "border-gray-200 bg-white hover:border-gray-300"
                    }`}
                  >
                    <div className="flex items-start gap-3">
                      <MapPin className="w-5 h-5 text-primary flex-shrink-0 mt-0.5" />
                      <div className="flex-1">
                        <div className="flex items-center gap-2 mb-1">
                          <p className="font-medium text-gray-900">{location.name}</p>
                          {location.is_primary && (
                            <span className="text-xs bg-primary text-white px-2 py-0.5 rounded">
                              {t("web.booking.stepVenueChoice.primary")}
                            </span>
                          )}
                        </div>
                        <p className="text-sm text-gray-600">
                          {formatPublicLocationSubtitle(location)}
                        </p>
                      </div>
                      {bookingState.selectedLocationId === location.id && (
                        <Check className="w-5 h-5 text-primary flex-shrink-0" />
                      )}
                    </div>
                  </motion.button>
                ))}
              </div>
            </div>
          ) : providerLocations.length === 1 ? (
            <div className="p-4 bg-gray-50 rounded-lg">
              <div className="flex items-start gap-3">
                <MapPin className="w-5 h-5 text-gray-400 flex-shrink-0 mt-0.5" />
                <div>
                  <p className="font-medium text-gray-900">{providerLocations[0].name}</p>
                  <p className="text-sm text-gray-600">
                    {formatPublicLocationSubtitle(providerLocations[0])}
                  </p>
                </div>
              </div>
            </div>
          ) : null}
        </motion.div>
      )}

      {/* Address Selection for Mobile */}
      {bookingState.mode === "mobile" && (
        <motion.div
          initial={{ opacity: 0, height: 0 }}
          animate={{ opacity: 1, height: "auto" }}
          className="space-y-4"
        >
          {zoneError && (
            <div className="p-4 bg-amber-50 border border-amber-200 rounded-lg flex items-start gap-3">
              <AlertCircle className="w-5 h-5 text-amber-600 flex-shrink-0 mt-0.5" />
              <div className="flex-1">
                <p className="text-sm font-medium text-amber-900">{zoneError}</p>
                {serviceZones.length > 0 && (
                  <p className="text-xs text-amber-700 mt-1">
                    {t("web.booking.stepVenueChoice.providerServices", {
                      zones: serviceZones.map(z => z.name).join(", "),
                    })}
                  </p>
                )}
                {salonVenueAvailable ? (
                  <Button
                    variant="outline"
                    size="sm"
                    className="mt-2"
                    onClick={() => handleModeSelect("salon")}
                  >
                    {t("web.booking.stepVenueChoice.bookAtSalonInstead")}
                  </Button>
                ) : null}
              </div>
            </div>
          )}

          {user && isLoadingSavedAddresses && (
            <div className="flex items-center gap-2 py-3 text-sm text-gray-600">
              <Loader2 className="w-4 h-4 animate-spin text-primary flex-shrink-0" aria-hidden />
              <span>{t("web.booking.stepVenueChoice.loadingSavedAddresses")}</span>
            </div>
          )}

          {user && savedAddressesError && !isLoadingSavedAddresses && (
            <div className="p-4 bg-red-50 border border-red-200 rounded-lg flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <p className="text-sm text-red-900">{savedAddressesError}</p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="touch-target shrink-0"
                onClick={() => void loadAddresses()}
              >
                {t("web.booking.stepVenueChoice.tryAgain")}
              </Button>
            </div>
          )}

          {!showAddressInput && savedAddresses.length > 0 && (
            <div>
              <Label className="text-sm font-medium text-gray-700 mb-3 block">
                {t("web.booking.stepVenueChoice.selectSavedAddress")}
              </Label>
              <div className="space-y-2">
                {savedAddresses.map((address) => {
                  const addressString = (address as { fullAddress?: string }).fullAddress || 
                    `${address.address_line1}${address.address_line2 ? `, ${address.address_line2}` : ""}, ${address.city}, ${address.country}`;
                  
                  return (
                    <button
                      key={address.id}
                      onClick={() => handleAddressSelect(address)}
                      disabled={isValidating}
                      className="w-full p-4 text-start border-2 border-gray-200 rounded-lg hover:border-primary hover:bg-pink-50 transition-all touch-target disabled:opacity-50"
                    >
                      <div className="flex items-start gap-3">
                        {getAddressIcon(address.label || "Home")}
                        <div className="flex-1">
                          <div className="flex items-center gap-2 mb-1">
                            <p className="font-medium text-gray-900">
                              {formatAddressLabel(address.label)}
                            </p>
                            {address.is_default && (
                              <Star className="w-4 h-4 text-primary fill-primary" />
                            )}
                          </div>
                          <p className="text-sm text-gray-600">
                            {addressString}
                          </p>
                        </div>
                        {bookingState.address?.id === address.id && (
                          <Check className="w-5 h-5 text-primary flex-shrink-0" />
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {!showAddressInput && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <Button
                variant="outline"
                onClick={() => setShowAddressInput(true)}
                className="w-full touch-target"
                disabled={isGettingCurrentLocation || isValidating}
              >
                {savedAddresses.length > 0
                  ? t("web.booking.stepVenueChoice.enterNewAddress")
                  : t("web.booking.stepVenueChoice.enterAddress")}
              </Button>
              <Button
                variant="outline"
                onClick={() => void handleUseCurrentLocation()}
                className="w-full touch-target"
                disabled={isGettingCurrentLocation || isValidating}
              >
                {isGettingCurrentLocation ? (
                  <span className="inline-flex items-center gap-2">
                    <Loader2 className="w-4 h-4 animate-spin" />
                    {t("web.booking.stepVenueChoice.locating")}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-2">
                    <LocateFixed className="w-4 h-4" />
                    {t("web.booking.stepVenueChoice.useCurrentLocation")}
                  </span>
                )}
              </Button>
            </div>
          )}

          {showAddressInput && (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              className="space-y-3"
            >
              <div>
                <Label htmlFor="address" className="text-sm font-medium text-gray-700">
                  {t("web.booking.stepVenueChoice.enterYourAddress")}
                </Label>
                <p className="text-xs text-gray-500 mb-2">
                  {t("web.booking.stepVenueChoice.addressHint")}
                </p>
                <AddressAutocomplete
                  value={addressInput}
                  onChange={(address) => {
                    if (address) {
                      handleAddressInput(address);
                    }
                  }}
                  onInputChange={(value) => setAddressInput(value)}
                  placeholder={t("web.booking.stepVenueChoice.addressPlaceholder")}
                  required
                  disabled={isValidating}
                />
              </div>
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  onClick={() => {
                    setShowAddressInput(false);
                    setAddressInput("");
                  }}
                  className="flex-1 touch-target"
                  disabled={isValidating}
                >
                  {t("web.booking.stepVenueChoice.cancel")}
                </Button>
                <Button
                  variant="outline"
                  onClick={() => void handleUseCurrentLocation()}
                  className="flex-1 touch-target"
                  disabled={isValidating || isGettingCurrentLocation}
                >
                  {isGettingCurrentLocation ? (
                    <span className="inline-flex items-center gap-2">
                      <Loader2 className="w-4 h-4 animate-spin" />
                      {t("web.booking.stepVenueChoice.locating")}
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-2">
                      <LocateFixed className="w-4 h-4" />
                      {t("web.booking.stepVenueChoice.useCurrentLocation")}
                    </span>
                  )}
                </Button>
              </div>
            </motion.div>
          )}

          {bookingState.address && (
            <div className="space-y-4">
              <div className="p-4 bg-green-50 border border-green-200 rounded-lg">
                <div className="flex items-start gap-3">
                  <Check className="w-5 h-5 text-green-600 flex-shrink-0 mt-0.5" />
                  <div className="flex-1">
                    <p className="text-sm font-medium text-green-900">{t("web.booking.stepVenueChoice.addressConfirmed")}</p>
                    <p className="text-sm text-green-700 mt-1">
                      {bookingState.address.fullAddress}
                    </p>
                    {bookingState.address.travelFee !== undefined && (
                      <div className="mt-2 space-y-1">
                        <p className="text-sm font-medium text-green-900">
                          {t("web.booking.stepVenueChoice.travelFeeLabel", {
                            amount: bookingState.address.travelFee.toFixed(2),
                            currency: bookingState.selectedServices[0]?.currency || tenantCurrency,
                          })}
                        </p>
                        {bookingState.address.distanceKm && (
                          <p className="text-xs text-green-700">
                            {t("web.booking.stepVenueChoice.distanceKm", {
                              km: bookingState.address.distanceKm.toFixed(1),
                            })}
                            {bookingState.address.travelTimeMinutes &&
                              t("web.booking.stepVenueChoice.estTravelTime", {
                                minutes: bookingState.address.travelTimeMinutes,
                              })}
                          </p>
                        )}
                        {bookingState.address.breakdown && bookingState.address.breakdown.length > 0 && (
                          <div className="text-xs text-green-700 mt-1 pt-1 border-t border-green-200">
                            {bookingState.address.breakdown.map((item, idx) => (
                              <div key={idx} className="flex justify-between">
                                <span>{item.label}:</span>
                                <span>{item.amount.toFixed(2)} {bookingState.selectedServices[0]?.currency || tenantCurrency}</span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* House Call Specific Details */}
              <div className="p-4 bg-blue-50 border border-blue-200 rounded-lg space-y-3">
                <p className="text-sm font-medium text-blue-900">{t("web.booking.stepVenueChoice.additionalLocationDetails")}</p>
                <p className="text-xs text-blue-700">
                  {t("web.booking.stepVenueChoice.additionalLocationHint")}
                </p>
                
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div>
                    <Label htmlFor="apartmentUnit" className="text-xs text-blue-800">
                      {t("web.booking.stepVenueChoice.apartmentUnit")}
                    </Label>
                    <Input
                      id="apartmentUnit"
                      value={bookingState.address.apartmentUnit || ""}
                      onChange={(e) => {
                        updateBookingState({
                          address: {
                            ...bookingState.address!,
                            apartmentUnit: e.target.value,
                          },
                        });
                      }}
                      placeholder={t("web.booking.stepVenueChoice.apartmentPlaceholder")}
                      className="mt-1 text-sm"
                    />
                  </div>

                  <div>
                    <Label htmlFor="buildingName" className="text-xs text-blue-800">
                      {t("web.booking.stepVenueChoice.buildingName")}
                    </Label>
                    <Input
                      id="buildingName"
                      value={bookingState.address.buildingName || ""}
                      onChange={(e) => {
                        updateBookingState({
                          address: {
                            ...bookingState.address!,
                            buildingName: e.target.value,
                          },
                        });
                      }}
                      placeholder={t("web.booking.stepVenueChoice.buildingPlaceholder")}
                      className="mt-1 text-sm"
                    />
                  </div>

                  <div>
                    <Label htmlFor="floorNumber" className="text-xs text-blue-800">
                      {t("web.booking.stepVenueChoice.floorNumber")}
                    </Label>
                    <Input
                      id="floorNumber"
                      value={bookingState.address.floorNumber || ""}
                      onChange={(e) => {
                        updateBookingState({
                          address: {
                            ...bookingState.address!,
                            floorNumber: e.target.value,
                          },
                        });
                      }}
                      placeholder={t("web.booking.stepVenueChoice.floorPlaceholder")}
                      className="mt-1 text-sm"
                    />
                  </div>

                  <div>
                    <Label htmlFor="parkingInstructions" className="text-xs text-blue-800">
                      {t("web.booking.stepVenueChoice.parkingInstructions")}
                    </Label>
                    <Input
                      id="parkingInstructions"
                      value={bookingState.address.parkingInstructions || ""}
                      onChange={(e) => {
                        updateBookingState({
                          address: {
                            ...bookingState.address!,
                            parkingInstructions: e.target.value,
                          },
                        });
                      }}
                      placeholder={t("web.booking.stepVenueChoice.parkingPlaceholder")}
                      className="mt-1 text-sm"
                    />
                  </div>
                </div>

                <div>
                  <Label htmlFor="accessCodes" className="text-xs text-blue-800 mb-2 block">
                    {t("web.booking.stepVenueChoice.accessCodes")}
                  </Label>
                  <div className="grid grid-cols-3 gap-2">
                    <div>
                      <Input
                        id="gateCode"
                        value={bookingState.address.accessCodes?.gate || ""}
                        onChange={(e) => {
                          updateBookingState({
                            address: {
                              ...bookingState.address!,
                              accessCodes: {
                                ...bookingState.address!.accessCodes,
                                gate: e.target.value,
                              },
                            },
                          });
                        }}
                        placeholder={t("web.booking.stepVenueChoice.gateCodePlaceholder")}
                        className="text-sm"
                      />
                      <Label htmlFor="gateCode" className="text-xs text-blue-600 mt-0.5 block">{t("web.booking.stepVenueChoice.gate")}</Label>
                    </div>
                    <div>
                      <Input
                        id="buzzerCode"
                        value={bookingState.address.accessCodes?.buzzer || ""}
                        onChange={(e) => {
                          updateBookingState({
                            address: {
                              ...bookingState.address!,
                              accessCodes: {
                                ...bookingState.address!.accessCodes,
                                buzzer: e.target.value,
                              },
                            },
                          });
                        }}
                        placeholder={t("web.booking.stepVenueChoice.buzzerCodePlaceholder")}
                        className="text-sm"
                      />
                      <Label htmlFor="buzzerCode" className="text-xs text-blue-600 mt-0.5 block">{t("web.booking.stepVenueChoice.buzzer")}</Label>
                    </div>
                    <div>
                      <Input
                        id="doorCode"
                        value={bookingState.address.accessCodes?.door || ""}
                        onChange={(e) => {
                          updateBookingState({
                            address: {
                              ...bookingState.address!,
                              accessCodes: {
                                ...bookingState.address!.accessCodes,
                                door: e.target.value,
                              },
                            },
                          });
                        }}
                        placeholder={t("web.booking.stepVenueChoice.doorCodePlaceholder")}
                        className="text-sm"
                      />
                      <Label htmlFor="doorCode" className="text-xs text-blue-600 mt-0.5 block">{t("web.booking.stepVenueChoice.door")}</Label>
                    </div>
                  </div>
                </div>

                <div>
                  <Label htmlFor="locationLandmarks" className="text-xs text-blue-800">
                    {t("web.booking.stepVenueChoice.landmarks")}
                  </Label>
                  <Input
                    id="locationLandmarks"
                    value={bookingState.address.locationLandmarks || ""}
                    onChange={(e) => {
                      updateBookingState({
                        address: {
                          ...bookingState.address!,
                          locationLandmarks: e.target.value,
                        },
                      });
                    }}
                    placeholder={t("web.booking.stepVenueChoice.landmarksPlaceholder")}
                    className="mt-1 text-sm"
                  />
                </div>
              </div>
            </div>
          )}

          {/* Save Address Dialog */}
          <Dialog open={showSaveAddressDialog} onOpenChange={setShowSaveAddressDialog}>
            <DialogContent className="sm:max-w-md">
              <DialogHeader>
                <DialogTitle>{t("web.booking.stepVenueChoice.saveThisAddress")}</DialogTitle>
                <DialogDescription>
                  {t("web.booking.stepVenueChoice.saveAddressDescription")}
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-4 py-4">
                <div>
                  <Label htmlFor="address-label" className="text-sm font-medium text-gray-700 mb-2 block">
                    {t("web.booking.stepVenueChoice.labelExample")}
                  </Label>
                  <Select value={saveAddressLabel} onValueChange={setSaveAddressLabel}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="Home">{t("web.booking.stepVenueChoice.labelHome")}</SelectItem>
                      <SelectItem value="Work">{t("web.booking.stepVenueChoice.labelWork")}</SelectItem>
                      <SelectItem value="Office">{t("web.booking.stepVenueChoice.labelOffice")}</SelectItem>
                      <SelectItem value="Other">{t("web.booking.stepVenueChoice.labelOther")}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                {saveAddressLabel === "Other" && (
                  <div>
                    <Label htmlFor="custom-label" className="text-sm font-medium text-gray-700 mb-2 block">
                      {t("web.booking.stepVenueChoice.customLabel")}
                    </Label>
                    <Input
                      id="custom-label"
                      value={customLabel}
                      onChange={(e) => setCustomLabel(e.target.value)}
                      placeholder={t("web.booking.stepVenueChoice.customLabelPlaceholder")}
                    />
                  </div>
                )}
                <div className="p-3 bg-gray-50 rounded-lg">
                  <p className="text-sm text-gray-600">
                    {addressToSave?.fullAddress}
                  </p>
                </div>
              </div>
              <div className="flex gap-2 justify-end">
                <Button
                  variant="outline"
                  onClick={() => {
                    setShowSaveAddressDialog(false);
                    setAddressToSave(null);
                    setSaveAddressLabel("Home");
                    setCustomLabel("");
                  }}
                >
                  {t("web.booking.stepVenueChoice.skip")}
                </Button>
                <Button
                  onClick={handleSaveAddress}
                  className="bg-primary hover:bg-primary-hover text-white"
                >
                  {t("web.booking.stepVenueChoice.saveAddress")}
                </Button>
              </div>
            </DialogContent>
          </Dialog>
        </motion.div>
      )}
    </div>
  );
}
