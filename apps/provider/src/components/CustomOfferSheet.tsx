/**
 * Bottom sheet to create and send a custom offer to a customer.
 * Aligned with API: service_name, service_category_id, location_type (at_salon/at_home),
 * address for at_home, description, price, duration, expiration, location_id, staff_id, preferred_start_at.
 */
import { useState, useCallback, useEffect, useId, useMemo, useRef } from "react";
import { View, Text, TextInput, TouchableOpacity, ScrollView, ActivityIndicator } from "react-native";
import { alertAfterSheetsHidden } from "@/lib/after-modal-settled";
import * as Haptics from "expo-haptics";
import { BottomSheet } from "@/components/ui/BottomSheet";
import { ActionButton } from "@/components/ui/ActionButton";
import { BookingDateStrip, BookingTimeSlotGrid } from "@/components/bookings/BookingDateTimePicker";
import { useResponsive } from "@/hooks/useResponsive";
import { useApi } from "@/hooks/useApi";
import { useBookingAvailableSlots } from "@/hooks/useBookingAvailableSlots";
import { api } from "@/lib/api-client";
import { appendUploadFile } from "@/lib/form-data-file";
import { twStyle } from "@/lib/twStyle";
import { getCachedConfigBundle, getTenantDefaultCurrency } from "@/lib/config-bundle";
import { AddressAutocomplete, type ParsedAddress } from "@/components/ui/AddressAutocomplete";
import { countryFilterIso2FromStorage } from "@beautonomi/utils";
import { buildZonedIsoForWallClock } from "@/lib/tz";
import { useProvider } from "@/providers/ProviderContext";
import { useTranslation } from "@beautonomi/i18n";
import * as ImagePicker from "expo-image-picker";
import { launchImageLibraryWithPermission, PERMISSION_COPY } from "@/lib/native-permissions";

export interface CustomOfferSheetProps {
  visible: boolean;
  onClose: () => void;
  customerId: string;
  customerName?: string | null;
  conversationId?: string | null;
  onSuccess?: () => void;
  initialServiceName?: string;
  initialPrice?: string;
  initialDuration?: string;
}

const LOCATION_OPTIONS: { value: "at_salon" | "at_home"; label: string }[] = [
  { value: "at_salon", label: "At salon" },
  { value: "at_home", label: "At home" },
];

interface GlobalCategory {
  id: string;
  name: string;
  slug?: string;
}

const EMPTY_GLOBAL_CATEGORIES: GlobalCategory[] = [];

/** Matches API + web provider modal minimum. */
const MIN_DESC = 5;

function dateKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function timeKey(date: Date): string {
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}


