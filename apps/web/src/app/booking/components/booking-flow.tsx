"use client";

import {
  useState,
  useEffect,
  useLayoutEffect,
  useRef,
  useCallback,
  useMemo,
} from "react";
import { motion, AnimatePresence } from "framer-motion";
import { usePathname, useSearchParams, useRouter } from "next/navigation";
import { useAuth } from "@/providers/AuthProvider";
import { useAmplitude } from "@/hooks/useAmplitude";
import { EVENT_BOOKING_START, EVENT_CHECKOUT_START } from "@/lib/analytics/amplitude/types";
import { useBookingProviderContext } from "../hooks/useBookingProviderContext";
import StepVenueChoice from "./steps/step-venue-choice";
import StepServiceSelection from "./steps/step-service-selection";
import StepGroupParticipants from "./steps/step-group-participants";
import StepCalendar from "./steps/step-calendar";
import StepResources from "./steps/step-resources";
import StepPromotions from "./steps/step-promotions";
import StepYourInfo from "./steps/step-your-info";
import StepForms from "./steps/step-forms";
import StepPayment from "./steps/step-payment";
import BookingActionBar from "./booking-action-bar";
import { ChevronLeft, X } from "lucide-react";
import { fetcher, FetchError } from "@/lib/http/fetcher";
import { toast } from "sonner";
import { getGuestFingerprintHash } from "@/lib/public-booking/guest-fingerprint";
import { getBookingHoldFailureMessage } from "@/lib/public-booking/booking-hold-slot-messages";
import { isSalonMembershipEntitledForDiscount } from "@/lib/provider/salon-membership-entitlement";
import { formatLocalDateYYYYMMDD } from "@/lib/dates/format-local-date-yyyymmdd";
import { reconcileBookingInstantWithSlotLabel } from "@/lib/bookings/reconcile-booking-instant-with-slot-label";
import { getTravelBuffer } from "@/lib/config/house-call-config";
import {
  BOOKING_STATE_STORAGE_KEY,
  clearBookingFlowStorage,
  computeBookingFlowKey,
  restoreBookingFlowFromStorage,
  shouldForceFreshStartFromUrl,
} from "./booking-flow-persistence";
import {
  buildRetailCartRowsFromPublicPackage,
  cartMatchesPublicCatalogPackage,
  computeCatalogPackageServiceDiscount,
  flattenProviderServicesToMenu,
  resolvePackageOfferingsFromFlatMenu,
  type ProviderServiceLike,
  type PublicProductCatalogRow,
} from "@beautonomi/utils";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { useTranslation } from "@beautonomi/i18n";
import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";
import { addMoney, computeAtHomeLinePrice, computeVat, multiplyMoney, percentOf, subtractMoney, sumMoney } from "@beautonomi/utils";
import { repriceLegacySelectedServices } from "../lib/legacy-at-home-pricing";
import {
  deepLinkSkipsToCalendar,
  parseBookingDeepLink,
} from "@/lib/booking/parse-booking-deep-link";
import {
  houseCallAddressFromHold,
  houseCallAddressReady,
} from "@/lib/public-booking/house-call-address-from-hold";
import {
  BOOKING_JOURNEY_BUCKETS,
  bookingStepToJourneyBucket,
  journeyBucketLabelKey,
} from "@/lib/booking/booking-journey-buckets";
import { BeautonomiGateModal } from "@/components/booking/BeautonomiGateModal";
import { completeCustomerOnboardingQuietly } from "@/lib/booking/complete-customer-onboarding";
import { BookingEmbedBridge } from "@/components/booking/BookingEmbedBridge";
import { isBookingEmbedEnabled } from "@beautonomi/utils";
import { isCompleteE164 } from "@/lib/phone";
import { formatInTimeZone } from "date-fns-tz";
import type { UnpaidCheckoutResume } from "@beautonomi/utils";
import { cartFromHold, cartFromReleasedBooking } from "@/lib/public-booking/cart-from-hold";
import { slotStateFromHold } from "@/lib/public-booking/slot-state-from-hold";
import {
  UnpaidCheckoutReview,
  type PublicHoldForReview,
} from "./unpaid-checkout-review";

/** Same pattern as step-your-info (Continue gating must match that step). */
const BOOKING_CLIENT_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type BookingMode = "salon" | "mobile";
export type BookingStep =
  | "services"
  | "groupParticipants"
  | "venue"
  | "calendar"
  | "resources"
  | "promotions"
  | "yourInfo"
  | "forms"
  | "payment";

export type BookingStateUpdate =
  | Partial<BookingState>
  | ((prev: BookingState) => Partial<BookingState>);

export interface BookingState {
  mode: BookingMode | null;
  address: {
    id?: string;
    fullAddress: string;
    zoneId?: string;
    travelFee?: number;
    distanceKm?: number;
    travelTimeMinutes?: number;
    travelQuoteToken?: string | null;
    breakdown?: Array<{ label: string; amount: number }>;
    coordinates?: { lat: number; lng: number };
    structuredAddress?: {
      line1: string;
      city: string;
      country: string;
      postalCode?: string;
    };
    // House call specific fields
    apartmentUnit?: string;
    buildingName?: string;
    floorNumber?: string;
    accessCodes?: {
      gate?: string;
      buzzer?: string;
      door?: string;
    };
    parkingInstructions?: string;
    locationLandmarks?: string;
  } | null;
  selectedServices: Array<{
    id: string;
    title: string;
    duration: number;
    /** Turnover after this offering (`offerings.buffer_minutes`); used for slot span parity with validate-booking. */
    bufferMinutes?: number;
    price: number;
    currency: string;
    staffId?: string;
    staffName?: string;
    baseServiceId?: string;
    /** Salon/base catalog price before at-home adjustment. */
    base_price?: number;
    at_home_price_adjustment?: number;
    supportsAtSalon?: boolean;
    supportsAtHome?: boolean;
  }>;
  selectedAddons: Array<{
    id: string;
    title: string;
    price: number;
    duration: number;
  }>;
  selectedProducts: Array<{
    id: string;
    name: string;
    price: number;
    quantity: number;
    currency: string;
  }>;
  selectedDate: Date | null;
  selectedTimeSlot: string | null;
  /**
   * §Release-audit 2026-04: ISO-8601 UTC instant the availability engine
   * produced for `selectedTimeSlot`. Preferred over re-deriving the instant
   * from the HH:MM label + provider TZ at hold / booking time (which caused
   * the "invalid time / slot taken" bug in non-UTC deployments).
   */
  selectedSlotStart?: string | null;
  /** §Release-audit 2026-04: engine-emitted ISO end instant for the selected slot. */
  selectedSlotEnd?: string | null;
  /**
   * §Release-audit 2026-04: for any-staff slots, the list of active
   * `provider_staff.id`s who were free at this wall-clock time. Forwarded
   * to /api/public/booking-holds so the hold resolver prefers the same
   * staff the calendar surfaced.
   */
  selectedSlotAvailableStaffIds?: string[] | null;
  promotions: {
    couponCode?: string;
    couponDiscount?: number;
    giftCardCode?: string;
    giftCardAmount?: number;
    loyaltyPointsUsed?: number;
    loyaltyDiscount?: number;
    membershipDiscount?: number;
    membershipPlanId?: string;
    membershipPlanName?: string;
  };
  selectedPackage?: {
    id: string;
    title: string;
    price: number;
    discount: number;
  };
  /** When set with selectedPackage, redeems one prepaid session from this entitlement (see validateBooking). */
  customerPackageEntitlementId?: string | null;
  selectedLocationId?: string;
  paymentMethod?: "card" | "cash" | "giftcard";
  paymentOption?: "deposit" | "full";
  useWallet?: boolean;
  saveCard?: boolean;
  setAsDefault?: boolean;
  serviceFeeAmount?: number;
  serviceFeePercentage?: number;
  taxAmount?: number;
  taxRate?: number;
  taxIncluded?: boolean;
  /** From `providers` row — matches validate-booking deposit (not online-booking-settings). */
  requiresDeposit?: boolean;
  depositPercentage?: number | null;
  tipsEnabled?: boolean;
  tipPresets?: number[];
  tipAmount?: number;
  /** When set, percentage tip buttons stay highlighted after refresh (synced from payment step). */
  tipPercentSelection?: number | null;
  providerId?: string;
  /** IANA zone from GET /api/public/providers/[slug] — used to build `selected_datetime` for bookings. */
  providerTimezone?: string | null;
  isGroupBooking?: boolean;
  groupParticipants?: Array<{
    id: string;
    name: string;
    email?: string;
    phone?: string;
    serviceIds: string[];
    notes?: string;
  }>;
  groupPaymentMode?: "organizer_pays_all" | "split";
  groupSplitPaymentEnabled?: boolean;
  /** @deprecated Do not use — step navigation is via `onNavigateToStep` on payment. */
  currentStepIndex?: number;
  clientInfo: {
    firstName: string;
    lastName: string;
    email: string;
    phone: string;
    specialRequests?: string;
    houseCallInstructions?: string;
  } | null;
  /** Repeating schedule after checkout (POST /api/public/bookings subscribe_recurring). */
  subscribeRecurring?: boolean;
  recurringFrequency?: "weekly" | "biweekly" | "monthly";
  /** Slot hold ID reserved when leaving the calendar step — passed to booking creation to exclude from conflict check. */
  holdId?: string | null;
  /** Expiry for the active slot hold, shown on the payment step countdown. */
  holdExpiresAt?: string | null;
  /** Incremented when the parent needs the calendar step to reload availability. */
  availabilityRefreshToken?: number;
  /**
   * B11: provider intake / consent / waiver form responses captured on the
   * "forms" step. Keyed by `provider_forms.id` → `{ field_id: value }` so the
   * POST /api/public/bookings body matches the `/book/continue` schema
   * (`provider_form_responses`).
   */
  providerFormResponses?: Record<
    string,
    Record<string, string | number | boolean | null>
  >;
  /**
   * B11: booking-level custom field values (booking entity type). Keyed by
   * custom field `name`, matching POST /api/public/bookings `custom_field_values`.
   */
  customFieldValues?: Record<string, string | number | boolean | null>;
  /**
   * §15.4-24 (audit 2026-04): client-generated UUIDv4 sent as the
   * `Idempotency-Key` header on POST /api/public/bookings. Persisted in
   * the BookingState so accidental retries / page reloads reuse the same
   * key and the server-side ledger dedupes to the original booking
   * instead of creating a new one + double-charging.
   */
  idempotencyKey?: string;
  /** Customer-selected resource ids (rooms/chairs) for the slot. */
  selectedResourceIds?: string[];
  /** Reschedule flow: booking id to exclude from availability / send on create. */
  rescheduleBookingId?: string | null;
}

/** What replaces the step content while a hold from the URL or the draft is being resolved. */
type BookingHoldGate =
  | { kind: "none" }
  | { kind: "loading" }
  | { kind: "signin" }
  | { kind: "ended"; message: string }
  | { kind: "failed" }
  | { kind: "unpaid"; hold: HoldForCheckout; resume: UnpaidCheckoutResume };

type HoldForCheckout = PublicHoldForReview &
  Parameters<typeof cartFromHold>[0] & {
    hold_status?: string;
    checkout_resumable?: boolean;
    booking_id?: string;
    package_id?: string | null;
    resume?: UnpaidCheckoutResume;
  };

// Note: "packages" is no longer in the canonical step order. Packages are
// applied at the confirmation/payment step (mirrors customer-app `book-checkout.tsx`).
// Deep-links via `?package=` / `?package_id=` still prefill `selectedPackage`
// in state, and the payment step renders a picker for users who want to
// apply a package without arriving from a deep link.
const STEP_ORDER: BookingStep[] = [
  "services",
  "groupParticipants",
  "venue",
  "calendar",
  "resources",
  "promotions",
  "yourInfo",
  "forms",
  "payment",
];

const slideVariants = {
  enter: (direction: number) => ({
    x: direction > 0 ? 1000 : -1000,
    opacity: 0,
  }),
  center: {
    zIndex: 1,
    x: 0,
    opacity: 1,
  },
  exit: (direction: number) => ({
    zIndex: 0,
    x: direction < 0 ? 1000 : -1000,
    opacity: 0,
  }),
};