export function CustomOfferSheet({
  visible,
  onClose,
  customerId,
  customerName,
  conversationId,
  onSuccess,
  initialServiceName,
  initialPrice,
  initialDuration,
}: CustomOfferSheetProps) {
  const { t } = useTranslation();
  const overlayId = `custom-offer-sheet:${useId()}`;
  const co = useCallback(
    (key: string, opts?: Record<string, unknown>) =>
      t(`provider.mobile.screens.customOfferSheet.${key}`, opts) as string,
    [t],
  );
  const { isTablet } = useResponsive();
  const { provider } = useProvider();
  const providerTz = provider?.timezone ?? null;
  const { data: categoriesData } = useApi<{ global_categories?: GlobalCategory[] }>(
    "/api/provider/categories?for_offers=1",
    { enabled: visible },
  );
  const globalCategories = categoriesData?.global_categories ?? EMPTY_GLOBAL_CATEGORIES;
  const [categoryQuery, setCategoryQuery] = useState("");
  const filteredGlobalCategories = useMemo(() => {
    const q = categoryQuery.trim().toLowerCase();
    if (!q) return globalCategories;
    return globalCategories.filter((c) => (c.name ?? "").toLowerCase().includes(q));
  }, [globalCategories, categoryQuery]);
  const { data: locationsData } = useApi<{ id: string; name: string }[]>("/api/provider/locations", { enabled: visible });
  const locations = useMemo(() => locationsData ?? [], [locationsData]);

  const [serviceName, setServiceName] = useState("");
  const [serviceCategoryId, setServiceCategoryId] = useState<string | null>(null);
  const [description, setDescription] = useState("");
  const [price, setPrice] = useState("");
  const [duration, setDuration] = useState("60");
  const [expirationDays, setExpirationDays] = useState("7");
  const [notes, setNotes] = useState("");
  const [imageUrls, setImageUrls] = useState<string[]>([]);
  const [uploadingImages, setUploadingImages] = useState(false);
  const [locationType, setLocationType] = useState<"at_salon" | "at_home">("at_salon");
  const [locationId, setLocationId] = useState<string | null>(null);
  const teamUrl = useMemo(() => {
    if (locationType === "at_home" || !locationId) return "/api/provider/team";
    return `/api/provider/team?location_id=${encodeURIComponent(locationId)}`;
  }, [locationId, locationType]);
  const {
    data: teamData,
    loading: teamListLoading,
    error: teamError,
    refresh: refreshTeamList,
  } = useApi<{ id: string; name: string }[]>(teamUrl, { enabled: visible });
  const staffRosterUnresolved =
    (teamListLoading && !teamData) || (!!teamError && !teamData);
  const staffList = Array.isArray(teamData) ? teamData : [];
  const [staffId, setStaffId] = useState<string | null>(null);
  const [scheduledAt, setScheduledAt] = useState<Date>(() => {
    const d = new Date();
    d.setMinutes(0, 0, 0);
    d.setHours(d.getHours() + 1);
    return d;
  });
  const [addressSearchValue, setAddressSearchValue] = useState("");
  const [addressLine1, setAddressLine1] = useState("");
  const [addressLine2, setAddressLine2] = useState("");
  const [addressCity, setAddressCity] = useState("");
  const [addressState, setAddressState] = useState("");
  const [addressPostalCode, setAddressPostalCode] = useState("");
  const [addressCountry, setAddressCountry] = useState("");
  const [addressLatitude, setAddressLatitude] = useState<number | null>(null);
  const [addressLongitude, setAddressLongitude] = useState<number | null>(null);
  const [travelFee, setTravelFee] = useState("");
  const travelFeeUserLockedRef = useRef(false);
  const [travelFeePreviewLoading, setTravelFeePreviewLoading] = useState(false);
  const [travelPreviewMinutes, setTravelPreviewMinutes] = useState<number | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!visible || locationType !== "at_salon" || locationId || locations.length === 0) return;
    setLocationId(locations[0]!.id);
  }, [visible, locationType, locationId, locations]);

  useEffect(() => {
    if (!visible) return;
    if (initialServiceName?.trim()) setServiceName(initialServiceName.trim());
    if (initialPrice?.trim()) setPrice(initialPrice.trim());
    if (initialDuration?.trim()) setDuration(initialDuration.trim());
  }, [visible, initialServiceName, initialPrice, initialDuration]);
  const tenantCurrency = getTenantDefaultCurrency();
  const selectedDateKey = dateKey(scheduledAt);
  const selectedTimeKey = timeKey(scheduledAt);
  const atHomeTravelBufferMinutes = useMemo(() => {
    if (locationType !== "at_home") return 0;
    if (travelPreviewMinutes != null && Number.isFinite(travelPreviewMinutes) && travelPreviewMinutes > 0) {
      return Math.ceil(travelPreviewMinutes);
    }
    return 30;
  }, [locationType, travelPreviewMinutes]);

  const slotQuery = useMemo(() => {
    if (!visible || !selectedDateKey) return null;
    const durationNum = Number(duration);
    if (!Number.isFinite(durationNum) || durationNum < 15) return null;
    return {
      date: selectedDateKey,
      duration_minutes: durationNum,
      staff_ids: staffId || undefined,
      location_id: locationType === "at_salon" && locationId ? locationId : undefined,
      mode: locationType === "at_home" ? "mobile" : "salon",
      travel_buffer: locationType === "at_home" ? atHomeTravelBufferMinutes : 0,
    };
  }, [visible, duration, selectedDateKey, staffId, locationId, locationType, atHomeTravelBufferMinutes]);

  const { rows: slotRows, loading: slotsLoading, providerTimezone: slotsProviderTimezone } =
    useBookingAvailableSlots(slotQuery, { enabled: !!slotQuery });

  const slotsData = useMemo(
    () =>
      slotRows.length > 0
        ? { slot_grid: slotRows, provider_timezone: slotsProviderTimezone }
        : null,
    [slotRows, slotsProviderTimezone],
  );

  const resetForm = useCallback(() => {
    setServiceName("");
    setServiceCategoryId(null);
    setDescription("");
    setPrice("");
    setDuration("60");
    setExpirationDays("7");
    setNotes("");
    setLocationType("at_salon");
    setLocationId(null);
    setStaffId(null);
    const d = new Date();
    d.setMinutes(0, 0, 0);
    d.setHours(d.getHours() + 1);
    setScheduledAt(d);
    setAddressSearchValue("");
    setAddressLine1("");
    setAddressLine2("");
    setAddressCity("");
    setAddressState("");
    setAddressPostalCode("");
    setAddressCountry("");
    setAddressLatitude(null);
    setAddressLongitude(null);
    setTravelFee("");
    setTravelPreviewMinutes(null);
    travelFeeUserLockedRef.current = false;
    setCategoryQuery("");
    setImageUrls([]);
    setUploadingImages(false);
  }, []);

  const pickInspirationPhotos = useCallback(async () => {
    if (imageUrls.length >= 6) return;
    const result = await launchImageLibraryWithPermission(
      {
        mediaTypes: ImagePicker.MediaTypeOptions.Images,
        allowsMultipleSelection: true,
        selectionLimit: Math.max(1, 6 - imageUrls.length),
        quality: 0.85,
      },
      PERMISSION_COPY.photosAttach,
    );
    if (!result || result.canceled || !result.assets?.length) return;
    setUploadingImages(true);
    try {
      const formData = new FormData();
      for (const asset of result.assets) {
        await appendUploadFile(formData, "files", {
          uri: asset.uri,
          name: asset.fileName ?? "photo.jpg",
          type: asset.mimeType ?? "image/jpeg",
        });
      }
      const res = await api.fetch<{ urls?: string[] }>("/api/provider/custom-offers/upload", {
        method: "POST",
        body: formData,
      });
      if (res.error) {
        alertAfterSheetsHidden(co("errorTitle"), res.error.message ?? co("sendFailed"));
        return;
      }
      const urls = res.data?.urls ?? [];
      if (urls.length) setImageUrls((prev) => [...prev, ...urls].slice(0, 6));
    } finally {
      setUploadingImages(false);
    }
  }, [co, imageUrls.length]);

  const handleClose = useCallback(() => {
    resetForm();
    onClose();
  }, [onClose, resetForm]);

  // Reset form every time the sheet is opened so the modal is fresh
  useEffect(() => {
    if (visible) {
      resetForm();
    }
  }, [visible, resetForm]);

  useEffect(() => {
    const available = slotRows.filter((slot) => slot.available !== false).map((slot) => slot.time.slice(0, 5));
    if (available.length === 0 || available.includes(selectedTimeKey)) return;
    const iso = buildZonedIsoForWallClock(selectedDateKey, available[0], slotsData?.provider_timezone ?? providerTz);
    const next = new Date(iso);
    if (Number.isFinite(next.getTime())) setScheduledAt(next);
  }, [providerTz, selectedDateKey, selectedTimeKey, slotRows, slotsData?.provider_timezone]);

  useEffect(() => {
    travelFeeUserLockedRef.current = false;
  }, [addressLatitude, addressLongitude]);

  useEffect(() => {
    if (!visible || locationType !== "at_home") {
      setTravelPreviewMinutes(null);
      return;
    }
    const pid = provider?.id;
    if (!pid) return;
    if (!addressLine1.trim() || !addressCity.trim()) return;

    let cancelled = false;
    const timer = setTimeout(() => {
      void (async () => {
        setTravelFeePreviewLoading(true);
        try {
          const country =
            addressCountry.trim() ||
            getCachedConfigBundle()?.meta?.tenant_region?.name?.trim() ||
            "South Africa";
          const addressString = [addressLine1, addressLine2, addressCity, addressPostalCode, country]
            .filter(Boolean)
            .join(", ");
          const body: Record<string, unknown> = {
            address: addressString,
            provider_id: pid,
          };
          if (addressLatitude != null && addressLongitude != null) {
            body.latitude = addressLatitude;
            body.longitude = addressLongitude;
          }
          const res = await api.post<{
            valid?: boolean;
            travelFee?: number;
            travelTimeMinutes?: number;
          }>("/api/location/validate", body);
          if (cancelled) return;
          if (res.error) {
            setTravelPreviewMinutes(null);
            return;
          }
          const d = res.data;
          if (d?.valid === true) {
            const fee = Math.max(0, Number(d.travelFee ?? 0));
            setTravelPreviewMinutes(
              typeof d.travelTimeMinutes === "number" && Number.isFinite(d.travelTimeMinutes)
                ? d.travelTimeMinutes
                : null,
            );
            if (!travelFeeUserLockedRef.current) {
              setTravelFee(fee === 0 ? "" : fee.toFixed(2));
            }
          } else {
            setTravelPreviewMinutes(null);
            if (!travelFeeUserLockedRef.current) setTravelFee("");
          }
        } catch {
          if (!cancelled) setTravelPreviewMinutes(null);
        } finally {
          if (!cancelled) setTravelFeePreviewLoading(false);
        }
      })();
    }, 600);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    visible,
    locationType,
    provider?.id,
    addressLine1,
    addressLine2,
    addressCity,
    addressPostalCode,
    addressCountry,
    addressLatitude,
    addressLongitude,
  ]);

  const validationHint = useMemo(() => {
    const d = description.trim();
    if (d.length < MIN_DESC) {
      return d.length === 0
        ? co("descCharsNeeded", { count: MIN_DESC })
        : co("descCharsNeeded", { count: MIN_DESC - d.length });
    }
    if (d.length > 4000) return co("descTooLong");
    if (price.trim() === "" || Number.isNaN(Number(price)) || Number(price) < 0) {
      return co("invalidPrice");
    }
    if (duration.trim() === "") return co("enterDuration");
    const dm = Number(duration);
    if (!Number.isFinite(dm) || dm < 15 || dm > 480) {
      return co("invalidDuration");
    }
    if (expirationDays.trim() === "") return co("enterExpiration");
    const ex = Number(expirationDays);
    if (!Number.isFinite(ex) || ex < 1) return co("invalidExpiration");
    if (locationType === "at_home" && !addressLine1.trim()) {
      return co("houseCallNeedsAddress");
    }
    if (locationType === "at_salon" && !locationId) {
      return co("salonNeedsLocation");
    }
    return null;
  }, [co, description, price, duration, expirationDays, locationType, addressLine1, locationId]);

  const isValid = validationHint === null;

  const handleSubmit = async () => {
    if (!isValid || !customerId) return;
    setSubmitting(true);
    try {
      const expDate = new Date();
      expDate.setDate(expDate.getDate() + Number(expirationDays));
      const payload: Record<string, unknown> = {
        customer_id: customerId,
        description: description.trim(),
        price: Number(price),
        currency: tenantCurrency,
        duration_minutes: Number(duration),
        expiration_at: expDate.toISOString(),
        notes: notes.trim() || null,
        location_type: locationType,
      };
      if (conversationId) payload.conversation_id = conversationId;
      if (serviceName.trim()) payload.service_name = serviceName.trim();
      if (serviceCategoryId) payload.service_category_id = serviceCategoryId;
      if (locationType === "at_salon" && locationId) payload.location_id = locationId;
      if (staffId) payload.staff_id = staffId;
      if (imageUrls.length > 0) payload.image_urls = imageUrls;
      payload.preferred_start_at = buildZonedIsoForWallClock(
        selectedDateKey,
        selectedTimeKey,
        slotsData?.provider_timezone ?? providerTz,
      );
      if (locationType === "at_home") {
        if (addressLine1.trim()) payload.address_line1 = addressLine1.trim();
        if (addressLine2.trim()) payload.address_line2 = addressLine2.trim();
        if (addressCity.trim()) payload.address_city = addressCity.trim();
        if (addressState.trim()) payload.address_state = addressState.trim();
        if (addressPostalCode.trim()) payload.address_postal_code = addressPostalCode.trim();
        if (addressCountry.trim()) payload.address_country = addressCountry.trim();
        if (addressLatitude != null) payload.address_latitude = addressLatitude;
        if (addressLongitude != null) payload.address_longitude = addressLongitude;
        const fee = Number(travelFee);
        if (!Number.isNaN(fee) && fee >= 0) payload.travel_fee = fee;
      }
      const res = await api.post("/api/provider/custom-offers/create", payload);
      if ((res as { error?: { message?: string; code?: string } }).error) {
        const err = (res as { error: { message?: string; code?: string } }).error;
        const msg = err.message ?? co("sendFailed");
        const title = err.code === "CUSTOM_OFFERS_DISABLED" ? co("unavailableTitle") : co("errorTitle");
        const body =
          err.code === "CUSTOM_OFFERS_DISABLED"
            ? co("disabledBody", { message: msg })
            : msg;
        alertAfterSheetsHidden(title, body);
        return;
      }
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      onSuccess?.();
      resetForm();
      onClose();
    } catch (e: any) {
      alertAfterSheetsHidden(co("errorTitle"), e?.message ?? co("sendFailed"));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <BottomSheet
      key={visible ? "open" : "closed"}
      visible={visible}
      onClose={handleClose}
      coordinatorId={overlayId}
      title={co("title")}
      subtitle={customerName ? co("subtitleToName", { name: customerName }) : co("subtitleToCustomer")}
      snapHeight={isTablet ? "full" : "auto"}
      showHandle={true}
    >
      <View style={isTablet ? { maxWidth: 480, alignSelf: "center", width: "100%" } : undefined}>
        <Text style={twStyle("mb-1 text-sm font-medium text-gray-700")}>
          {co("serviceNameOptional")}
        </Text>
        <TextInput
          style={twStyle("mb-3 rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-base text-gray-900")}
          value={serviceName}
          onChangeText={setServiceName}
          placeholder={co("serviceNamePlaceholder")}
          placeholderTextColor="#9ca3af"
        />

        {globalCategories.length > 0 && (
          <View style={twStyle("mb-3")}>
            <Text style={twStyle("mb-2 text-sm font-medium text-gray-700")}>{co("categoryOptional")}</Text>
            {globalCategories.length > 12 ? (
              <TextInput
                style={twStyle("mb-2 rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 text-sm text-gray-900")}
                value={categoryQuery}
                onChangeText={setCategoryQuery}
                placeholder={co("searchCategories")}
                placeholderTextColor="#9ca3af"
              />
            ) : null}
            <ScrollView horizontal showsHorizontalScrollIndicator={false}>
              <View style={twStyle("flex-row")}>
                <TouchableOpacity
                  onPress={() => setServiceCategoryId(null)}
                  style={[twStyle(`rounded-full border px-3 py-2 ${serviceCategoryId == null ? "border-primary bg-primary/10" : "border-gray-200 bg-white"}`), { marginEnd: 8 }]}
                >
                  <Text style={twStyle(`text-xs font-semibold ${serviceCategoryId == null ? "text-primary" : "text-gray-600"}`)}>{co("anyCategory")}</Text>
                </TouchableOpacity>
                {filteredGlobalCategories.map((cat) => {
                  const active = serviceCategoryId === cat.id;
                  return (
                    <TouchableOpacity
                      key={cat.id}
                      onPress={() => setServiceCategoryId(active ? null : cat.id)}
                      style={[twStyle(`rounded-full border px-3 py-2 ${active ? "border-primary bg-primary/10" : "border-gray-200 bg-white"}`), { marginEnd: 8 }]}
                    >
                      <Text style={twStyle(`text-xs font-semibold ${active ? "text-primary" : "text-gray-600"}`)}>{cat.name}</Text>
                    </TouchableOpacity>
                  );
                })}
              </View>
            </ScrollView>
          </View>
        )}

        <Text style={twStyle("mb-1 text-sm font-medium text-gray-700")}>
          {co("descriptionLabel")} <Text style={twStyle("text-red-500")}>*</Text>
        </Text>
        <TextInput
          style={twStyle("mb-3 min-h-[100px] rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-base text-gray-900")}
          value={description}
          onChangeText={setDescription}
          placeholder={co("descriptionPlaceholder", { min: MIN_DESC })}
          placeholderTextColor="#9ca3af"
          multiline
          textAlignVertical="top"
        />
        <Text
          style={twStyle(
            `mb-1 text-xs ${
              description.trim().length > 0 && description.trim().length < MIN_DESC
                ? "text-red-600 font-medium"
                : "text-gray-500"
            }`,
          )}
        >
          {co("charCount", { current: description.trim().length, min: MIN_DESC })}
        </Text>

        <Text style={twStyle("mb-1 text-sm font-medium text-gray-700")}>
          {co("priceLabel", { currency: tenantCurrency })} <Text style={twStyle("text-red-500")}>*</Text>
        </Text>
        <TextInput
          style={twStyle("mb-3 rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-base text-gray-900")}
          value={price}
          onChangeText={setPrice}
          keyboardType="decimal-pad"
          placeholder={co("pricePlaceholder")}
          placeholderTextColor="#9ca3af"
        />

        <View style={twStyle("mb-3 flex-row")}>
          <View style={[twStyle("flex-1"), { marginEnd: 12 }]}>
            <Text style={twStyle("mb-1 text-sm font-medium text-gray-700")}>{co("durationLabel")}</Text>
            <TextInput
              style={twStyle("rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-base text-gray-900")}
              value={duration}
              onChangeText={setDuration}
              keyboardType="number-pad"
              placeholder="60"
              placeholderTextColor="#9ca3af"
            />
          </View>
          <View style={twStyle("flex-1")}>
            <Text style={twStyle("mb-1 text-sm font-medium text-gray-700")}>{co("expiresLabel")}</Text>
            <TextInput
              style={twStyle("rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-base text-gray-900")}
              value={expirationDays}
              onChangeText={setExpirationDays}
              keyboardType="number-pad"
              placeholder="7"
              placeholderTextColor="#9ca3af"
            />
          </View>
        </View>

        <Text style={twStyle("mb-2 text-sm font-medium text-gray-700")}>{co("location")}</Text>
        <View style={twStyle("mb-3 flex-row")}>
          {LOCATION_OPTIONS.map((opt, i) => (
            <TouchableOpacity
              key={opt.value}
              onPress={() => {
                setLocationType(opt.value);
                if (opt.value !== "at_home") {
                  setTravelFee("");
                  travelFeeUserLockedRef.current = false;
                  setTravelPreviewMinutes(null);
                }
              }}
              style={[twStyle(`flex-1 items-center rounded-xl border py-2.5 ${
                locationType === opt.value
                  ? "border-primary bg-primary/10"
                  : "border-gray-200 bg-gray-50"
              }`), i < LOCATION_OPTIONS.length - 1 ? { marginEnd: 8 } : undefined]}
            >
              <Text
                style={twStyle(`text-sm font-medium ${
                  locationType === opt.value ? "text-primary" : "text-gray-600"
                }`)}
              >
                {opt.value === "at_salon" ? co("locationAtSalon") : co("locationAtHome")}
              </Text>
            </TouchableOpacity>
          ))}
        </View>

        {locationType === "at_salon" && locations.length === 0 && (
          <View style={twStyle("mb-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2")}>
            <Text style={twStyle("text-sm text-amber-800")}>
              {co("noSalonLocation")}
            </Text>
          </View>
        )}

        {locationType === "at_salon" && locations.length > 0 && (
          <>
            <Text style={twStyle("mb-1 text-sm font-medium text-gray-700")}>{co("venue")}</Text>
            <View style={twStyle("mb-3 flex-row flex-wrap")}>
              {locations.map((loc) => (
                <TouchableOpacity
                  key={loc.id}
                  onPress={() => setLocationId(loc.id)}
                  style={[twStyle(`rounded-xl border px-3 py-2 ${
                    locationId === loc.id ? "border-primary bg-primary/10" : "border-gray-200 bg-gray-50"
                  }`), { marginEnd: 8, marginBottom: 8 }]}
                >
                  <Text style={twStyle(`text-sm ${locationId === loc.id ? "text-primary font-medium" : "text-gray-600"}`)}>
                    {loc.name}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>
          </>
        )}

        {staffRosterUnresolved || staffList.length > 0 ? (
          <>
            <Text style={twStyle("mb-1 text-sm font-medium text-gray-700")}>{co("assignedStaffOptional")}</Text>
            <View style={twStyle("mb-3 flex-row flex-wrap")}>
              {staffRosterUnresolved ? (
                <TouchableOpacity
                  onPress={() => {
                    if (teamError && !teamData) void refreshTeamList();
                  }}
                  style={[twStyle("rounded-xl border border-amber-200 bg-amber-50 px-3 py-2"), { marginEnd: 8, marginBottom: 8 }]}
                >
                  <Text style={twStyle("text-sm text-amber-900")}>
                    {teamError && !teamData ? co("staffRetryInline") : co("loadingTeam")}
                  </Text>
                </TouchableOpacity>
              ) : (
                <>
                  <TouchableOpacity
                    onPress={() => setStaffId(null)}
                    style={[twStyle(`rounded-xl border px-3 py-2 ${
                      staffId === null ? "border-primary bg-primary/10" : "border-gray-200 bg-gray-50"
                    }`), { marginEnd: 8, marginBottom: 8 }]}
                  >
                    <Text style={twStyle(`text-sm ${staffId === null ? "text-primary font-medium" : "text-gray-600"}`)}>
                      {co("noStaffPreference")}
                    </Text>
                  </TouchableOpacity>
                  {staffList.map((s) => (
                    <TouchableOpacity
                      key={s.id}
                      onPress={() => setStaffId(s.id)}
                      style={[twStyle(`rounded-xl border px-3 py-2 ${
                        staffId === s.id ? "border-primary bg-primary/10" : "border-gray-200 bg-gray-50"
                      }`), { marginEnd: 8, marginBottom: 8 }]}
                    >
                      <Text style={twStyle(`text-sm ${staffId === s.id ? "text-primary font-medium" : "text-gray-600"}`)}>
                        {s.name}
                      </Text>
                    </TouchableOpacity>
                  ))}
                </>
              )}
            </View>
          </>
        ) : null}

        <Text style={twStyle("mb-1 text-sm font-semibold text-gray-700")}>{co("appointmentSlot")}</Text>
        <Text style={twStyle("mb-2 text-xs text-gray-500")}>
          {co("slotsHint")}
        </Text>
        {/* Date strip — 14-day window matches the offer flow */}
        <View style={twStyle("mb-3")}>
          <BookingDateStrip
            selectedDate={scheduledAt}
            onSelectDate={(d) => {
              const key = dateKey(d);
              const iso = buildZonedIsoForWallClock(key, selectedTimeKey, slotsData?.provider_timezone ?? providerTz);
              const next = new Date(iso);
              if (Number.isFinite(next.getTime())) setScheduledAt(next);
            }}
            rangeDays={14}
          />
        </View>
        {/* Slot grid — no truncation, period-grouped, consistent with all other booking flows */}
        <View style={twStyle("mb-3")}>
          <BookingTimeSlotGrid
            rows={slotRows}
            selectedTime={selectedTimeKey}
            onSelectTime={(time) => {
              const iso = buildZonedIsoForWallClock(selectedDateKey, time, slotsData?.provider_timezone ?? providerTz);
              const next = new Date(iso);
              if (Number.isFinite(next.getTime())) setScheduledAt(next);
            }}
            loading={slotsLoading}
            providerTimezone={slotsProviderTimezone}
            showNextAvailable
            showLegend
          />
        </View>

        {locationType === "at_home" && (
          <>
            <Text style={twStyle("mb-1 text-sm font-medium text-gray-700")}>{co("addressForHome")}</Text>
            <Text style={twStyle("mb-2 text-xs text-gray-500")}>
              {co("addressHint")}
            </Text>
            <AddressAutocomplete
              label={co("searchAddress")}
              value={addressSearchValue}
              countryCode={countryFilterIso2FromStorage(addressCountry) ?? "ZA"}
              defaultCountryName={
                addressCountry.trim() ||
                getCachedConfigBundle()?.meta?.tenant_region?.name?.trim() ||
                undefined
              }
              placeholder={co("searchAddressPlaceholder")}
              onSelect={(addr: ParsedAddress) => {
                setAddressSearchValue(addr.full_address);
                setAddressLine1(addr.address_line1);
                setAddressCity(addr.city);
                setAddressState(addr.state);
                setAddressPostalCode(addr.postal_code);
                setAddressCountry(addr.country);
                setAddressLatitude(addr.latitude);
                setAddressLongitude(addr.longitude);
              }}
              onBlur={(q) => {
                if (!addressLine1.trim() && q.trim()) setAddressLine1(q.trim());
              }}
            />
            <Text style={twStyle("mb-1 mt-3 text-xs font-medium text-gray-600")}>{co("streetLine")}</Text>
            <TextInput
              style={twStyle("mb-2 rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-base text-gray-900")}
              value={addressLine1}
              onChangeText={setAddressLine1}
              placeholder={co("streetPlaceholder")}
              placeholderTextColor="#9ca3af"
            />
            <Text style={twStyle("mb-1 text-xs font-medium text-gray-600")}>{co("unitOptional")}</Text>
            <TextInput
              style={twStyle("mb-2 rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-base text-gray-900")}
              value={addressLine2}
              onChangeText={setAddressLine2}
              placeholder={co("unitPlaceholder")}
              placeholderTextColor="#9ca3af"
            />
            <View style={twStyle("mb-2 flex-row")}>
              <TextInput
                style={[twStyle("flex-1 rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-base text-gray-900"), { marginEnd: 8 }]}
                value={addressCity}
                onChangeText={setAddressCity}
                placeholder={co("cityPlaceholder")}
                placeholderTextColor="#9ca3af"
              />
              <TextInput
                style={twStyle("flex-1 rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-base text-gray-900")}
                value={addressCountry}
                onChangeText={setAddressCountry}
                placeholder={co("countryPlaceholder")}
                placeholderTextColor="#9ca3af"
              />
            </View>
            <View style={twStyle("mb-2 flex-row")}>
              <TextInput
                style={[twStyle("flex-1 rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-base text-gray-900"), { marginEnd: 8 }]}
                value={addressState}
                onChangeText={setAddressState}
                placeholder={co("provincePlaceholder")}
                placeholderTextColor="#9ca3af"
              />
              <TextInput
                style={twStyle("flex-1 rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-base text-gray-900")}
                value={addressPostalCode}
                onChangeText={setAddressPostalCode}
                placeholder={co("postalPlaceholder")}
                placeholderTextColor="#9ca3af"
              />
            </View>
            <Text style={twStyle("mb-1 text-sm font-medium text-gray-700")}>
              {co("travelFeeLabel", { currency: tenantCurrency })}
            </Text>
            {travelFeePreviewLoading ? (
              <View style={twStyle("mb-2 flex-row items-center")}>
                <ActivityIndicator size="small" color="#6366f1" />
                <Text style={twStyle("ms-2 text-xs text-gray-600")}>{co("calculatingTravelFee")}</Text>
              </View>
            ) : null}
            <TextInput
              style={twStyle("mb-3 rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-base text-gray-900")}
              value={travelFee}
              onChangeText={(t) => {
                travelFeeUserLockedRef.current = true;
                setTravelFee(t);
              }}
              keyboardType="decimal-pad"
              placeholder={co("travelFeePlaceholder")}
              placeholderTextColor="#9ca3af"
            />
            <Text style={twStyle("mb-3 text-xs text-gray-500")}>
              {co("travelFeeHint")}
            </Text>
          </>
        )}

        <TouchableOpacity
          onPress={() => void pickInspirationPhotos()}
          disabled={uploadingImages || imageUrls.length >= 6}
          style={twStyle("mb-3 rounded-xl border border-dashed border-gray-300 bg-gray-50 px-4 py-3")}
        >
          <Text style={twStyle("text-sm font-semibold text-primary")}>
            {uploadingImages ? co("uploadingPhotos") : co("addPhotos")}
          </Text>
          {imageUrls.length > 0 ? (
            <Text style={twStyle("mt-1 text-xs text-gray-600")}>{co("photosAttached", { count: imageUrls.length })}</Text>
          ) : null}
        </TouchableOpacity>

        <Text style={twStyle("mb-1 text-sm font-medium text-gray-700")}>{co("notesOptional")}</Text>
        <TextInput
          style={twStyle("mb-4 min-h-[80px] rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-base text-gray-900")}
          value={notes}
          onChangeText={setNotes}
          placeholder={co("notesPlaceholder")}
          placeholderTextColor="#9ca3af"
          multiline
          textAlignVertical="top"
        />

        {validationHint ? (
          <Text style={twStyle("mb-3 text-sm text-amber-700")}>{validationHint}</Text>
        ) : null}

        <ActionButton
          label={co("sendOffer")}
          onPress={handleSubmit}
          loading={submitting}
          fullWidth
          disabled={!isValid}
        />
      </View>
    </BottomSheet>
  );
}