function defaultBookingState(
  user: { full_name?: string | null; email?: string | null; phone?: string | null } | null | undefined
): BookingState {
  return {
    mode: null,
    address: null,
    selectedServices: [],
    selectedAddons: [],
    selectedProducts: [],
    selectedDate: null,
    selectedTimeSlot: null,
    promotions: {},
    clientInfo: user
      ? {
          firstName: user.full_name?.split(" ")[0] || "",
          lastName: user.full_name?.split(" ").slice(1).join(" ") || "",
          email: user.email || "",
          phone: user.phone || "",
        }
      : null,
    subscribeRecurring: false,
    recurringFrequency: "weekly",
  };
}

/**
 * Translate the express `?location_type=at_home|at_salon` query param into the
 * legacy `BookingState.mode` value so deep links from `/book/[slug]` (or the
 * short-link resolver `/book/l/[linkSlug]`) land in the correct venue mode on
 * `/booking`.
 */
function modeFromSearchParams(
  searchParams: { get: (k: string) => string | null }
): BookingMode | null {
  const explicit = searchParams.get("mode");
  if (explicit === "salon" || explicit === "mobile") return explicit;
  const locationType = searchParams.get("location_type");
  if (locationType === "at_home") return "mobile";
  if (locationType === "at_salon") return "salon";
  return null;
}

/** Empty draft while keeping the same entry URL (slug + service + mode) when present. */
function freshBookingStateForUrl(
  user: { full_name?: string | null; email?: string | null; phone?: string | null } | null | undefined,
  searchParams: { get: (k: string) => string | null }
): BookingState {
  const fresh = defaultBookingState(user);
  const providerSlug = searchParams.get("slug") || searchParams.get("partnerId") || searchParams.get("provider_id");
  const serviceId = searchParams.get("serviceId") || searchParams.get("service");
  const mode = modeFromSearchParams(searchParams);
  if (providerSlug && serviceId) {
    return {
      ...fresh,
      mode: mode ?? "salon",
    };
  }
  if (mode) {
    return { ...fresh, mode };
  }
  return fresh;
}

export default function BookingFlow() {
  const { t } = useTranslation();
  const { user, isLoading: authLoading } = useAuth();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { track, isReady } = useAmplitude();
  const providerSlugForContext =
    searchParams.get("slug")?.trim() ||
    searchParams.get("partnerId")?.trim() ||
    searchParams.get("provider_id")?.trim() ||
    null;
  const bookingStartTrackedRef = useRef(false);
  const deepLinkCartFilledRef = useRef<string | null>(null);

  const checkoutTrackedRef = useRef(false);
  const [gateOpen, setGateOpen] = useState(false);
  const pendingAfterGateRef = useRef<(() => void) | null>(null);
  const prevFlowKeyRef = useRef<string | null>(null);
  const [direction, setDirection] = useState(0);
  // Packages no longer drive a dedicated step. The payment step fetches the
  // package catalog itself when rendering the picker, so we don't need to
  // know provider-has-packages at the flow level any more.
  /**
   * B11: null = not yet loaded (keep the step in order so we never black-flash
   * past it); false = provider has no forms AND no booking custom-field defs
   * (drop the step); true = render it.
   */
  const [hasFormsStep, setHasFormsStep] = useState<boolean | null>(null);
  const [hasResourcesStep, setHasResourcesStep] = useState<boolean | null>(null);
  const [resourcesStepComplete, setResourcesStepComplete] = useState(true);
  const [providerGate, setProviderGate] = useState<null | "not_found" | "disabled">(null);
  const [providerVenue, setProviderVenue] = useState<{
    loaded: boolean;
    supportsSalon: boolean;
    supportsHouseCalls: boolean;
    salonLocations: Array<{ id: string; is_primary?: boolean }>;
  }>({
    loaded: false,
    supportsSalon: true,
    supportsHouseCalls: true,
    salonLocations: [],
  });
  /** B11: StepForms broadcasts "all required fields satisfied" so the sticky
   * action bar can enable Continue without duplicating the validation rules
   * here. `true` when the step isn't shown (no forms configured). */
  const [formsStepComplete, setFormsStepComplete] = useState<boolean>(true);
  /** Dedupe `?package=` deep-link prefill (per flow key + package id). */
  const packagePrefillDoneKeyRef = useRef<string | null>(null);
  const selectedPackageCatalogRef = useRef<{
    id: string;
    shape: {
      items?: Array<{ type?: string; id?: string; quantity?: number; product_variant_id?: string | null }>;
      services?: Array<{ id: string }>;
    };
  } | null>(null);

  const [currentStepIndex, setCurrentStepIndex] = useState(0);
  const [holdRestorePending, setHoldRestorePending] = useState(false);
  const [holdGate, setHoldGate] = useState<BookingHoldGate>({ kind: "none" });
  const [holdReloadKey, setHoldReloadKey] = useState(0);
  const [unpaidLeaveOpen, setUnpaidLeaveOpen] = useState(false);
  /** Package stored on a restored hold; the URL may not carry `?package=` after a cancelled checkout. */
  const [holdPackageId, setHoldPackageId] = useState<string | null>(null);
  /** URL hold already resolved: from then on only `bookingState.holdId` decides, so a dropped hold is not reloaded. */
  const settledUrlHoldRef = useRef<string | null>(null);
  const [bookingState, setBookingState] = useState<BookingState>(() =>
    defaultBookingState(null),
  );
  const flowBootstrappedRef = useRef(false);

  /** Restore draft / ?reset=1 / URL mode after mount — avoids SSR hydration mismatch. */
  useLayoutEffect(() => {
    if (flowBootstrappedRef.current) return;
    flowBootstrappedRef.current = true;

    if (shouldForceFreshStartFromUrl()) {
      clearBookingFlowStorage();
      setCurrentStepIndex(0);
      setBookingState(freshBookingStateForUrl(user, searchParams));
      return;
    }
    const fk = computeBookingFlowKey(searchParams);
    const restored = restoreBookingFlowFromStorage(searchParams, fk);
    if (restored) {
      setBookingState(restored.state);
      setCurrentStepIndex(restored.stepIndex);
    } else {
      setBookingState(defaultBookingState(user));
    }
  }, [user, searchParams]);

  const providerContext = useBookingProviderContext(
    providerSlugForContext,
    bookingState.providerId,
  );
  const maxAdvanceDays =
    providerContext.onlineBookingSettings?.max_advance_days ?? 365;
  const requireAuthBeforeTime =
    providerContext.onlineBookingSettings?.require_auth_step ===
    "before_time_selection";

  // Persist draft + step + URL fingerprint so refresh resumes checkout and tip UI can sync.
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (holdGate.kind !== "none") return;
    if (bookingState.selectedServices.length === 0) return;
    try {
      const flowKey = computeBookingFlowKey(searchParams);
      localStorage.setItem(
        BOOKING_STATE_STORAGE_KEY,
        JSON.stringify({
          state: bookingState,
          timestamp: Date.now(),
          flowKey,
          stepIndex: currentStepIndex,
        })
      );
    } catch (e) {
      console.warn("Failed to save booking state:", e);
    }
  }, [bookingState, currentStepIndex, searchParams, holdGate.kind]);

  const applyFreshBookingStart = useCallback(() => {
    clearBookingFlowStorage();
    setCurrentStepIndex(0);
    setDirection(0);
    checkoutTrackedRef.current = false;
    setBookingState(freshBookingStateForUrl(user, searchParams));
    prevFlowKeyRef.current = computeBookingFlowKey(searchParams);
  }, [user, searchParams]);

  // ?reset=1 — shareable “start over” link; reset React state then remove the param.
  const initialResetFromUrlRef = useRef(
    typeof window !== "undefined" && shouldForceFreshStartFromUrl(),
  );
  useEffect(() => {
    if (searchParams.get("reset") !== "1") return;
    const u = new URLSearchParams(window.location.search);
    // `searchParams` can lag the live URL; only reset once per actual ?reset=1.
    if (u.get("reset") !== "1") return;
    // First paint: `useLayoutEffect` already applied fresh state from ?reset=1.
    if (!initialResetFromUrlRef.current) {
      applyFreshBookingStart();
    }
    initialResetFromUrlRef.current = false;

    u.delete("reset");
    const q = u.toString();
    // Shallow + synchronous so the step-sync effect cannot be overwritten by a deferred navigation.
    // State must be `null`: passing Next's own history state makes it skip syncing its router URL.
    window.history.replaceState(null, "", q ? `${pathname}?${q}` : pathname);
  }, [pathname, searchParams, applyFreshBookingStart]);

  /** Direct service/product deep links skip “packages first” — user chose a specific offering or retail item. */
  const serviceDirect = Boolean(
    searchParams.get("serviceId")?.trim() || searchParams.get("service")?.trim()
  );
  const productDirect = Boolean(
    searchParams.get("product_id")?.trim() || searchParams.get("product")?.trim()
  );

  /**
   * Packages no longer have a dedicated step. URL deep-links (`?package=` /
   * `?package_id=`) are honoured via the prefill logic that populates
   * `selectedPackage` directly. The package picker now lives on the payment
   * (confirmation) step. We retain `serviceDirect` / `productDirect` flags
   * for future use.
   */
  const activeStepOrder = useMemo((): BookingStep[] => {
    void serviceDirect;
    void productDirect;
    return [...STEP_ORDER];
  }, [serviceDirect, productDirect]);

  useEffect(() => {
    setCurrentStepIndex((i) => Math.max(0, Math.min(i, activeStepOrder.length - 1)));
  }, [activeStepOrder.length]);

  const currentStep = activeStepOrder[currentStepIndex] ?? STEP_ORDER[0];
  const [platformFeeSettings, setPlatformFeeSettings] = useState<{
    platform_service_fee_type: "percentage" | "fixed";
    platform_service_fee_percentage: number;
    platform_service_fee_fixed: number;
    min_booking_amount?: number | null;
    max_fee_amount?: number | null;
    show_service_fee_to_customer: boolean;
  } | null>(null);
  
  useEffect(() => {
    if (isReady && currentStep === "payment" && !checkoutTrackedRef.current) {
      checkoutTrackedRef.current = true;
      track(EVENT_CHECKOUT_START, { provider_id: bookingState.providerId });
    }
  }, [isReady, currentStep, bookingState.providerId, track]);

  // B11: probe for provider forms / booking custom-field definitions up front
  // so `effectiveStepOrder` can drop the "forms" step before the user ever
  // navigates to it. StepForms will still perform the full fetch when mounted
  // (it needs the fields themselves to render), but this early check prevents
  // the progress bar from flashing a step that will immediately auto-skip.
  useEffect(() => {
    const providerId = bookingState.providerId;
    if (!providerId) {
      setHasFormsStep(null);
      return;
    }
    let cancelled = false;
    Promise.all([
      fetch(
        `/api/public/provider-forms?provider_id=${encodeURIComponent(providerId)}`,
      )
        .then((r) => (r.ok ? r.json() : Promise.resolve({})))
        .catch(() => ({})),
      fetch("/api/custom-fields/definitions?entity_type=booking")
        .then((r) => (r.ok ? r.json() : Promise.resolve({})))
        .catch(() => ({})),
    ])
      .then(([formsRes, defsRes]) => {
        if (cancelled) return;
        const formsData =
          (formsRes as { data?: { forms?: unknown[] } })?.data ?? formsRes;
        const forms = Array.isArray((formsData as { forms?: unknown[] })?.forms)
          ? (formsData as { forms: unknown[] }).forms
          : [];
        const defs = Array.isArray(
          (defsRes as { data?: { definitions?: unknown[] } })?.data?.definitions,
        )
          ? (defsRes as { data: { definitions: unknown[] } }).data.definitions
          : [];
        const hasAny = forms.length > 0 || defs.length > 0;
        setHasFormsStep(hasAny);
        // Keep Continue disabled until StepForms actually reports a clean
        // state — otherwise the parent would hold `formsStepComplete=true`
        // from a previous flow and let the user skip required fields.
        if (hasAny) setFormsStepComplete(false);
        else setFormsStepComplete(true);
      })
      .catch(() => {
        if (!cancelled) {
          setHasFormsStep(false);
          setFormsStepComplete(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [bookingState.providerId]);

  useEffect(() => {
    const slug =
      searchParams.get("slug") ||
      searchParams.get("partnerId") ||
      searchParams.get("provider_id");
    const serviceIds = bookingState.selectedServices.map((s) => s.id).filter(Boolean);
    if (!slug?.trim() || serviceIds.length === 0) {
      setHasResourcesStep(null);
      setResourcesStepComplete(true);
      return;
    }
    let cancelled = false;
    fetcher
      .get<{ resources?: unknown[]; data?: unknown[] }>(
        `/api/public/providers/${encodeURIComponent(slug)}/resources?service_ids=${encodeURIComponent(serviceIds.join(","))}&location_type=${bookingState.mode === "mobile" ? "at_home" : "at_salon"}`,
      )
      .then((res) => {
        if (cancelled) return;
        const list = res.resources ?? res.data ?? [];
        const hasAny = Array.isArray(list) && list.length > 0;
        setHasResourcesStep(hasAny);
        setResourcesStepComplete(!hasAny);
      })
      .catch(() => {
        if (!cancelled) {
          setHasResourcesStep(false);
          setResourcesStepComplete(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [bookingState.selectedServices, bookingState.mode, searchParams]);

  // Load effective platform fee settings for this provider.
  // Pass provider_id so the API mirrors validate-booking priority:
  // provider customer_fee_config → platform_settings.payouts fallback.
  // Re-fetch when providerId is known so fee preview always matches what the server will charge.
  useEffect(() => {
    const loadPlatformFeeSettings = async () => {
      try {
        const url = bookingState.providerId
          ? `/api/public/platform-fees?provider_id=${encodeURIComponent(bookingState.providerId)}`
          : "/api/public/platform-fees";
        const response = await fetch(url);
        const data = await response.json();
        if (data.data) {
          setPlatformFeeSettings(data.data);
        }
      } catch (error) {
        console.error("Error loading platform fee settings:", error);
        setPlatformFeeSettings({
          platform_service_fee_type: "fixed",
          platform_service_fee_percentage: 0,
          platform_service_fee_fixed: 0,
          show_service_fee_to_customer: true,
        });
      }
    };
    void loadPlatformFeeSettings();
  }, [bookingState.providerId]);

  // Customer-facing membership preview: membership discount is computed authoritatively by the
  // server in validate-booking, but we still preview it here so the action bar / payment step
  // show the correct subtotal-after-membership, tax base, and Platform fee base before submit.
  // Source: GET /api/me/membership → provider_memberships[].discount_percent for current providerId.
  const [membershipDiscountPercent, setMembershipDiscountPercent] = useState<number>(0);
  const [membershipPlanId, setMembershipPlanId] = useState<string | null>(null);
  const [membershipPlanName, setMembershipPlanName] = useState<string | null>(null);

  const membershipUserId = user?.id ?? null;
  useEffect(() => {
    if (!bookingState.providerId || !membershipUserId) {
      setMembershipDiscountPercent(0);
      setMembershipPlanId(null);
      setMembershipPlanName(null);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/me/membership", {
          credentials: "include",
          headers: { Accept: "application/json" },
        });
        if (!res.ok) return;
        const json = await res.json();
        const list = (json?.data?.provider_memberships ?? []) as Array<{
          plan_id?: string;
          plan_name?: string;
          provider_id?: string;
          discount_percent?: number;
          status?: string;
          expires_at?: string | null;
          past_due_since?: string | null;
          plan_is_active?: boolean;
        }>;
        const match = list.find((m) => m?.provider_id === bookingState.providerId);
        if (cancelled) return;
        const entitled =
          match &&
          isSalonMembershipEntitledForDiscount({
            status: match.status ?? "",
            expires_at: match.expires_at ?? null,
            past_due_since: match.past_due_since ?? null,
            planIsActive: match.plan_is_active,
          });
        const pct = entitled ? Number(match.discount_percent) : 0;
        if (Number.isFinite(pct) && pct > 0 && pct <= 100) {
          setMembershipDiscountPercent(pct);
          setMembershipPlanId(match?.plan_id ?? null);
          setMembershipPlanName((match?.plan_name?.trim() || null) ?? null);
        } else {
          setMembershipDiscountPercent(0);
          setMembershipPlanId(null);
          setMembershipPlanName(null);
        }
      } catch {
        // Membership preview is optional; never block the flow.
      }
    })();
    return () => {
      cancelled = true;
    };
    // Re-runs when a guest signs in at the slot gate so the member discount reaches checkout.
  }, [bookingState.providerId, membershipUserId]);

  // Calculate membership discount, tax, and Platform Fee whenever relevant values change
  useEffect(() => {
    if (!platformFeeSettings) return;

    let servicesTotal = 0;
    if (bookingState.isGroupBooking && bookingState.groupParticipants?.length) {
      servicesTotal = bookingState.groupParticipants.reduce((total, participant) => {
        const participantTotal = participant.serviceIds.reduce((sum, serviceId) => {
          const service = bookingState.selectedServices.find((s) => s.id === serviceId);
          return addMoney(sum, service?.price || 0);
        }, 0);
        return addMoney(total, participantTotal);
      }, 0);
    } else {
      servicesTotal = bookingState.selectedServices.reduce((sum, s) => addMoney(sum, s.price), 0);
    }

    const packageDiscount = bookingState.selectedPackage
      ? computeCatalogPackageServiceDiscount(
          {
            price: bookingState.selectedPackage.price,
            discount_percentage: bookingState.selectedPackage.discount,
          },
          servicesTotal,
        )
      : 0;

    const subtotal = sumMoney(
      Math.max(0, subtractMoney(servicesTotal, packageDiscount)),
      bookingState.selectedAddons.reduce((sum, a) => addMoney(sum, a.price), 0),
      bookingState.selectedProducts.reduce((sum, p) => addMoney(sum, multiplyMoney(p.price, p.quantity)), 0),
      bookingState.address?.travelFee || 0,
    );

    // Coupon only — gift cards are payment tender, not booking discounts.
    const nonMembershipDiscounts =
      (bookingState.promotions.couponDiscount || 0);

    const subtotalAfterPromo = Math.max(0, subtractMoney(subtotal, nonMembershipDiscounts));

    const currency = bookingState.selectedServices[0]?.currency || LAST_RESORT_CURRENCY;
    const membershipDiscount =
      membershipDiscountPercent > 0
        ? Math.min(percentOf(subtotalAfterPromo, membershipDiscountPercent, currency), subtotalAfterPromo)
        : 0;

    const loyaltyDiscount = bookingState.promotions.loyaltyDiscount || 0;
    const allDiscounts =
      addMoney(addMoney(nonMembershipDiscounts, membershipDiscount), loyaltyDiscount);
    const subtotalAfterDiscounts = Math.max(0, subtractMoney(subtotal, allDiscounts));
    const travelFee = bookingState.address?.travelFee || 0;
    const taxableBase = Math.max(0, subtractMoney(subtotalAfterDiscounts, travelFee));

    // VAT and the platform fee use the service amount. Travel stays in the payable total.
    const taxRate = bookingState.taxRate || 0;
    const taxAmount = taxRate > 0
      ? computeVat({
          baseAmount: taxableBase,
          ratePercent: taxRate,
          inclusive: Boolean(bookingState.taxIncluded),
          currency,
        }).taxAmount
      : 0;

    const minBookingAmount = Number(platformFeeSettings.min_booking_amount || 0);
    let serviceFeeAmount = subtotalAfterDiscounts >= minBookingAmount
      ? (
      platformFeeSettings.platform_service_fee_type === "percentage"
        ? percentOf(taxableBase, platformFeeSettings.platform_service_fee_percentage, currency)
        : platformFeeSettings.platform_service_fee_fixed
      )
      : 0;
    if (
      platformFeeSettings.platform_service_fee_type === "percentage" &&
      platformFeeSettings.max_fee_amount != null
    ) {
      serviceFeeAmount = Math.min(serviceFeeAmount, Number(platformFeeSettings.max_fee_amount || 0));
    }
    
    const serviceFeePercentage = platformFeeSettings.platform_service_fee_type === "percentage"
      ? platformFeeSettings.platform_service_fee_percentage
      : 0;

    setBookingState((prev) => ({
      ...prev,
      promotions: {
        ...prev.promotions,
        membershipDiscount,
        membershipPlanId: membershipPlanId ?? prev.promotions.membershipPlanId,
        membershipPlanName: membershipPlanName ?? prev.promotions.membershipPlanName,
      },
      taxAmount,
      serviceFeeAmount: platformFeeSettings.show_service_fee_to_customer ? serviceFeeAmount : 0,
      serviceFeePercentage: platformFeeSettings.show_service_fee_to_customer ? serviceFeePercentage : 0,
    }));
  }, [
    bookingState.selectedServices,
    bookingState.selectedAddons,
    bookingState.selectedProducts,
    bookingState.selectedPackage,
    bookingState.address?.travelFee,
    bookingState.promotions.couponDiscount,
    bookingState.promotions.loyaltyDiscount,
    membershipDiscountPercent,
    membershipPlanId,
    membershipPlanName,
    bookingState.taxRate,
    bookingState.taxIncluded,
    platformFeeSettings,
  ]);

  // Load provider ID from slug
  useEffect(() => {
    const providerSlug = searchParams.get("slug") || searchParams.get("partnerId") || searchParams.get("provider_id");
    if (providerSlug && !bookingState.providerId) {
      const loadProviderId = async () => {
        try {
          setProviderGate(null);
          const response = await fetch(`/api/public/providers/${encodeURIComponent(providerSlug)}`);
          const data = await response.json();
          if (!response.ok || !data.data?.id) {
            setProviderGate("not_found");
            return;
          }
          updateBookingState({
            providerId: data.data.id,
            taxRate: Number(data.data.tax_rate_percent ?? 0),
            taxIncluded: Boolean(data.data.tax_inclusive),
            requiresDeposit: Boolean(data.data.policies?.requires_deposit),
            depositPercentage:
              data.data.policies?.deposit_percentage != null
                ? Number(data.data.policies.deposit_percentage)
                : null,
            tipsEnabled: data.data.tips_enabled !== false,
            tipPresets: Array.isArray(data.data.tip_presets) ? data.data.tip_presets : undefined,
            providerTimezone: data.data.timezone ?? null,
          });
          try {
            await fetcher.get(
              `/api/public/providers/${encodeURIComponent(providerSlug)}/online-booking-settings`,
            );
          } catch (settingsErr) {
            if (settingsErr instanceof FetchError && settingsErr.status === 403) {
              setProviderGate("disabled");
            }
          }
          // If provider opted out of search engine indexing, inject a noindex meta into this page
          if (data.data?.seo_indexable === false) {
            let robotsMeta = document.querySelector<HTMLMetaElement>('meta[name="robots"]');
            if (!robotsMeta) {
              robotsMeta = document.createElement("meta");
              robotsMeta.name = "robots";
              document.head.appendChild(robotsMeta);
            }
            robotsMeta.content = "noindex, nofollow";
          }
        } catch (error) {
          console.error("Error loading provider ID:", error);
        }
      };
      loadProviderId();
    }
     
  }, [searchParams, bookingState.providerId]);

  useEffect(() => {
    const providerSlug =
      searchParams.get("slug") ||
      searchParams.get("partnerId") ||
      searchParams.get("provider_id");
    if (!providerSlug?.trim()) return;
    let cancelled = false;
    (async () => {
      try {
        const response = await fetch(
          `/api/public/providers/${encodeURIComponent(providerSlug)}`,
        );
        const data = await response.json();
        if (!response.ok || cancelled) return;
        const payload = data.data ?? data;
        const locs = (payload.locations ?? []) as Array<{
          id: string;
          is_primary?: boolean;
          location_type?: string;
        }>;
        const salonLocations = locs.filter(
          (l) => (l.location_type || "salon") === "salon",
        );
        setProviderVenue({
          loaded: true,
          supportsSalon: payload.supports_salon === true,
          supportsHouseCalls: payload.supports_house_calls === true,
          salonLocations,
        });
      } catch {
        if (!cancelled) {
          setProviderVenue((prev) => ({ ...prev, loaded: true }));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [searchParams]);

  useEffect(() => {
    if (bookingState.mode !== "salon") return;
    if (bookingState.selectedLocationId) return;
    const locs = providerVenue.salonLocations;
    if (!locs.length) return;
    const primary = locs.find((l) => l.is_primary) ?? locs[0];
    if (primary?.id) {
      updateBookingState({ selectedLocationId: primary.id });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    bookingState.mode,
    bookingState.selectedLocationId,
    providerVenue.salonLocations,
  ]);

  useEffect(() => {
    if (!providerVenue.loaded || bookingState.mode !== "salon") return;
    const cartBlocksSalon = bookingState.selectedServices.some(
      (s) => s.supportsAtSalon === false,
    );
    const salonUnavailable = !providerVenue.supportsSalon || cartBlocksSalon;
    if (
      salonUnavailable &&
      (providerVenue.supportsHouseCalls || cartBlocksSalon)
    ) {
      updateBookingState({ mode: "mobile", selectedLocationId: undefined });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    providerVenue.loaded,
    providerVenue.supportsSalon,
    providerVenue.supportsHouseCalls,
    bookingState.mode,
    bookingState.selectedServices,
  ]);

  // When the booking entry URL changes, reset cart + release any active hold.
  useEffect(() => {
    const fk = computeBookingFlowKey(searchParams);
    if (prevFlowKeyRef.current === null) {
      prevFlowKeyRef.current = fk;
      return;
    }
    if (fk !== prevFlowKeyRef.current) {
      const urlHoldId = searchParams.get("hold_id")?.trim();
      const sameHoldResume = Boolean(urlHoldId && bookingState.holdId === urlHoldId);
      if (!sameHoldResume) {
        const holdId = bookingState.holdId;
        if (holdId) void releaseHold(holdId);
        applyFreshBookingStart();
      } else {
        prevFlowKeyRef.current = fk;
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  // Load pre-selected service from URL (mode only — step is driven by persistence + flowKey effect above).
  // Also honours the express deep-link param `?location_type=at_home|at_salon` so logged-in
  // customers redirected from `/book/[slug]?service=…&location_type=…` land in the right venue mode.
  useEffect(() => {
    if (bookingState.mode) return;
    const rawService = searchParams.get("serviceId") || searchParams.get("service");
    const providerSlug = searchParams.get("slug") || searchParams.get("partnerId") || searchParams.get("provider_id");
    const mode = modeFromSearchParams(searchParams);

    if (rawService && providerSlug) {
      updateBookingState({ mode: mode ?? "salon" });
    } else if (mode) {
      updateBookingState({ mode });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  const deepLinkVenueLocked = useMemo(() => {
    const link = parseBookingDeepLink(searchParams);
    if (link.locationType === "at_home") return houseCallAddressReady(bookingState.address);
    return link.locationType !== null;
  }, [searchParams, bookingState.address]);

  const effectiveStepOrder = useMemo((): BookingStep[] => {
    const steps = [...activeStepOrder];
    if (deepLinkVenueLocked) {
      const venueIdx = steps.indexOf("venue");
      if (venueIdx > -1) steps.splice(venueIdx, 1);
    }
    if (user && bookingState.clientInfo) {
      const index = steps.indexOf("yourInfo");
      if (index > -1) steps.splice(index, 1);
    }
    if (!bookingState.isGroupBooking) {
      const index = steps.indexOf("groupParticipants");
      if (index > -1) steps.splice(index, 1);
    }
    // B11: drop the forms step when the provider has nothing configured AND no
    // booking-level custom fields exist. While loading (null) we keep the step
    // in the order; StepForms shows a spinner and auto-advances once it
    // confirms there's nothing to collect.
    if (hasFormsStep === false) {
      const index = steps.indexOf("forms");
      if (index > -1) steps.splice(index, 1);
    }
    if (hasResourcesStep === false) {
      const index = steps.indexOf("resources");
      if (index > -1) steps.splice(index, 1);
    }
    return steps;
  }, [
    user,
    bookingState.clientInfo,
    bookingState.isGroupBooking,
    hasFormsStep,
    hasResourcesStep,
    activeStepOrder,
    deepLinkVenueLocked,
  ]);

  const effectiveStepIndex = effectiveStepOrder.indexOf(currentStep);
  const progressStepIndex = effectiveStepIndex < 0 ? 0 : effectiveStepIndex;
  const currentJourneyBucket = bookingStepToJourneyBucket(currentStep);
  const currentBucketIndex = BOOKING_JOURNEY_BUCKETS.indexOf(currentJourneyBucket);
  const journeyBucketsInFlow = useMemo(() => {
    const active = new Set(
      effectiveStepOrder.map((s) => bookingStepToJourneyBucket(s)),
    );
    return BOOKING_JOURNEY_BUCKETS.filter((b) => active.has(b));
  }, [effectiveStepOrder]);
  const journeyStepCurrent = Math.max(1, journeyBucketsInFlow.indexOf(currentJourneyBucket) + 1);
  const journeyStepTotal = journeyBucketsInFlow.length || BOOKING_JOURNEY_BUCKETS.length;

  useLayoutEffect(() => {
    if (effectiveStepOrder.indexOf(currentStep) >= 0) return;
    const fallback = activeStepOrder.find(
      (s) =>
        activeStepOrder.indexOf(s) >= currentStepIndex && effectiveStepOrder.includes(s)
    );
    if (fallback) setCurrentStepIndex(activeStepOrder.indexOf(fallback));
  }, [currentStep, currentStepIndex, effectiveStepOrder, activeStepOrder]);

  const [isCreatingHold, setIsCreatingHold] = useState(false);

  /**
   * §Launch-audit 2026-04-18: the sticky BookingActionBar grows taller
   * as fees/tax/tip/discount rows appear, so a static `pb-14rem` on the
   * scroll container was not enough to keep the last few fields of the
   * venue / your-info / forms steps visible on mobile. A ResizeObserver
   * on the action bar publishes its measured height to the root
   * element as `--booking-action-bar-h`; the scroll container then pads
   * by that value + a small buffer — so the bottom of any step stays
   * above the action bar regardless of viewport or row count.
   *
   * We set the var on `document.documentElement` (not the scroll
   * container's ref) because the scroll container is re-mounted on each
   * step change inside `<AnimatePresence mode="wait">`, which would
   * drop the var mid-transition and cause a one-frame snap-to-default.
   */
  const actionBarRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = actionBarRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const apply = () => {
      const height = node.getBoundingClientRect().height;
      document.documentElement.style.setProperty(
        "--booking-action-bar-h",
        `${Math.ceil(height)}px`,
      );
    };
    apply();
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.target === node) apply();
      }
    });
    ro.observe(node);
    return () => {
      ro.disconnect();
      document.documentElement.style.removeProperty("--booking-action-bar-h");
    };
  }, []);

  /** Release an existing hold (best-effort, fire-and-forget). */
  /** Synchronous, like the step sync, so a later step update cannot restore the old id. */
  const dropHoldFromUrl = (holdId: string) => {
    settledUrlHoldRef.current = holdId;
    const url = new URL(window.location.href);
    if (url.searchParams.get("hold_id")?.trim() !== holdId) return;
    url.searchParams.delete("hold_id");
    window.history.replaceState(null, "", `${url.pathname}${url.search}`);
  };

  const releaseHold = async (holdId: string) => {
    // A refresh must restore the cart, not look up a hold that is gone.
    dropHoldFromUrl(holdId);
    try {
      await fetcher.post(`/api/public/booking-holds/${holdId}/release`, {});
    } catch {
      // Non-fatal — server-side expiry will clean it up
    }
  };

  const isHoldAuthOrCaptchaError = (err: unknown): boolean => {
    if (!(err instanceof FetchError)) return false;
    if (err.status === 401) return true;
    return err.code === "CAPTCHA_REQUIRED" || err.code === "AUTH_REQUIRED";
  };

  /** Create a booking hold before leaving the calendar step. */
  const createHoldForCalendarExit = async (): Promise<
    { holdId: string; expiresAt: string | null } | null | "NEEDS_AUTH"
  > => {
    if (
      !bookingState.providerId ||
      !bookingState.selectedDate ||
      !bookingState.selectedTimeSlot ||
      bookingState.selectedServices.length === 0
    ) return null;

    if (bookingState.holdId && bookingState.selectedSlotStart) {
      try {
        const existing = await fetcher.get<{
          data?: { hold_status?: string; start_at?: string; expires_at?: string | null };
        }>(`/api/public/booking-holds/${encodeURIComponent(bookingState.holdId)}`);
        const row = (existing.data ?? existing) as {
          hold_status?: string;
          start_at?: string;
          expires_at?: string | null;
        };
        const sameSlot =
          Boolean(row.start_at) &&
          Math.abs(new Date(row.start_at!).getTime() - new Date(bookingState.selectedSlotStart).getTime()) < 60_000;
        if ((row.hold_status === "active" || row.hold_status === "consuming") && sameSlot) {
          return {
            holdId: bookingState.holdId,
            expiresAt: row.expires_at ?? bookingState.holdExpiresAt ?? null,
          };
        }
      } catch {
        // Create a new checkout hold below.
      }
    }

    try {
      // §Release-audit 2026-04: prefer the engine-emitted ISO start instant
      // captured at slot selection. Only fall back to deriving the instant
      // from HH:MM + provider TZ when the calendar didn't capture it (older
      // persisted drafts from before this release).
      const dateStr = formatLocalDateYYYYMMDD(new Date(bookingState.selectedDate!));
      const bookingDateTime = reconcileBookingInstantWithSlotLabel(
        bookingState.selectedSlotStart,
        dateStr,
        bookingState.selectedTimeSlot!,
        bookingState.providerTimezone,
      );

      let totalMs = 0;
      for (const svc of bookingState.selectedServices) {
        totalMs += (svc.duration + (svc.bufferMinutes ?? 0)) * 60000;
      }
      for (const addon of bookingState.selectedAddons) {
        totalMs += (addon.duration ?? 0) * 60000;
      }
      // Prefer the engine ISO end if present + a matching start; otherwise
      // derive end from the summed cart duration.
      const endDateTime =
        bookingState.selectedSlotStart && bookingState.selectedSlotEnd
          ? new Date(bookingState.selectedSlotEnd)
          : new Date(bookingDateTime.getTime() + totalMs);
      const availabilityTravelBufferMinutes =
        bookingState.mode === "mobile"
          ? getTravelBuffer("mobile", bookingState.address?.travelTimeMinutes)
          : 0;
      const cachedPackage = selectedPackageCatalogRef.current;
      const packageIdForHold =
        bookingState.selectedPackage?.id &&
        cachedPackage?.id === bookingState.selectedPackage.id &&
        cartMatchesPublicCatalogPackage(
          bookingState.selectedServices.map((s) => s.id),
          bookingState.selectedProducts,
          cachedPackage.shape
        )
          ? bookingState.selectedPackage.id
          : null;

      // Wave 2.1 (audit 2026-04 final 100/100): UUIDv4 idempotency key
      // per slot-select. Internal retries inside fetcher use the same
      // key so the server returns the cached response instead of
      // double-creating a hold.
      const holdIdemKey =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
              const r = (Math.random() * 16) | 0;
              const v = c === "x" ? r : (r & 0x3) | 0x8;
              return v.toString(16);
            });

      const res = await fetcher.post<{
        data?: { hold_id?: string; id?: string; expires_at?: string | null };
        hold_id?: string;
        id?: string;
        expires_at?: string | null;
      }>(
        "/api/public/booking-holds",
        {
          provider_id: bookingState.providerId,
          staff_id:
            bookingState.selectedServices.every(
              (s) => !s.staffId || s.staffId === "any",
            )
              ? null
              : bookingState.selectedServices[0]?.staffId ?? null,
          services: bookingState.selectedServices.map((s) => ({
            offering_id: s.id,
            staff_id:
              !s.staffId || s.staffId === "any" ? null : s.staffId,
          })),
          ...(bookingState.selectedResourceIds?.length
            ? { resource_ids: bookingState.selectedResourceIds }
            : {}),
          ...(bookingState.isGroupBooking && bookingState.groupParticipants?.length
            ? {
                participant_services: bookingState.groupParticipants
                  .map((participant) => [...new Set(participant.serviceIds.filter(Boolean))])
                  .filter((ids) => ids.length > 0),
              }
            : {}),
          ...(bookingState.rescheduleBookingId
            ? { exclude_booking_id: bookingState.rescheduleBookingId }
            : {}),
          start_at: bookingDateTime.toISOString(),
          end_at: endDateTime.toISOString(),
          location_type: bookingState.mode === "mobile" ? "at_home" : "at_salon",
          location_id: bookingState.mode === "mobile" ? null : bookingState.selectedLocationId ?? null,
          previous_hold_id: bookingState.holdId || null,
          guest_fingerprint_hash: getGuestFingerprintHash(),
          ...(bookingState.mode === "mobile"
            ? {
                availability_travel_buffer_minutes: availabilityTravelBufferMinutes,
                ...(bookingState.address?.travelQuoteToken
                  ? { travel_quote_token: bookingState.address.travelQuoteToken }
                  : {}),
              }
            : {}),
          // §Release-audit 2026-04: when the slot came from an any-staff
          // union, forward the engine's list of free staff so the hold
          // resolver prefers the exact staff the calendar surfaced.
          preferred_staff_ids: bookingState.selectedSlotAvailableStaffIds ?? null,
          ...(packageIdForHold
            ? {
                package_id: packageIdForHold,
                primary_package_id: packageIdForHold,
              }
            : {}),
          addon_ids: bookingState.selectedAddons.map((a) => a.id),
          product_lines: bookingState.selectedProducts.map((p) => {
            const colon = p.id.indexOf(":");
            const product_id = colon !== -1 ? p.id.slice(0, colon) : p.id;
            const product_variant_id = colon !== -1 ? p.id.slice(colon + 1) : null;
            return { product_id, product_variant_id, quantity: p.quantity };
          }),
          ...(bookingState.mode === "mobile" && bookingState.address?.structuredAddress
            ? {
                address: {
                  line1: bookingState.address.structuredAddress.line1,
                  city: bookingState.address.structuredAddress.city,
                  country: bookingState.address.structuredAddress.country,
                  postal_code: bookingState.address.structuredAddress.postalCode,
                  ...(bookingState.address.coordinates
                    ? { latitude: bookingState.address.coordinates.lat, longitude: bookingState.address.coordinates.lng }
                    : {}),
                },
              }
            : {}),
        },
        { headers: { "Idempotency-Key": holdIdemKey } }
      );
      const holdId = res?.data?.hold_id ?? res?.data?.id ?? res?.hold_id ?? res?.id ?? null;
      if (!holdId) {
        throw new Error("No hold id returned");
      }
      return { holdId, expiresAt: res?.data?.expires_at ?? res?.expires_at ?? null };
    } catch (err) {
      if (!user && isHoldAuthOrCaptchaError(err)) {
        return "NEEDS_AUTH";
      }
      if (isHoldAuthOrCaptchaError(err)) {
        return "NEEDS_AUTH";
      }
      console.warn("[booking] hold creation failed:", err);
      toast.warning(getBookingHoldFailureMessage(err, t));
      return null;
    }
  };

  const syncStepQueryParam = useCallback(
    (step: BookingStep) => {
      const map: Partial<Record<BookingStep, string>> = {
        services: "services",
        venue: "venue",
        calendar: "time",
        resources: "time",
        yourInfo: "details",
        forms: "details",
        promotions: "details",
        payment: "pay",
      };
      const stepParam = map[step];
      if (!stepParam || typeof window === "undefined") return;
      const p = new URLSearchParams(window.location.search);
      // Each URL update yields a new `searchParams`; without this guard the effect re-fires forever.
      if (p.get("step") === stepParam) return;
      p.set("step", stepParam);
      const q = p.toString();
      // Shallow update: `router.replace` would refetch the RSC payload on every step change.
      // Next.js may rewrite the address bar on later client state updates — callers re-apply this.
      window.history.replaceState(null, "", q ? `${pathname}?${q}` : pathname);
    },
    [pathname],
  );

  useLayoutEffect(() => {
    syncStepQueryParam(currentStep);
  }, [
    currentStep,
    bookingState.selectedDate,
    bookingState.selectedTimeSlot,
    bookingState.holdId,
    syncStepQueryParam,
  ]);

  useEffect(() => {
    if (!isReady || !bookingState.providerId || bookingStartTrackedRef.current) return;
    bookingStartTrackedRef.current = true;
    track(EVENT_BOOKING_START, {
      provider_id: bookingState.providerId,
      flow: isBookingEmbedEnabled(searchParams) ? "embed" : "canonical",
    });
  }, [isReady, bookingState.providerId, searchParams, track]);

  const bookingOnboardingSyncedRef = useRef(false);
  useEffect(() => {
    if (!user || authLoading || bookingOnboardingSyncedRef.current) return;
    bookingOnboardingSyncedRef.current = true;
    void completeCustomerOnboardingQuietly();
  }, [user, authLoading]);

  const rebookOpenedRef = useRef(false);
  useEffect(() => {
    const offerId = searchParams.get("rebook_offer")?.trim();
    if (offerId && !rebookOpenedRef.current) {
      rebookOpenedRef.current = true;
      void fetcher.post(`/api/public/rebook-offers/${encodeURIComponent(offerId)}/opened`, {}).catch(() => {});
    }
  }, [searchParams]);

  const openAuthGate = useCallback((after: () => void) => {
    pendingAfterGateRef.current = after;
    setGateOpen(true);
  }, []);

  const openHostedCheckout = useCallback((url: string) => {
    window.location.href = url;
  }, []);

  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) setHoldReloadKey((k) => k + 1);
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);

  useEffect(() => {
    const urlHoldId = searchParams.get("hold_id")?.trim() ?? "";
    const holdId =
      urlHoldId && settledUrlHoldRef.current !== urlHoldId ? urlHoldId : bookingState.holdId;
    if (!holdId) {
      setHoldRestorePending(false);
      setHoldGate((prev) => (prev.kind === "unpaid" ? prev : { kind: "none" }));
      return;
    }
    const cartReady =
      bookingState.selectedServices.length > 0 &&
      Boolean(bookingState.selectedSlotStart) &&
      bookingState.holdId === holdId;
    let stale = false;
    if (!cartReady && holdGate.kind === "none") setHoldGate({ kind: "loading" });
    setHoldRestorePending(true);
    if (authLoading) return;
    fetcher
      .get<{ data?: HoldForCheckout }>(
        `/api/public/booking-holds/${encodeURIComponent(holdId)}`,
        { staleTimeMs: 0 },
      )
      .then((res) => {
        if (stale) return;
        const hold = { ...((res.data ?? res) as HoldForCheckout), hold_id: holdId };
        if (hold.hold_status === "consumed" && hold.booking_id) {
          const id = encodeURIComponent(hold.booking_id);
          if (!hold.checkout_resumable) {
            router.replace(`/account-settings/bookings/${id}`);
            return;
          }
          if (!hold.resume) {
            router.replace(`/bookings/${id}/pay`);
            return;
          }
          setHoldGate({ kind: "unpaid", hold, resume: hold.resume });
          return;
        }
        if (!cartReady) {
          updateBookingState((prev) => ({
            ...slotStateFromHold(holdId, hold, prev),
            ...(prev.selectedServices.length === 0 ? cartFromHold(hold) : {}),
          }));
          setHoldPackageId(hold.package_id ?? null);
          if (searchParams.get("step") === "pay") {
            const payIdx = activeStepOrder.indexOf("payment");
            if (payIdx >= 0) setCurrentStepIndex(payIdx);
          }
        }
        settledUrlHoldRef.current = holdId;
        setHoldGate({ kind: "none" });
      })
      .catch((err: { status?: number; code?: string; message?: string }) => {
        if (stale) return;
        if (err?.status === 401 || err?.code === "AUTH_REQUIRED") {
          setHoldGate({ kind: "signin" });
          openAuthGate(() => setHoldReloadKey((k) => k + 1));
        } else if (cartReady) {
          // The payment step already shows expiry with the cart intact.
          setHoldGate({ kind: "none" });
        } else if (err?.status === 404 || err?.status === 410) {
          setHoldGate({ kind: "ended", message: err.message ?? t("checkout.holdInactiveFallback") });
        } else {
          setHoldGate({ kind: "failed" });
        }
      })
      .finally(() => {
        if (!stale) setHoldRestorePending(false);
      });
    return () => {
      stale = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, bookingState.holdId, user?.id, authLoading, holdReloadKey]);

  /** The hold is gone for good: stop reading it from the URL and clear the slot it held. */
  const forgetHold = (holdId: string) => {
    dropHoldFromUrl(holdId);
    updateBookingState({
      holdId: null,
      holdExpiresAt: null,
      selectedTimeSlot: null,
      selectedSlotStart: null,
      selectedSlotEnd: null,
      selectedSlotAvailableStaffIds: null,
      availabilityRefreshToken: Date.now(),
    });
    setHoldGate({ kind: "none" });
  };

  const handleUnpaidReleased = () => {
    if (holdGate.kind !== "unpaid") return;
    const { hold, resume } = holdGate;
    updateBookingState((prev) => ({
      ...slotStateFromHold(hold.hold_id, hold, prev),
      ...cartFromReleasedBooking(hold, resume),
      idempotencyKey:
        typeof crypto !== "undefined" && crypto.randomUUID
          ? crypto.randomUUID()
          : `idemp-${Date.now()}`,
    }));
    setHoldPackageId(hold.package_id ?? null);
    forgetHold(hold.hold_id);
    const idx = activeStepOrder.indexOf(resume.group ? "groupParticipants" : "calendar");
    if (idx >= 0) setCurrentStepIndex(idx);
    setUnpaidLeaveOpen(false);
    toast.success(t("checkout.unpaid.released"));
  };

  const handleHoldEnded = () => {
    const holdId = searchParams.get("hold_id")?.trim() || bookingState.holdId;
    if (holdId) forgetHold(holdId);
    const idx = activeStepOrder.indexOf(
      bookingState.selectedServices.length > 0 ? "calendar" : "services",
    );
    if (idx >= 0) setCurrentStepIndex(idx);
  };

  const handleUnpaidLeave = useCallback(() => {
    if (holdGate.kind !== "unpaid") return;
    clearBookingFlowStorage();
    const id = holdGate.resume.booking_id;
    setUnpaidLeaveOpen(false);
    router.push(`/account-settings/bookings/${encodeURIComponent(id)}`);
  }, [holdGate, router]);

  /**
   * True when the caller may continue. An unpaid booking opens the review and its leave dialog instead.
   * Never releases an active hold: callers do that once the customer has confirmed.
   */
  const guardUnpaidCheckout = useCallback(async (): Promise<boolean> => {
    if (holdGate.kind === "unpaid") {
      setUnpaidLeaveOpen(true);
      return false;
    }
    const id = bookingState.holdId;
    if (!id) return true;
    try {
      const res = await fetcher.get<{ data?: HoldForCheckout }>(
        `/api/public/booking-holds/${encodeURIComponent(id)}`,
        { staleTimeMs: 0 },
      );
      const hold = (res?.data ?? res) as HoldForCheckout;
      if (hold.checkout_resumable && hold.resume) {
        setHoldGate({ kind: "unpaid", hold: { ...hold, hold_id: id }, resume: hold.resume });
        setUnpaidLeaveOpen(true);
        return false;
      }
    } catch {
      // Expired or unreachable: there is no unpaid booking to protect.
    }
    return true;
  }, [holdGate.kind, bookingState.holdId]);

  const handleStartOver = useCallback(async () => {
    const ok = await guardUnpaidCheckout();
    if (!ok) return;
    if (typeof window !== "undefined" && !window.confirm(t("web.book.flow.discardConfirm"))) {
      return;
    }
    const id = bookingState.holdId;
    if (id) await releaseHold(id);
    applyFreshBookingStart();
  }, [applyFreshBookingStart, t, guardUnpaidCheckout, bookingState.holdId]);

  const handleNext = () => {
    if (effectiveStepIndex < effectiveStepOrder.length - 1) {
      setDirection(1);
      const nextStep = effectiveStepOrder[effectiveStepIndex + 1];
      const nextIndex = activeStepOrder.indexOf(nextStep);

      if (
        nextStep === "calendar" &&
        requireAuthBeforeTime &&
        !user &&
        !authLoading
      ) {
        openAuthGate(() => setCurrentStepIndex(nextIndex));
        return;
      }

      const advanceAfterHold = (
        hold: { holdId: string; expiresAt: string | null } | "NEEDS_AUTH" | null,
      ) => {
        if (hold === "NEEDS_AUTH") {
          setIsCreatingHold(false);
          return;
        }
        if (!hold) {
          updateBookingState({
            holdId: null,
            holdExpiresAt: null,
            selectedTimeSlot: null,
            selectedSlotStart: null,
            selectedSlotEnd: null,
            selectedSlotAvailableStaffIds: null,
            availabilityRefreshToken: Date.now(),
          });
          setIsCreatingHold(false);
          return;
        }
        updateBookingState({ holdId: hold.holdId, holdExpiresAt: hold.expiresAt });
        setIsCreatingHold(false);
        if (!user && !authLoading) {
          openAuthGate(() => setCurrentStepIndex(nextIndex));
          return;
        }
        setCurrentStepIndex(nextIndex);
      };

      if (currentStep === "calendar" || currentStep === "resources") {
        setIsCreatingHold(true);
        createHoldForCalendarExit().then((hold) => {
          if (hold === "NEEDS_AUTH") {
            setIsCreatingHold(false);
            openAuthGate(() => {
              setIsCreatingHold(true);
              createHoldForCalendarExit().then(advanceAfterHold);
            });
            return;
          }
          advanceAfterHold(hold);
        });
        return;
      }

      setCurrentStepIndex(nextIndex);
    }
  };

  const handleNextRef = useRef(handleNext);
  handleNextRef.current = handleNext;

  /** Navigate by index into `activeStepOrder` (canonical booking steps only). */
  const navigateToBookingStep = useCallback((stepIndex: number) => {
    setCurrentStepIndex(Math.max(0, Math.min(activeStepOrder.length - 1, stepIndex)));
  }, [activeStepOrder.length]);

  const handleBack = async () => {
    if (holdGate.kind === "unpaid") {
      setUnpaidLeaveOpen(true);
      return;
    }
    if (effectiveStepIndex > 0) {
      setDirection(-1);
      const prevStep = effectiveStepOrder[effectiveStepIndex - 1];
      const prevIndex = activeStepOrder.indexOf(prevStep);
      if (prevStep === "calendar" || prevStep === "resources") {
        const ok = await guardUnpaidCheckout();
        if (!ok) return;
        const id = bookingState.holdId;
        if (id) {
          await releaseHold(id);
          updateBookingState({ holdId: null, holdExpiresAt: null });
        }
      }
      setCurrentStepIndex(prevIndex);
    } else {
      const ok = await guardUnpaidCheckout();
      if (!ok) return;
      const id = bookingState.holdId;
      if (id) await releaseHold(id);
      router.back();
    }
  };

  const updateBookingState = (updates: BookingStateUpdate) => {
    setBookingState((prev) => {
      const patch = typeof updates === "function" ? updates(prev) : updates;
      return { ...prev, ...patch };
    });
  };

  const handleNavigateToServices = useCallback(async () => {
    const ok = await guardUnpaidCheckout();
    if (!ok) return;
    const id = bookingState.holdId;
    if (id) await releaseHold(id);
    updateBookingState({
      holdId: null,
      holdExpiresAt: null,
      selectedTimeSlot: null,
      selectedSlotStart: null,
      selectedSlotEnd: null,
      selectedSlotAvailableStaffIds: null,
      availabilityRefreshToken: Date.now(),
    });
    const idx = activeStepOrder.indexOf("services");
    if (idx >= 0) {
      setDirection(-1);
      setCurrentStepIndex(idx);
    }
  }, [bookingState.holdId, activeStepOrder, guardUnpaidCheckout]);

  useEffect(() => {
    const link = parseBookingDeepLink(searchParams);
    if (!link.slug || link.serviceIds.length === 0) return;
    if (searchParams.get("hold_id")?.trim() || holdRestorePending) return;
    if (bookingState.selectedServices.length > 0) return;
    const fillKey = `${link.slug}:${link.serviceIds.join(",")}:${link.staffId ?? ""}:${link.locationType ?? ""}`;
    if (deepLinkCartFilledRef.current === fillKey) return;
    let cancelled = false;
    (async () => {
      const mode = link.locationType === "at_home" ? "mobile" : "salon";
      const res = await fetcher.get<{
        data?: Array<{
          id: string;
          title?: string;
          duration?: number;
          bufferMinutes?: number;
          buffer_minutes?: number;
          price?: number;
          currency?: string;
          at_home_price_adjustment?: number;
        }>;
      }>(
        `/api/services?type=${mode}&providerSlug=${encodeURIComponent(link.slug)}&serviceId=${encodeURIComponent(link.serviceIds.join(","))}`,
      );
      if (cancelled) return;
      const rows = res.data ?? [];
      const byId = new Map(rows.map((row) => [row.id, row]));
      const staffId = link.anyone || !link.staffId ? "any" : link.staffId;
      const isAtHome = link.locationType === "at_home";
      const built = link.serviceIds.flatMap((id) => {
        const row = byId.get(id);
        if (!row) return [];
        const priced = computeAtHomeLinePrice(
          Number(row.price ?? 0),
          Number(row.at_home_price_adjustment ?? 0),
          isAtHome,
        );
        return [{
          id: row.id,
          title: row.title || "Service",
          duration: Number(row.duration ?? 60),
          bufferMinutes: Number(row.bufferMinutes ?? row.buffer_minutes ?? 0),
          price: priced.displayPrice,
          base_price: priced.basePrice,
          at_home_price_adjustment: priced.adjustmentApplied,
          currency: row.currency || LAST_RESORT_CURRENCY,
          staffId,
          supportsAtSalon: (row as { supports_at_salon?: boolean }).supports_at_salon,
          supportsAtHome: (row as { supports_at_home?: boolean }).supports_at_home,
        }];
      });
      if (built.length === 0) return;
      deepLinkCartFilledRef.current = fillKey;
      updateBookingState({ selectedServices: built, mode: isAtHome ? "mobile" : bookingState.mode || "salon" });
    })().catch(() => {});
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, bookingState.selectedServices.length]);

  useEffect(() => {
    const link = parseBookingDeepLink(searchParams);
    const updates: Partial<BookingState> = {};
    if (link.rescheduleBookingId) {
      updates.rescheduleBookingId = link.rescheduleBookingId;
    }
    if (link.holdId) {
      updates.holdId = link.holdId;
    }
    if (link.locationId && link.locationType !== "at_home") {
      updates.selectedLocationId = link.locationId;
    }
    if (link.locationType === "at_home") {
      updates.mode = "mobile";
    } else if (link.locationType === "at_salon") {
      updates.mode = "salon";
    }
    if (link.promoCode || link.giftCardCode) {
      updates.promotions = {
        ...bookingState.promotions,
        ...(link.promoCode ? { couponCode: link.promoCode } : {}),
        ...(link.giftCardCode ? { giftCardCode: link.giftCardCode } : {}),
      };
    }
    if (Object.keys(updates).length > 0) {
      updateBookingState(updates);
    }
    if (link.step === "pay" && link.holdId) {
      const idx = activeStepOrder.indexOf("payment");
      if (idx >= 0) setCurrentStepIndex(idx);
    } else if (link.step === "calendar") {
      const idx = activeStepOrder.indexOf("calendar");
      if (idx >= 0) setCurrentStepIndex(idx);
    } else if (link.step === "services") {
      const idx = activeStepOrder.indexOf("services");
      if (idx >= 0) setCurrentStepIndex(idx);
    } else if (link.serviceIds.length > 0 && !link.step) {
      if (deepLinkSkipsToCalendar(link)) {
        const idx = activeStepOrder.indexOf("calendar");
        if (idx >= 0) setCurrentStepIndex(idx);
      } else {
        const idx = activeStepOrder.indexOf("services");
        if (idx >= 0) setCurrentStepIndex(idx);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (bookingState.mode !== "mobile" || holdRestorePending) return;
    if (houseCallAddressReady(bookingState.address)) return;
    const venueIdx = activeStepOrder.indexOf("venue");
    if (venueIdx >= 0 && currentStepIndex > venueIdx) setCurrentStepIndex(venueIdx);
  }, [bookingState.mode, bookingState.address, holdRestorePending, currentStepIndex, activeStepOrder]);

  const prevBookingModeRef = useRef(bookingState.mode);
  /** Legacy flow: services precede venue — re-price cart when customer switches salon ↔ house call. */
  useEffect(() => {
    if (prevBookingModeRef.current === bookingState.mode) return;
    prevBookingModeRef.current = bookingState.mode;
    if (bookingState.selectedServices.length === 0) return;
    const slug =
      searchParams.get("slug") ||
      searchParams.get("partnerId") ||
      searchParams.get("provider_id");
    if (!slug) return;

    let cancelled = false;
    (async () => {
      try {
        const res = await fetcher.get<{
          data: Array<{ id: string; price: number; at_home_price_adjustment?: number }>;
        }>(
          `/api/services?type=salon&providerSlug=${encodeURIComponent(slug)}`,
          { timeoutMs: 20000 }
        );
        if (cancelled) return;
        const catalog = (res.data ?? []).map((s) => ({
          id: s.id,
          price: s.price,
          at_home_price_adjustment: s.at_home_price_adjustment,
        }));
        const isAtHome = bookingState.mode === "mobile";
        const repriced = repriceLegacySelectedServices(
          bookingState.selectedServices,
          catalog,
          isAtHome
        );
        const changed = repriced.some(
          (s, i) =>
            s.price !== bookingState.selectedServices[i]?.price ||
            s.at_home_price_adjustment !==
              bookingState.selectedServices[i]?.at_home_price_adjustment
        );
        if (changed) updateBookingState({ selectedServices: repriced });
      } catch {
        // ignore — totals still reconcile at hold/booking time
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookingState.mode]);

  const packageFlowKey = useMemo(() => computeBookingFlowKey(searchParams), [searchParams]);

  useEffect(() => {
    packagePrefillDoneKeyRef.current = null;
    selectedPackageCatalogRef.current = null;
  }, [packageFlowKey]);

  /** `?package=` / `?package_id=` deep link: prefill cart from `service_package_items` (staff defaults to `any`). */
  useEffect(() => {
    const pkgId = searchParams.get("package")?.trim() || searchParams.get("package_id")?.trim();
    const slug = searchParams.get("slug") || searchParams.get("partnerId") || searchParams.get("provider_id");
    // Direct service/product links take precedence — do not replace cart with full package bundle.
    if (serviceDirect || productDirect) return;
    if (!pkgId || !slug || bookingState.selectedServices.length > 0) return;

    const dedupeKey = `${packageFlowKey}|pkg:${pkgId}`;
    if (packagePrefillDoneKeyRef.current === dedupeKey) return;

    let cancelled = false;
    (async () => {
      try {
        const [pkgRes, svcRes, prodRes] = await Promise.all([
          fetcher.get<unknown>(`/api/public/providers/${encodeURIComponent(slug)}/packages`),
          fetcher.get<{ data?: { categories?: Array<{ services?: unknown[] }> } }>(
            `/api/public/providers/${encodeURIComponent(slug)}/services`,
            { timeoutMs: 20000 }
          ),
          fetcher.get<unknown>(`/api/public/providers/${encodeURIComponent(slug)}/products`).catch(() => null),
        ]);
        if (cancelled) return;
        const rawPkg = (pkgRes as { data?: unknown }).data ?? pkgRes;
        const list = Array.isArray(rawPkg) ? rawPkg : [];
        type Pkg = {
          id: string;
          name?: string;
          title?: string;
          price?: number;
          discount_percentage?: number;
          services?: Array<{ id: string; type?: string }>;
          items?: Array<{ id: string; type?: string; quantity?: number; product_variant_id?: string | null }>;
        };
        const pkg = (list as Pkg[]).find((p) => p.id === pkgId);
        if (!pkg) return;

        const svcPayload = (svcRes as { data?: { categories?: Array<{ services?: ProviderServiceLike[] }> } }).data ?? svcRes;
        const categories =
          svcPayload && typeof svcPayload === "object" && "categories" in svcPayload
            ? (svcPayload as { categories?: Array<{ services?: ProviderServiceLike[] }> }).categories
            : undefined;
        const flat = flattenProviderServicesToMenu(categories);
        const lines =
          pkg.services && pkg.services.length > 0
            ? pkg.services
            : (pkg.items ?? []).filter((x) => !x.type || x.type === "service");
        const ids = lines.map((l) => l.id).filter(Boolean) as string[];
        const resolved = resolvePackageOfferingsFromFlatMenu(
          ids,
          flat,
          LAST_RESORT_CURRENCY,
          "strict"
        );
        if (!resolved?.length) return;

        const isAtHome = bookingState.mode === "mobile";
        const built = resolved.map((r) => {
          let menuParent: (ProviderServiceLike & { at_home_price_adjustment?: number }) | undefined;
          let catalogBase = r.price;
          let adj = 0;
          for (const svc of flat) {
            if (svc.id === r.offeringId) {
              menuParent = svc as ProviderServiceLike & { at_home_price_adjustment?: number };
              catalogBase = Number(svc.price ?? r.price);
              adj = Number((svc as { at_home_price_adjustment?: number }).at_home_price_adjustment ?? 0);
              break;
            }
            const variant = svc.variants?.find((v) => v.id === r.offeringId);
            if (variant) {
              menuParent = svc as ProviderServiceLike & { at_home_price_adjustment?: number };
              catalogBase = Number(variant.price ?? r.price);
              adj = Number((svc as { at_home_price_adjustment?: number }).at_home_price_adjustment ?? 0);
              break;
            }
          }
          void menuParent;
          const priced = computeAtHomeLinePrice(catalogBase, adj, isAtHome);
          return {
            id: r.offeringId,
            title: r.title,
            duration: r.duration_minutes,
            bufferMinutes: r.buffer_minutes,
            price: priced.displayPrice,
            base_price: priced.basePrice,
            at_home_price_adjustment: priced.adjustmentApplied,
            currency: r.currency,
            staffId: "any",
          };
        });
        const servicesTotal = built.reduce((sum, s) => addMoney(sum, s.price), 0);
        const discount =
          typeof pkg.price === "number" && pkg.price < servicesTotal
            ? subtractMoney(servicesTotal, pkg.price)
            : pkg.discount_percentage
              ? percentOf(servicesTotal, pkg.discount_percentage, built[0]?.currency ?? LAST_RESORT_CURRENCY)
              : 0;

        const rawProd = prodRes ? ((prodRes as { data?: unknown }).data ?? prodRes) : [];
        const prodList = Array.isArray(rawProd) ? rawProd : [];
        const selectedProducts = buildRetailCartRowsFromPublicPackage(
          pkg as { items?: Array<{ type?: string; id?: string; quantity?: number }> },
          prodList as PublicProductCatalogRow[],
          built[0]?.currency ?? LAST_RESORT_CURRENCY
        );

        packagePrefillDoneKeyRef.current = dedupeKey;
        selectedPackageCatalogRef.current = {
          id: pkg.id,
          shape: { items: pkg.items, services: pkg.services },
        };
        updateBookingState({
          selectedServices: built,
          selectedProducts,
          selectedPackage: {
            id: pkg.id,
            title: pkg.title || pkg.name || "Package",
            price: pkg.price ?? Math.max(0, subtractMoney(servicesTotal, discount)),
            discount,
          },
        });
      } catch {
        // ignore — customer can still select services manually
      }
    })();
    return () => {
      cancelled = true;
    };
     
  }, [packageFlowKey, searchParams, bookingState.selectedServices.length, serviceDirect, productDirect]);

  /** Apply `?package=` (or the restored hold's package) when selected services match the package definition. */
  useEffect(() => {
    const pkgId =
      searchParams.get("package")?.trim() || searchParams.get("package_id")?.trim() || holdPackageId;
    const slug = searchParams.get("slug") || searchParams.get("partnerId") || searchParams.get("provider_id");
    if (!pkgId || !slug || bookingState.selectedServices.length === 0) return;
    if (bookingState.selectedPackage?.id === pkgId) return;

    let cancelled = false;
    (async () => {
      try {
        const res = await fetcher.get<{ data?: unknown } | unknown[]>(
          `/api/public/providers/${encodeURIComponent(slug)}/packages`
        );
        const raw = (res as { data?: unknown }).data ?? res;
        const list = Array.isArray(raw) ? raw : [];
        type Pkg = {
          id: string;
          name?: string;
          title?: string;
          price?: number;
          discount_percentage?: number;
          services?: Array<{ id: string }>;
          items?: Array<{ id?: string; type?: string; quantity?: number; product_variant_id?: string | null }>;
        };
        const pkg = (list as Pkg[]).find((p) => p.id === pkgId);
        if (!pkg || cancelled) return;
        if (
          !cartMatchesPublicCatalogPackage(
            bookingState.selectedServices.map((s) => s.id),
            bookingState.selectedProducts,
            pkg as { items?: Array<{ type?: string; id?: string; quantity?: number }>; services?: Array<{ id: string }> }
          )
        ) {
          return;
        }
        const servicesTotal = bookingState.selectedServices.reduce((sum, s) => addMoney(sum, s.price), 0);
        const discount =
          typeof pkg.price === "number" && pkg.price < servicesTotal
            ? subtractMoney(servicesTotal, pkg.price)
            : pkg.discount_percentage
              ? percentOf(servicesTotal, pkg.discount_percentage, bookingState.selectedServices[0]?.currency ?? LAST_RESORT_CURRENCY)
              : 0;
        selectedPackageCatalogRef.current = {
          id: pkg.id,
          shape: { items: pkg.items, services: pkg.services },
        };
        updateBookingState({
          selectedPackage: {
            id: pkg.id,
            title: pkg.title || pkg.name || "Package",
            price: pkg.price ?? Math.max(0, subtractMoney(servicesTotal, discount)),
            discount,
          },
        });
      } catch {
        // ignore
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [searchParams, holdPackageId, bookingState.selectedServices, bookingState.selectedProducts, bookingState.selectedPackage?.id]);

  /** Drop stale package context when the customer changes services/products after package prefill. */
  useEffect(() => {
    const pkg = bookingState.selectedPackage;
    if (!pkg?.id) return;

    const cached = selectedPackageCatalogRef.current;
    if (cached?.id === pkg.id) {
      const stillMatches = cartMatchesPublicCatalogPackage(
        bookingState.selectedServices.map((s) => s.id),
        bookingState.selectedProducts,
        cached.shape
      );
      if (!stillMatches) {
        selectedPackageCatalogRef.current = null;
        updateBookingState({ selectedPackage: undefined, customerPackageEntitlementId: null });
      }
      return;
    }

    const slug = searchParams.get("slug") || searchParams.get("partnerId") || searchParams.get("provider_id");
    if (!slug) return;

    let cancelled = false;
    (async () => {
      try {
        const res = await fetcher.get<{ data?: unknown } | unknown[]>(
          `/api/public/providers/${encodeURIComponent(slug)}/packages`
        );
        if (cancelled) return;
        const raw = (res as { data?: unknown }).data ?? res;
        const list = Array.isArray(raw) ? raw : [];
        type Pkg = {
          id: string;
          services?: Array<{ id: string }>;
          items?: Array<{ id?: string; type?: string; quantity?: number; product_variant_id?: string | null }>;
        };
        const live = (list as Pkg[]).find((p) => p.id === pkg.id);
        if (!live) {
          selectedPackageCatalogRef.current = null;
          updateBookingState({ selectedPackage: undefined, customerPackageEntitlementId: null });
          return;
        }
        const shape = { items: live.items, services: live.services };
        selectedPackageCatalogRef.current = { id: live.id, shape };
        if (
          !cartMatchesPublicCatalogPackage(
            bookingState.selectedServices.map((s) => s.id),
            bookingState.selectedProducts,
            shape
          )
        ) {
          selectedPackageCatalogRef.current = null;
          updateBookingState({ selectedPackage: undefined, customerPackageEntitlementId: null });
        }
      } catch {
        // Keep the last known state; server validation remains authoritative.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bookingState.selectedPackage?.id, bookingState.selectedServices, bookingState.selectedProducts, searchParams]);

  // Note: the packages step has been removed. Package deep-links (`?package=...`)
  // populate `bookingState.selectedPackage` via prefill above; users who want
  // to apply a package without a deep link do so on the payment step picker.

  const canProceed = () => {
    switch (currentStep) {
      case "services":
        // Must have at least one service selected
        if (bookingState.selectedServices.length === 0) return false;
        // Every service must have a staff member assigned
        // This is required because availability is staff-specific
        const allServicesHaveStaff = bookingState.selectedServices.every(
          (service) => service.staffId && service.staffId.trim() !== ""
        );
        if (!allServicesHaveStaff) return false;
        return true;
      case "groupParticipants":
        // If group booking is enabled, must have at least one participant with services
        if (bookingState.isGroupBooking) {
          return bookingState.groupParticipants && 
                 bookingState.groupParticipants.length > 0 &&
                 bookingState.groupParticipants.some(p => p.serviceIds.length > 0);
        }
        return true; // Skip if not group booking
      case "venue":
        if (bookingState.mode === null) return false;
        if (bookingState.mode === "salon") {
          if (providerVenue.loaded && !bookingState.selectedLocationId) {
            return false;
          }
          return true;
        }
        // For mobile, require validated address (coordinates + structured line from /api/location/validate)
        if (bookingState.address === null) return false;
        return (
          bookingState.address.coordinates != null &&
          Boolean(bookingState.address.structuredAddress?.line1?.trim()) &&
          typeof bookingState.address.travelFee === "number"
        );
      case "calendar":
        return bookingState.selectedDate !== null && bookingState.selectedTimeSlot !== null;
      case "resources":
        if (hasResourcesStep === null) return false;
        if (hasResourcesStep === false) return true;
        return resourcesStepComplete;
      case "promotions":
        return true; // Optional step
      case "yourInfo": {
        const c = bookingState.clientInfo;
        if (!c) return false;
        return (
          c.firstName.trim() !== "" &&
          c.lastName.trim() !== "" &&
          BOOKING_CLIENT_EMAIL_REGEX.test(c.email.trim()) &&
          isCompleteE164(c.phone)
        );
      }
      case "forms": {
        // B11: gate on required provider-form fields and required booking
        // custom fields. StepForms reports counts via onLoaded; the deeper
        // definitions live in that component, so here we only enforce a
        // shallow check: if we know there's nothing to collect
        // (`hasFormsStep === false`) the step should already be out of the
        // order; if we haven't finished loading yet, don't let the user
        // advance past a screen they haven't seen.
        if (hasFormsStep === null) return false;
        if (hasFormsStep === false) return true;
        return formsStepComplete;
      }
      case "payment":
        return bookingState.paymentMethod !== undefined;
      default:
        return false;
    }
  };

  const getStepTitle = () => {
    switch (currentStep) {
      case "services":
        return t("booking.selectService");
      case "groupParticipants":
        return t("web.booking.steps.groupParticipants.title");
      case "venue":
        return t("web.book.engine.whereAppointment");
      case "calendar":
        return t("web.book.engine.chooseDateTime");
      case "resources":
        return t("web.booking.resources.stepTitle");
      case "promotions":
        return t("web.booking.steps.promotions.title");
      case "yourInfo":
        return t("web.book.engine.yourDetails");
      case "forms":
        return t("web.book.engine.additionalDetails");
      case "payment":
        return t("booking.reviewAndPay");
      default:
        return t("booking.bookAppointment");
    }
  };

  if (providerGate === "not_found") {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center p-6">
        <div className="max-w-md text-center space-y-4">
          <h1 className="text-xl font-semibold">{t("web.book.providerClient.providerNotFound")}</h1>
          <Button asChild variant="outline">
            <Link href="/search">{t("web.book.providerClient.findAnotherProvider")}</Link>
          </Button>
        </div>
      </div>
    );
  }

  if (providerGate === "disabled") {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center p-6">
        <div className="max-w-md text-center space-y-4">
          <h1 className="text-xl font-semibold">{t("web.book.providerClient.onlineBookingUnavailable")}</h1>
          <p className="text-muted-foreground">{t("web.book.providerClient.onlineBookingDisabledGeneric")}</p>
          <Button asChild variant="outline">
            <Link href="/search">{t("web.book.providerClient.findAnotherProvider")}</Link>
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div
      className="min-h-screen bg-white flex flex-col safe-area-inset"
      data-testid="booking-flow"
    >
      {/* Header */}
      <header className="sticky top-0 z-50 bg-white border-b border-gray-200 safe-area-top">
        <div className="flex items-center justify-between px-4 py-3 h-14">
          <button
            onClick={handleBack}
            className="p-2 -ms-2 rounded-full hover:bg-gray-100 transition-colors touch-target"
            aria-label={t("web.book.continue.goBack")}
          >
            <ChevronLeft className="w-6 h-6" />
          </button>
          <h1 className="text-lg font-semibold text-gray-900">{getStepTitle()}</h1>
          <button
            onClick={async () => {
              const ok = await guardUnpaidCheckout();
              if (!ok) return;
              if (
                typeof window !== "undefined" &&
                !window.confirm(t("web.book.flow.discardConfirm"))
              ) {
                return;
              }
              const id = bookingState.holdId;
              if (id) await releaseHold(id);
              clearBookingFlowStorage();
              router.push("/");
            }}
            className="p-2 -me-2 rounded-full hover:bg-gray-100 transition-colors touch-target"
            aria-label={t("common.close")}
          >
            <X className="w-6 h-6" />
          </button>
        </div>
        
        {/* Progress Indicator */}
        <div className="px-4 pb-3">
          <div className="flex items-center gap-2">
            {BOOKING_JOURNEY_BUCKETS.map((bucket) => {
              const inFlow = journeyBucketsInFlow.includes(bucket);
              const bucketIdx = BOOKING_JOURNEY_BUCKETS.indexOf(bucket);
              const isCompleted = inFlow && bucketIdx < currentBucketIndex;
              const isCurrent = bucket === currentJourneyBucket;
              return (
                <div
                  key={bucket}
                  className={`flex-1 h-1.5 rounded-full transition-colors ${
                    !inFlow
                      ? "bg-gray-100"
                      : isCompleted || isCurrent
                        ? "bg-primary"
                        : "bg-gray-200"
                  }`}
                  aria-label={`${t(journeyBucketLabelKey(bucket))}${isCurrent ? " (current)" : ""}`}
                  aria-current={isCurrent ? "step" : undefined}
                  title={t(journeyBucketLabelKey(bucket))}
                />
              );
            })}
          </div>
          <div className="text-xs text-gray-500 mt-1 text-center">
            {t("web.booking.journey.stepOf", {
              current: journeyStepCurrent,
              total: journeyStepTotal,
            })}
            {" · "}
            {t(journeyBucketLabelKey(currentJourneyBucket))}
          </div>
          <div className="flex justify-center mt-2">
            <button
              type="button"
              onClick={handleStartOver}
              className="text-xs font-medium text-gray-500 hover:text-gray-800 underline underline-offset-2 decoration-gray-400 hover:decoration-gray-700"
            >
              {t("checkout.startOver")}
            </button>
          </div>
        </div>
      </header>

      {/* Step Content — min-h-0 so flex child can shrink; inner scroll; pb reserves space for fixed BookingActionBar */}
      <main className="flex-1 min-h-0 overflow-hidden relative">
        <AnimatePresence initial={false} custom={direction}>
          <motion.div
            key={currentStep}
            custom={direction}
            variants={slideVariants}
            initial="enter"
            animate="center"
            exit="exit"
            transition={{
              x: { type: "spring", stiffness: 300, damping: 30 },
              opacity: { duration: 0.2 },
            }}
            className="absolute inset-0 overflow-y-auto overflow-x-hidden overscroll-y-contain"
            style={{
              // Fallback padding matches the old constants until the
              // ResizeObserver publishes a measured height (first frame).
              // `+ 1.5rem` gives the last field a little breathing room
              // above the action bar; env(safe-area-inset-bottom) is
              // already part of the action bar's own padding.
              paddingBottom:
                "calc(var(--booking-action-bar-h, 14rem) + 1.5rem)",
            }}
          >
            <div className="min-h-full">
              {holdGate.kind === "unpaid" ? (
                <UnpaidCheckoutReview
                  hold={holdGate.hold}
                  resume={holdGate.resume}
                  openHostedCheckout={openHostedCheckout}
                  onReleased={handleUnpaidReleased}
                  onLeave={handleUnpaidLeave}
                  leaveOpen={unpaidLeaveOpen}
                  setLeaveOpen={setUnpaidLeaveOpen}
                />
              ) : holdGate.kind === "loading" ? (
                <div
                  role="status"
                  className="flex min-h-[40vh] items-center justify-center p-8 text-gray-500"
                >
                  {t("checkout.cancelledLoading")}
                </div>
              ) : holdGate.kind === "signin" ? (
                <div className="mx-auto max-w-md space-y-4 p-8 text-center">
                  <p className="text-gray-700">{t("web.booking.stepPayment.signInToComplete")}</p>
                  <Button
                    type="button"
                    onClick={() => openAuthGate(() => setHoldReloadKey((k) => k + 1))}
                  >
                    {t("booking.signInToContinue")}
                  </Button>
                </div>
              ) : holdGate.kind === "ended" ? (
                <div className="mx-auto max-w-md space-y-4 p-8 text-center">
                  <p className="text-gray-700">{holdGate.message}</p>
                  <Button type="button" onClick={handleHoldEnded}>
                    {t("web.booking.stepPayment.backToCalendar")}
                  </Button>
                </div>
              ) : holdGate.kind === "failed" ? (
                <div className="mx-auto max-w-md space-y-4 p-8 text-center">
                  <p className="text-gray-700">{t("common.error")}</p>
                  <Button type="button" onClick={() => setHoldReloadKey((k) => k + 1)}>
                    {t("common.retry")}
                  </Button>
                </div>
              ) : null}
              {holdGate.kind === "none" && currentStep === "services" ? (
                <StepServiceSelection
                  bookingState={bookingState}
                  updateBookingState={updateBookingState}
                  onNext={handleNext}
                  providerSlug={searchParams.get("slug") || searchParams.get("partnerId") || searchParams.get("provider_id") || ""}
                />
              ) : holdGate.kind === "none" && currentStep === "groupParticipants" ? (
                <StepGroupParticipants
                  bookingState={bookingState}
                  updateBookingState={updateBookingState}
                  onNext={handleNext}
                  providerSlug={searchParams.get("slug") || searchParams.get("partnerId") || searchParams.get("provider_id") || ""}
                  maxGroupSize={10} // Will be fetched from API in the component
                  availableServices={bookingState.selectedServices.map(s => ({
                    id: s.id,
                    title: s.title,
                    price: s.price,
                    duration: s.duration,
                  }))}
                />
              ) : holdGate.kind === "none" && currentStep === "venue" ? (
                <StepVenueChoice
                  bookingState={bookingState}
                  updateBookingState={updateBookingState}
                  onNext={handleNext}
                  onRequireAuth={() => {
                    openAuthGate(() => {
                      /* stay on venue; retry after sign-in */
                    });
                  }}
                  providerSlug={searchParams.get("slug") || searchParams.get("partnerId") || searchParams.get("provider_id") || ""}
                  providerVenue={providerVenue}
                />
              ) : holdGate.kind === "none" && currentStep === "calendar" ? (
                <StepCalendar
                  bookingState={bookingState}
                  updateBookingState={updateBookingState}
                  onNext={handleNext}
                  providerSlug={searchParams.get("slug") || searchParams.get("partnerId") || searchParams.get("provider_id") || ""}
                  maxAdvanceDays={maxAdvanceDays}
                  allowOnlineWaitlist={
                    providerContext.onlineBookingSettings?.allow_online_waitlist !==
                    false
                  }
                />
              ) : holdGate.kind === "none" && currentStep === "resources" ? (
                <StepResources
                  bookingState={bookingState}
                  updateBookingState={updateBookingState}
                  providerSlug={
                    searchParams.get("slug") ||
                    searchParams.get("partnerId") ||
                    searchParams.get("provider_id") ||
                    ""
                  }
                  onResourcesReadyChange={setResourcesStepComplete}
                  onAutoSkip={() => handleNextRef.current?.()}
                />
              ) : holdGate.kind === "none" && currentStep === "promotions" ? (
                <StepPromotions
                  bookingState={bookingState}
                  updateBookingState={updateBookingState}
                  onNext={handleNext}
                />
              ) : holdGate.kind === "none" && currentStep === "yourInfo" ? (
                <StepYourInfo
                  bookingState={bookingState}
                  updateBookingState={updateBookingState}
                  onNext={handleNext}
                />
              ) : holdGate.kind === "none" && currentStep === "forms" ? (
                <StepForms
                  bookingState={bookingState}
                  updateBookingState={updateBookingState}
                  onNext={handleNext}
                  onLoaded={({
                    providerFormsCount,
                    customFieldDefinitionsCount,
                  }) => {
                    setHasFormsStep(
                      providerFormsCount > 0 ||
                        customFieldDefinitionsCount > 0,
                    );
                  }}
                  onCompletionChange={setFormsStepComplete}
                />
              ) : holdGate.kind === "none" && currentStep === "payment" ? (
                <StepPayment
                  bookingState={bookingState}
                  providerBusinessName={providerContext.provider?.business_name}
                  updateBookingState={updateBookingState}
                  onRequireAuth={() => {
                    if (bookingState.holdId) {
                      openAuthGate(() => {
                        /* user stays on payment; retry after auth */
                      });
                    } else {
                      openAuthGate(() => setCurrentStepIndex(activeStepOrder.indexOf("payment")));
                    }
                  }}
                  onUnpaidResume={(hold, resume) => {
                    setHoldGate({ kind: "unpaid", hold, resume });
                  }}
                  onNavigateToStep={async (step) => {
                    const ok = await guardUnpaidCheckout();
                    if (!ok) return;
                    if (step === "calendar") {
                      const id = bookingState.holdId;
                      if (id) await releaseHold(id);
                      updateBookingState({
                        holdId: null,
                        holdExpiresAt: null,
                        selectedTimeSlot: null,
                        selectedSlotStart: null,
                        selectedSlotEnd: null,
                        selectedSlotAvailableStaffIds: null,
                        availabilityRefreshToken: Date.now(),
                      });
                    }
                    const idx = activeStepOrder.indexOf(step);
                    if (idx >= 0) setCurrentStepIndex(idx);
                  }}
                />
              ) : holdGate.kind === "none" ? (
                <div className="p-8 text-center text-gray-500">
                  Unknown step: {currentStep}
                </div>
              ) : null}
            </div>
          </motion.div>
        </AnimatePresence>
      </main>

      {/* Sticky Action Bar — ref is forwarded to the root motion.div
          inside the component so ResizeObserver can publish its
          measured height to `--booking-action-bar-h` (see effect
          above). */}
      {holdGate.kind === "none" ? (
        <BookingActionBar
          ref={actionBarRef}
          bookingState={bookingState}
          currentStep={currentStep}
          canProceed={(canProceed() ?? false) && !isCreatingHold}
          onNext={handleNext}
          onBack={handleBack}
          onNavigateToServices={() => void handleNavigateToServices()}
        />
      ) : null}

      {isBookingEmbedEnabled(searchParams) ? (
        <BookingEmbedBridge active />
      ) : null}

      {gateOpen ? (
        <BeautonomiGateModal
          holdId={bookingState.holdId}
          holdExpiresAt={bookingState.holdExpiresAt}
          open={gateOpen}
          onClose={() => setGateOpen(false)}
          redirectUrl={(() => {
            const p = new URLSearchParams(
              typeof window !== "undefined" ? window.location.search : searchParams.toString(),
            );
            p.delete("auth_return");
            if (!p.get("step")) p.set("step", "yourInfo");
            const q = p.toString();
            return q ? `${pathname}?${q}` : pathname;
          })()}
          onAuthComplete={() => {
            setGateOpen(false);
            pendingAfterGateRef.current?.();
            pendingAfterGateRef.current = null;
          }}
        />
      ) : null}
    </div>
  );
}
