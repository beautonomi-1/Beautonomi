"use client";

import { useState, useEffect, useRef, useMemo, useLayoutEffect, useCallback } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { Plus, Check, Clock, ChevronLeft, ChevronRight, Loader2, Search } from "lucide-react";
import { BookingState, BookingStateUpdate } from "../booking-flow";
import {
  fetcher,
  FetchError,
  isTransientNetworkFetchError,
  DEFAULT_FETCH_TIMEOUT_MS,
} from "@/lib/http/fetcher";
import { toast } from "sonner";
import { formatCurrency, cn } from "@/lib/utils";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { useTranslation } from "@beautonomi/i18n";
import { useLocale } from "@/components/i18n/LocaleProvider";
import { translatePublicCategory } from "@/lib/i18n/translate-public-category";
import { catalogHasAnyAtHomePriceAdjustment } from "@beautonomi/utils";
import {
  HouseCallAtHomePricesBanner,
  HouseCallServicePriceLabel,
} from "@/components/booking/HouseCallPricingNotes";
import {
  applyLegacyAtHomeToSelectedLine,
  repriceLegacySelectedServices,
  type LegacySelectedServiceLine,
} from "../../lib/legacy-at-home-pricing";
import ServiceAddons from "./service-addons-inline";
import BookingProducts from "./booking-products";

/** Initial chunk size for long lists; deep links expand until the target row is mounted. */
const SERVICE_PAGE_SIZE = 32;
/** Show service search once a category has at least this many offerings. */
const MANY_SERVICES_IN_CATEGORY = 12;
/** Show category filter when the provider has this many categories. */
const MANY_CATEGORIES = 10;

interface StepServiceSelectionProps {
  bookingState: BookingState;
  updateBookingState: (updates: BookingStateUpdate) => void;
  onNext: () => void;
  providerSlug: string;
}

interface Service {
  id: string;
  title: string;
  description?: string;
  duration: number;
  bufferMinutes?: number;
  price: number;
  at_home_price_adjustment?: number;
  currency: string;
  category: string;
  hasAddons: boolean;
  hasVariants?: boolean;
  supports_at_salon?: boolean;
  supports_at_home?: boolean;
}

function legacyIsAtHome(mode: BookingState["mode"]): boolean {
  return mode === "mobile";
}

function buildLegacyCartLine(
  partial: Omit<LegacySelectedServiceLine, "price" | "base_price" | "at_home_price_adjustment"> & {
    catalogBasePrice: number;
    atHomeAdjustment: number;
    isAtHome: boolean;
  }
): LegacySelectedServiceLine {
  return applyLegacyAtHomeToSelectedLine(
    {
      ...partial,
      price: partial.catalogBasePrice,
    },
    partial.catalogBasePrice,
    partial.atHomeAdjustment,
    partial.isAtHome
  );
}

function getUrlOfferingId(): string | null {
  if (typeof window === "undefined") return null;
  const urlParams = new URLSearchParams(window.location.search);
  const fromList = urlParams
    .get("services")
    ?.split(",")
    .map((s) => s.trim())
    .filter(Boolean)[0];
  const id = (
    urlParams.get("serviceId") ||
    urlParams.get("service") ||
    fromList ||
    ""
  ).trim();
  return id || null;
}

function cartContainsOffering(
  selected: LegacySelectedServiceLine[],
  offeringId: string
): boolean {
  return selected.some(
    (s) => s.id === offeringId || s.baseServiceId === offeringId
  );
}

function servicesCatalogType(mode: BookingState["mode"]): "salon" | "mobile" {
  return mode === "mobile" ? "mobile" : "salon";
}

interface Staff {
  id: string;
  name: string;
  role: string;
  avatar_url?: string;
  rating?: number;
  mobileReady: boolean;
}

export default function StepServiceSelection({
  bookingState,
  updateBookingState,
  onNext: _onNext,
  providerSlug,
}: StepServiceSelectionProps) {
  const [services, setServices] = useState<Service[]>([]);
  const [staff, setStaff] = useState<Staff[]>([]);
  const [categories, setCategories] = useState<string[]>([]);
  const [activeCategory, setActiveCategory] = useState<string | null>(null);
  const [expandedService, setExpandedService] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [serviceVariants, setServiceVariants] = useState<Record<string, any[]>>({});
  const [loadingVariants, setLoadingVariants] = useState<Record<string, boolean>>({});
  const [groupBookingSettings, setGroupBookingSettings] = useState<{
    enabled: boolean;
    maxGroupSize: number;
    excludedServices: string[];
  } | null>(null);
  const staffScrollRef = useRef<HTMLDivElement>(null);
  const categoryScrollRef = useRef<HTMLDivElement>(null);
  const categoryBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const serviceCardRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const lastScrolledFocusBaseIdRef = useRef<string | null>(null);
  const { t } = useTranslation();
  const { language } = useLocale();
  const hasLoadedRef = useRef(false);
  const lastProviderSlugRef = useRef<string | null>(null);
  const lastModeRef = useRef<BookingState["mode"] | null>(null);
  /** User cleared the deep-link offering; do not re-apply ?service= preselect. */
  const urlPreselectDismissedRef = useRef(false);
  const lastUrlOfferingIdRef = useRef<string | null>(null);

  const filteredStaff = useMemo(
    () =>
      bookingState.mode === "mobile"
        ? staff.filter((s) => s.mobileReady)
        : staff,
    [staff, bookingState.mode]
  );

  const [serviceSearchQuery, setServiceSearchQuery] = useState("");
  const [categorySearchQuery, setCategorySearchQuery] = useState("");
  const [visibleServiceCount, setVisibleServiceCount] = useState(SERVICE_PAGE_SIZE);
  /** Base offering id (parent row) to scroll into view + highlight after deep link */
  const [scrollFocusBaseServiceId, setScrollFocusBaseServiceId] = useState<string | null>(null);

  const requestScrollToBaseService = useCallback((baseId: string | null) => {
    if (baseId) {
      lastScrolledFocusBaseIdRef.current = null;
      setScrollFocusBaseServiceId(baseId);
    }
  }, []);

  useEffect(() => {
    // Only load if providerSlug changed or salon↔mobile catalog type changed (not null→salon bootstrap).
    const providerChanged = providerSlug !== lastProviderSlugRef.current;
    const catalogModeChanged =
      servicesCatalogType(bookingState.mode) !==
      servicesCatalogType(lastModeRef.current);

    if (!providerSlug?.trim()) {
      setIsLoading(false);
      return;
    }

    if (
      providerChanged ||
      (catalogModeChanged && hasLoadedRef.current) ||
      !hasLoadedRef.current
    ) {
      hasLoadedRef.current = true;
      lastProviderSlugRef.current = providerSlug;
      lastModeRef.current = bookingState.mode;

      loadServices();
      loadStaff();
      loadGroupBookingSettings();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providerSlug, bookingState.mode]);

  useEffect(() => {
    if (!providerSlug || !hasLoadedRef.current) return;
    void loadStaff();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookingState.selectedLocationId]);

  const selectedOfferingKey = bookingState.selectedServices.map((s) => s.id).join(",");
  useEffect(() => {
    if (!providerSlug || !hasLoadedRef.current) return;
    void loadStaff();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedOfferingKey]);

  // Ensure all selected services have staff assigned (auto-assign if missing)
  // Also re-assign staff when mode changes (e.g., mobile requires mobile-ready staff)
  useEffect(() => {
    if (staff.length === 0 || bookingState.selectedServices.length === 0) return;
    
    // Check if any service has staff that's no longer available for current mode
    const servicesNeedingStaff = bookingState.selectedServices.filter((service) => {
      if (!service.staffId || service.staffId.trim() === "") return true;
      // Check if assigned staff is still available for current mode
      const assignedStaff = staff.find((s) => s.id === service.staffId);
      if (!assignedStaff) return true; // Staff no longer exists
      if (bookingState.mode === "mobile" && !assignedStaff.mobileReady) return true; // Not mobile-ready
      return false;
    });
    
    if (servicesNeedingStaff.length > 0) {
      // Auto-assign first available staff; fall back to "any" when provider has no staff
      const defaultStaff = filteredStaff.length > 0 ? filteredStaff[0] : null;
      const defaultStaffId = defaultStaff?.id ?? "any";
      const mode = bookingState.mode;
      updateBookingState((prev) => ({
        selectedServices: prev.selectedServices.map((service) => {
          const needsStaff = !service.staffId || service.staffId.trim() === "";
          const assignedStaff = staff.find((s) => s.id === service.staffId);
          const isInvalidStaff =
            service.staffId !== "any" &&
            (!assignedStaff ||
              (mode === "mobile" && assignedStaff && !assignedStaff.mobileReady));

          if (needsStaff || isInvalidStaff) {
            return {
              ...service,
              staffId: defaultStaffId,
              staffName: defaultStaff?.name,
            };
          }
          return service;
        }),
      }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [staff.length, bookingState.selectedServices.length, bookingState.mode]);

  const loadGroupBookingSettings = async () => {
    if (!providerSlug) return;
    
    try {
      const response = await fetcher.get<{
        data: {
          enabled: boolean;
          maxGroupSize: number;
          excludedServices: string[];
        };
      }>(`/api/public/providers/${encodeURIComponent(providerSlug)}/group-booking-settings`);
      setGroupBookingSettings(response.data);
    } catch {
      // If endpoint doesn't exist or fails, group booking is not available
      setGroupBookingSettings({ enabled: false, maxGroupSize: 10, excludedServices: [] });
    }
  };

  // Pre-select from ?serviceId= or ?service= (variant id must resolve after variants load)
  useEffect(() => {
    if (typeof window === "undefined" || services.length === 0) return;

    const offeringId = getUrlOfferingId();
    if (!offeringId) {
      lastUrlOfferingIdRef.current = null;
      return;
    }
    if (offeringId !== lastUrlOfferingIdRef.current) {
      lastUrlOfferingIdRef.current = offeringId;
      urlPreselectDismissedRef.current = false;
    }
    if (urlPreselectDismissedRef.current) return;

    const defaultStaff = filteredStaff.length > 0 ? filteredStaff[0] : null;
    const defaultStaffId = defaultStaff?.id ?? "any";
    const isAtHome = legacyIsAtHome(bookingState.mode);

    const baseRow = services.find((s) => s.id === offeringId);
    if (baseRow) {
      const line = buildLegacyCartLine({
        id: baseRow.id,
        title: baseRow.title,
        duration: baseRow.duration,
        bufferMinutes: baseRow.bufferMinutes ?? 0,
        currency: baseRow.currency,
        staffId: defaultStaffId,
        staffName: defaultStaff?.name,
        catalogBasePrice: baseRow.price,
        atHomeAdjustment: Number(baseRow.at_home_price_adjustment ?? 0),
        isAtHome,
      });
      const alreadyInCart = cartContainsOffering(
        bookingState.selectedServices,
        offeringId
      );
      let applied = false;
      updateBookingState((prev) => {
        if (cartContainsOffering(prev.selectedServices, offeringId)) return {};
        applied = true;
        return { selectedServices: [...prev.selectedServices, line] };
      });
      if (applied || alreadyInCart) {
        setActiveCategory(baseRow.category);
        requestScrollToBaseService(baseRow.id);
        if (baseRow.hasAddons || defaultStaff) setExpandedService(baseRow.id);
        if (baseRow.hasVariants) loadVariants(baseRow.id);
      }
      return;
    }

    let parentWithVariant: Service | null = null;
    for (const s of services) {
      if (!s.hasVariants) continue;
      const vars = serviceVariants[s.id];
      if (Array.isArray(vars) && vars.some((v: { id?: string }) => v.id === offeringId)) {
        parentWithVariant = s;
        break;
      }
    }

    if (!parentWithVariant) {
      const nextToLoad = services.find(
        (s) => s.hasVariants && serviceVariants[s.id] === undefined && !loadingVariants[s.id]
      );
      if (nextToLoad) loadVariants(nextToLoad.id);
      return;
    }

    const vars = serviceVariants[parentWithVariant.id] ?? [];
    const v = vars.find((x: { id?: string }) => x.id === offeringId);
    if (!v) return;

    const variantBase = Number(v.price ?? parentWithVariant.price);
    const line = buildLegacyCartLine({
      id: v.id,
      title: v.title || v.variant_name || parentWithVariant.title,
      duration: v.duration ?? v.duration_minutes ?? parentWithVariant.duration,
      bufferMinutes:
        v.bufferMinutes ?? v.buffer_minutes ?? parentWithVariant.bufferMinutes ?? 0,
      currency: v.currency ?? parentWithVariant.currency,
      staffId: defaultStaffId,
      staffName: defaultStaff?.name,
      baseServiceId: parentWithVariant.id,
      catalogBasePrice: variantBase,
      atHomeAdjustment: Number(parentWithVariant.at_home_price_adjustment ?? 0),
      isAtHome,
    });
    const alreadyInCart = cartContainsOffering(
      bookingState.selectedServices,
      offeringId
    );
    let applied = false;
    updateBookingState((prev) => {
      if (cartContainsOffering(prev.selectedServices, offeringId)) return {};
      applied = true;
      return { selectedServices: [...prev.selectedServices, line] };
    });
    if (applied || alreadyInCart) {
      setActiveCategory(parentWithVariant.category);
      requestScrollToBaseService(parentWithVariant.id);
      setExpandedService(parentWithVariant.id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    services,
    serviceVariants,
    staff.length,
    bookingState.mode,
    bookingState.selectedServices,
    requestScrollToBaseService,
  ]);

  const loadServices = async () => {
    if (!providerSlug) {
      console.error("[Service Selection] No provider slug provided");
      setIsLoading(false);
      return;
    }

    try {
      setIsLoading(true);
      setServiceSearchQuery("");
      setCategorySearchQuery("");
      setVisibleServiceCount(SERVICE_PAGE_SIZE);
      // Since services is now first step, load all services (type=salon shows all services)
      // Default to "salon" which will load all services regardless of venue type
      const mode = servicesCatalogType(bookingState.mode);

      // Get offering id from URL (same param names as /book/[slug]?service=)
      const urlParams = new URLSearchParams(window.location.search);
      const urlOfferingId = (urlParams.get("serviceId") || urlParams.get("service") || urlParams.get("services") || "").trim();
      const firstOfferingId = urlOfferingId ? urlOfferingId.split(',')[0].trim() : "";

      let apiUrl = `/api/services?type=${mode}&providerSlug=${encodeURIComponent(providerSlug)}`;
      if (urlOfferingId) {
        apiUrl += `&serviceId=${encodeURIComponent(urlOfferingId)}`;
      }

      let response: { data: Service[] } | null = null;
      let lastError: unknown;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          response = await fetcher.get<{ data: Service[] }>(apiUrl, {
            timeoutMs: DEFAULT_FETCH_TIMEOUT_MS,
          });
          break;
        } catch (error) {
          lastError = error;
          const aborted =
            error instanceof DOMException && error.name === "AbortError";
          if (
            attempt < 2 &&
            (isTransientNetworkFetchError(error) || aborted)
          ) {
            await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
            continue;
          }
          throw error;
        }
      }
      if (!response) throw lastError;
      
      const servicesData = response.data || [];

      if (servicesData.length === 0) {
        toast.error(t("booking.serviceSelection.noServicesAvailable"));
      }
      
      setServices(servicesData);

      // Extract unique categories
      const uniqueCategories = Array.from(
        new Set(servicesData.map((s) => s.category))
      );
      setCategories(uniqueCategories);
      // Deep link (?service= / ?serviceId=): show the tab that contains the linked offering
      const preferredCategory =
        firstOfferingId && servicesData.length > 0
          ? servicesData.find((s) => s.id === firstOfferingId)?.category
          : null;
      if (preferredCategory && uniqueCategories.includes(preferredCategory)) {
        setActiveCategory(preferredCategory);
      } else if (uniqueCategories.length > 0) {
        setActiveCategory(uniqueCategories[0]);
      }

      if (firstOfferingId) {
        const rowForScroll = servicesData.find((s) => s.id === firstOfferingId);
        if (rowForScroll) {
          requestScrollToBaseService(rowForScroll.id);
        }
      }

      // If URL has a service/variant ID, eagerly load variants for ALL services
      // with variants in parallel so pre-selection resolves quickly.
      const urlParams2 = new URLSearchParams(window.location.search);
      const urlOfferingId2 = (urlParams2.get("serviceId") || urlParams2.get("service") || urlParams2.get("services") || "").trim();
      const firstOfferingId2 = urlOfferingId2 ? urlOfferingId2.split(',')[0].trim() : "";
      if (firstOfferingId2 && servicesData.some((s) => s.hasVariants)) {
        servicesData.filter((s) => s.hasVariants).forEach((s) => loadVariants(s.id));
      }
    } catch (error) {
      console.error("[Service Selection] Error loading services:", error);
      const aborted =
        error instanceof DOMException && error.name === "AbortError";
      if (isTransientNetworkFetchError(error) || aborted) {
        return;
      }
      toast.error(
        error instanceof FetchError
          ? error.message
          : t("booking.serviceSelection.failedToLoad")
      );
      setServices([]);
    } finally {
      setIsLoading(false);
    }
  };

  const loadStaff = async () => {
    try {
      const locId =
        bookingState.mode !== "mobile" ? bookingState.selectedLocationId : undefined;
      const offeringIds = [
        ...new Set(
          bookingState.selectedServices
            .map((s) => s.id)
            .filter(Boolean),
        ),
      ];
      const params = new URLSearchParams();
      if (locId) params.set("location_id", locId);
      if (offeringIds.length > 0) params.set("offering_ids", offeringIds.join(","));
      const qs = params.toString() ? `?${params.toString()}` : "";
      const response = await fetcher.get<{ data: Staff[] }>(
        `/api/public/providers/${providerSlug}/staff${qs}`
      );
      const nextStaff = response.data || [];
      setStaff(nextStaff);
      const allowed = new Set(nextStaff.map((s) => s.id));
      updateBookingState((prev) => {
        let changed = false;
        const selectedServices = prev.selectedServices.map((svc) => {
          if (!svc.staffId || svc.staffId === "any" || svc.staffId.startsWith("provider-")) {
            return svc;
          }
          if (allowed.has(svc.staffId)) return svc;
          changed = true;
          return { ...svc, staffId: undefined, staffName: undefined };
        });
        return changed ? { ...prev, selectedServices } : prev;
      });
    } catch (error) {
      console.warn("Error loading staff:", error instanceof Error ? error.message : error);
    }
  };

  // Filter services based on category and group booking exclusions
  const filteredServices = useMemo(() => {
    const base = activeCategory
      ? services.filter((s) => s.category === activeCategory)
      : services;
    return base.filter((s) => {
      if (bookingState.isGroupBooking && groupBookingSettings?.excludedServices.length) {
        return !groupBookingSettings.excludedServices.includes(s.id);
      }
      return true;
    });
  }, [services, activeCategory, bookingState.isGroupBooking, groupBookingSettings]);

  const isAtHomeVenue = legacyIsAtHome(bookingState.mode);

  const showHouseCallPricingHints = useMemo(
    () => isAtHomeVenue && catalogHasAnyAtHomePriceAdjustment(services),
    [isAtHomeVenue, services]
  );

  // Re-price cart when venue mode changes (services step is before venue in legacy flow).
  useEffect(() => {
    if (services.length === 0 || bookingState.selectedServices.length === 0) return;
    const catalog = services.map((s) => ({
      id: s.id,
      price: s.price,
      at_home_price_adjustment: s.at_home_price_adjustment,
    }));
    const repriced = repriceLegacySelectedServices(
      bookingState.selectedServices,
      catalog,
      isAtHomeVenue
    );
    const changed = repriced.some(
      (s, i) =>
        s.price !== bookingState.selectedServices[i]?.price ||
        s.at_home_price_adjustment !== bookingState.selectedServices[i]?.at_home_price_adjustment
    );
    if (changed) {
      updateBookingState({ selectedServices: repriced });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookingState.mode, services.length]);

  const searchFilteredServices = useMemo(() => {
    const q = serviceSearchQuery.trim().toLowerCase();
    if (!q) return filteredServices;
    return filteredServices.filter(
      (s) =>
        s.title.toLowerCase().includes(q) ||
        Boolean(s.description?.toLowerCase().includes(q)),
    );
  }, [filteredServices, serviceSearchQuery]);

  const displayedCategoryTabs = useMemo(() => {
    const q = categorySearchQuery.trim().toLowerCase();
    let list = categories;
    if (q) {
      list = categories.filter((c) => c.toLowerCase().includes(q));
    }
    if (activeCategory && !list.includes(activeCategory)) {
      list = [activeCategory, ...list];
    }
    return list;
  }, [categories, categorySearchQuery, activeCategory]);

  const pagedServices = useMemo(
    () => searchFilteredServices.slice(0, visibleServiceCount),
    [searchFilteredServices, visibleServiceCount],
  );

  const hasMoreServices = visibleServiceCount < searchFilteredServices.length;
  const showServiceSearch =
    filteredServices.length >= MANY_SERVICES_IN_CATEGORY || services.length >= 28;
  const showCategorySearch = categories.length >= MANY_CATEGORIES;

  useEffect(() => {
    setVisibleServiceCount(SERVICE_PAGE_SIZE);
  }, [serviceSearchQuery]);

  useLayoutEffect(() => {
    if (!activeCategory || categories.length <= 1) return;
    const btn = categoryBtnRefs.current.get(activeCategory);
    btn?.scrollIntoView({ inline: "center", block: "nearest", behavior: "smooth" });
  }, [activeCategory, categories.length, displayedCategoryTabs.length]);

  useLayoutEffect(() => {
    if (!scrollFocusBaseServiceId) return;
    const baseId = scrollFocusBaseServiceId;
    const idx = searchFilteredServices.findIndex((s) => s.id === baseId);
    if (idx === -1) return;
    if (idx >= visibleServiceCount) {
      setVisibleServiceCount((prev) =>
        Math.min(searchFilteredServices.length, Math.max(prev, idx + 8)),
      );
      return;
    }
    const el = serviceCardRefs.current.get(baseId);
    if (!el) return;
    if (lastScrolledFocusBaseIdRef.current === baseId) return;
    lastScrolledFocusBaseIdRef.current = baseId;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    const t = window.setTimeout(() => {
      setScrollFocusBaseServiceId(null);
      lastScrolledFocusBaseIdRef.current = null;
    }, 2200);
    return () => window.clearTimeout(t);
  }, [scrollFocusBaseServiceId, searchFilteredServices, visibleServiceCount, pagedServices.length]);

  const handleServiceToggle = (service: Service) => {
    // A service is "selected" if it appears directly (base) OR as a chosen variant (baseServiceId)
    const isSelected = bookingState.selectedServices.some(
      (s) => s.id === service.id || s.baseServiceId === service.id
    );

    if (isSelected) {
      const urlId = getUrlOfferingId();
      const matchesUrlPreselect =
        urlId &&
        !urlPreselectDismissedRef.current &&
        (service.id === urlId ||
          bookingState.selectedServices.some(
            (s) =>
              (s.id === service.id || s.baseServiceId === service.id) &&
              (s.id === urlId || s.baseServiceId === urlId)
          ));
      if (matchesUrlPreselect) {
        setExpandedService((prev) =>
          prev === service.id ? null : service.id
        );
        if (service.hasVariants) loadVariants(service.id);
        return;
      }
      if (urlId) {
        const willRemove = bookingState.selectedServices.filter(
          (s) => s.id === service.id || s.baseServiceId === service.id
        );
        if (willRemove.some((s) => s.id === urlId || s.baseServiceId === urlId)) {
          urlPreselectDismissedRef.current = true;
        }
      }
      updateBookingState((prev) => ({
        selectedServices: prev.selectedServices.filter(
          (s) => s.id !== service.id && s.baseServiceId !== service.id
        ),
      }));
      setExpandedService(null);
    } else {
      // Auto-select first available staff member; fall back to "any" so canProceed() passes
      const defaultStaff = filteredStaff.length > 0 ? filteredStaff[0] : null;
      const staffId = defaultStaff?.id ?? "any";
      const staffName = defaultStaff?.name;

      updateBookingState((prev) => ({
        selectedServices: [
          ...prev.selectedServices,
          buildLegacyCartLine({
            id: service.id,
            title: service.title,
            duration: service.duration,
            bufferMinutes: service.bufferMinutes ?? 0,
            currency: service.currency,
            staffId,
            staffName,
            supportsAtSalon: service.supports_at_salon,
            supportsAtHome: service.supports_at_home,
            catalogBasePrice: service.price,
            atHomeAdjustment: Number(service.at_home_price_adjustment ?? 0),
            isAtHome: legacyIsAtHome(bookingState.mode),
          }),
        ],
      }));
      setExpandedService(service.id);

      // Load variants if service has them
      if (service.hasVariants) {
        loadVariants(service.id);
      }
    }
  };

  const loadVariants = async (serviceId: string) => {
    if (serviceVariants[serviceId] || loadingVariants[serviceId]) {
      return; // Already loaded or loading
    }

    try {
      setLoadingVariants((prev) => ({ ...prev, [serviceId]: true }));
      const response = await fetcher.get<{ data: { variants: any[] } }>(
        `/api/public/providers/${encodeURIComponent(providerSlug)}/services/${serviceId}/variants`
      );
      
      const list = response.data?.variants;
      setServiceVariants((prev) => ({
        ...prev,
        [serviceId]: Array.isArray(list) ? list : [],
      }));
    } catch (error) {
      console.warn(
        `[Service Selection] Error loading variants for ${serviceId}:`,
        error instanceof Error ? error.message : error,
      );
    } finally {
      setLoadingVariants((prev) => ({ ...prev, [serviceId]: false }));
    }
  };

  const handleVariantSelect = (serviceId: string, variant: any, parentService: Service) => {
    const currentService = bookingState.selectedServices.find(
      (s) => s.id === serviceId || s.baseServiceId === serviceId
    );
    const isBaseOption = variant.id === serviceId;
    const catalogBasePrice = Number(variant.price ?? parentService.price);
    const partial: Omit<LegacySelectedServiceLine, "price" | "base_price" | "at_home_price_adjustment"> = {
      id: variant.id,
      title: variant.title || variant.variant_name || parentService.title,
      duration: variant.duration ?? parentService.duration,
      bufferMinutes:
        variant.bufferMinutes ?? variant.buffer_minutes ?? currentService?.bufferMinutes ?? 0,
      currency: variant.currency ?? parentService.currency,
      ...(isBaseOption ? {} : { baseServiceId: serviceId }),
      staffId: currentService?.staffId,
      staffName: currentService?.staffName,
      supportsAtSalon: parentService.supports_at_salon,
      supportsAtHome: parentService.supports_at_home,
    };
    updateBookingState((prev) => ({
      selectedServices: prev.selectedServices.map((s) =>
        s.id === serviceId || s.baseServiceId === serviceId
          ? buildLegacyCartLine({
              ...partial,
              catalogBasePrice,
              atHomeAdjustment: Number(parentService.at_home_price_adjustment ?? 0),
              isAtHome: legacyIsAtHome(bookingState.mode),
            })
          : s
      ),
    }));
  };

  const handleStaffSelect = (serviceId: string, staffMember: Staff | null) => {
    // Entry may be base (id === serviceId) or variant (baseServiceId === serviceId)
    updateBookingState((prev) => ({
      selectedServices: prev.selectedServices.map((s) =>
        s.id === serviceId || s.baseServiceId === serviceId
          ? {
              ...s,
              staffId: staffMember?.id,
              staffName: staffMember?.name,
            }
          : s
      ),
    }));
  };

  const scrollStaff = (direction: "left" | "right") => {
    if (staffScrollRef.current) {
      const scrollAmount = direction === "left" ? -200 : 200;
      staffScrollRef.current.scrollBy({
        left: scrollAmount,
        behavior: "smooth",
      });
    }
  };

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="text-gray-500">{t("common.loading")}</div>
      </div>
    );
  }

  return (
    <div className="px-4 py-6 space-y-6">
      <div>
        <h2 className="text-2xl font-semibold text-gray-900 mb-2">
          {t("booking.selectService")}
        </h2>
        <p className="text-gray-600">
          {t("booking.addService")}
        </p>
      </div>

      {showHouseCallPricingHints ? <HouseCallAtHomePricesBanner t={t} /> : null}

      {/* Group Booking Toggle */}
      {groupBookingSettings?.enabled && (
        <div className="p-4 bg-blue-50 border border-blue-200 rounded-lg">
          <label className="flex items-center gap-3 cursor-pointer touch-target">
            <input
              type="checkbox"
              checked={bookingState.isGroupBooking || false}
              onChange={(e) => {
                updateBookingState({ isGroupBooking: e.target.checked });
                if (!e.target.checked) {
                  // Clear group participants when disabling
                  updateBookingState({ groupParticipants: undefined });
                }
              }}
              className="w-5 h-5 rounded border-gray-300 text-primary focus:ring-primary"
            />
            <div className="flex-1">
              <p className="font-medium text-gray-900">{t("booking.serviceSelection.bookForMultiple")}</p>
              <p className="text-sm text-gray-600">
                {t("booking.serviceSelection.addUpToParticipants", { count: groupBookingSettings.maxGroupSize })}
              </p>
            </div>
          </label>
        </div>
      )}

      {/* Category Tabs + optional filter for large menus */}
      {categories.length > 1 && (
        <div className="space-y-2">
          {showCategorySearch && (
            <div className="relative">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400 pointer-events-none" aria-hidden />
              <Input
                type="search"
                value={categorySearchQuery}
                onChange={(e) => setCategorySearchQuery(e.target.value)}
                placeholder={t("booking.filterCategoriesPlaceholder")}
                className="ps-9 h-10 placeholder:text-gray-400 border border-gray-200 bg-white"
                autoComplete="off"
                aria-label={t("booking.filterCategoriesPlaceholder")}
              />
            </div>
          )}
          <div
            ref={categoryScrollRef}
            className="flex gap-2 overflow-x-auto scrollbar-hide pb-2"
            role="tablist"
            aria-label={t("booking.selectService")}
          >
            {displayedCategoryTabs.map((category) => (
              <button
                key={category}
                type="button"
                role="tab"
                aria-selected={activeCategory === category}
                ref={(el) => {
                  if (el) categoryBtnRefs.current.set(category, el);
                  else categoryBtnRefs.current.delete(category);
                }}
                onClick={() => {
                  setActiveCategory(category);
                  setVisibleServiceCount(SERVICE_PAGE_SIZE);
                  setServiceSearchQuery("");
                }}
                className={`px-4 py-2 rounded-full text-sm font-medium whitespace-nowrap touch-target transition-colors ${
                  activeCategory === category
                    ? "bg-gray-900 text-white"
                    : "bg-gray-100 text-gray-700 hover:bg-gray-200"
                }`}
              >
                {translatePublicCategory(t, category, category, { language })}
              </button>
            ))}
          </div>
        </div>
      )}

      {showServiceSearch && (
        <div className="relative">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400 pointer-events-none" aria-hidden />
          <Input
            type="search"
            value={serviceSearchQuery}
            onChange={(e) => setServiceSearchQuery(e.target.value)}
            placeholder={t("booking.searchServicesPlaceholder")}
            className="ps-9 h-10 placeholder:text-gray-400 border border-gray-200 bg-white"
            autoComplete="off"
            aria-label={t("booking.searchServicesPlaceholder")}
          />
        </div>
      )}

      {searchFilteredServices.length > 0 &&
        pagedServices.length < searchFilteredServices.length && (
        <p className="text-xs text-gray-500">
          {t("booking.servicesPaginationSummary", {
            shown: pagedServices.length,
            total: searchFilteredServices.length,
          })}
        </p>
      )}

      {/* Services List */}
      <div className="space-y-3">
        {pagedServices.map((service) => {
          // isSelected is true when the base service OR one of its variants is chosen
          const isSelected = bookingState.selectedServices.some(
            (s) => s.id === service.id || s.baseServiceId === service.id
          );
          // selectedService points to whichever entry represents this service (base or variant)
          const selectedService = bookingState.selectedServices.find(
            (s) => s.id === service.id || s.baseServiceId === service.id
          );
          const _isExpanded = expandedService === service.id;

          return (
            <motion.div
              key={service.id}
              layout={pagedServices.length < 40}
              ref={(el) => {
                if (el) serviceCardRefs.current.set(service.id, el);
                else serviceCardRefs.current.delete(service.id);
              }}
              className={cn(
                "border-2 rounded-xl overflow-hidden transition-all",
                isSelected ? "border-primary bg-pink-50" : "border-gray-200 bg-white",
                scrollFocusBaseServiceId === service.id &&
                  "ring-2 ring-primary ring-offset-2 ring-offset-white",
              )}
            >
              {/* Service Card */}
              <button
                type="button"
                data-testid="service-card"
                onClick={() => handleServiceToggle(service)}
                className="w-full p-4 text-start touch-target"
                aria-label={isSelected ? t("booking.serviceSelection.deselectAria", { title: service.title }) : t("booking.serviceSelection.selectAria", { title: service.title })}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="flex-1 min-w-0">
                    <h3 className="font-semibold text-gray-900 mb-1">
                      {service.title}
                    </h3>
                    {service.description && (
                      <p className="text-sm text-gray-600 mb-2 line-clamp-2">
                        {service.description}
                      </p>
                    )}
                    <div className="flex items-center gap-4 text-sm text-gray-600">
                      <span className="flex items-center gap-1">
                        <Clock className="w-4 h-4" />
                        {t("booking.minutes", { count: service.duration })}
                      </span>
                      <HouseCallServicePriceLabel
                        basePrice={service.price}
                        atHomePriceAdjustment={service.at_home_price_adjustment}
                        isAtHome={isAtHomeVenue}
                        currency={service.currency}
                        durationMinutes={service.duration}
                        t={t}
                        className="font-semibold text-gray-900"
                      />
                    </div>
                  </div>
                  <div
                    className={`w-8 h-8 rounded-full flex items-center justify-center flex-shrink-0 transition-colors ${
                      isSelected
                        ? "bg-primary text-white"
                        : "border-2 border-gray-300"
                    }`}
                  >
                    {isSelected ? (
                      <Check className="w-5 h-5" />
                    ) : (
                      <Plus className="w-5 h-5 text-gray-400" />
                    )}
                  </div>
                </div>
              </button>

              {/* Expanded Content: Variants, Staff Selection & Addons */}
              <AnimatePresence initial={false}>
              {isSelected && (
                <motion.div
                  key="expanded"
                  initial={{ height: 0, opacity: 0 }}
                  animate={{ height: "auto", opacity: 1 }}
                  exit={{ height: 0, opacity: 0 }}
                  transition={{ duration: 0.2, ease: "easeInOut" }}
                  style={{ overflow: "hidden" }}
                >
                  <div className="border-t border-gray-200 bg-white">
                  <div className="p-4 space-y-4">
                    {/* Variants Loading */}
                    {service.hasVariants && loadingVariants[service.id] && (
                      <div className="flex items-center gap-2 text-sm text-gray-500">
                        <Loader2 className="w-4 h-4 animate-spin" />
                        <span>{t("booking.serviceSelection.loadingOptions")}</span>
                      </div>
                    )}

                    {/* Variants Selection */}
                    {service.hasVariants && !loadingVariants[service.id] && serviceVariants[service.id] && serviceVariants[service.id].length > 0 && (
                      <div>
                        <Label className="text-sm font-medium text-gray-700 mb-3 block">
                          {t("booking.serviceSelection.chooseOption")}
                        </Label>
                        <div className="space-y-2">
                          {/* Base service option */}
                          <motion.button
                            whileTap={{ scale: 0.98 }}
                            onClick={() => handleVariantSelect(service.id, {
                              id: service.id,
                              title: service.title,
                              duration: service.duration,
                              price: service.price,
                              currency: service.currency,
                            }, service)}
                            className={`w-full p-3 rounded-lg border-2 text-start transition-all touch-target ${
                              !selectedService?.baseServiceId || selectedService?.id === service.id
                                ? "border-primary bg-pink-50"
                                : "border-gray-200 bg-white hover:border-gray-300"
                            }`}
                          >
                            <div className="flex items-center justify-between">
                              <div>
                                <span className="font-medium text-gray-900">{service.title}</span>
                                <div className="flex items-center gap-3 mt-1 text-xs text-gray-600">
                                  <span className="flex items-center gap-1">
                                    <Clock className="w-3 h-3" />
                                    {t("booking.minutes", { count: service.duration })}
                                  </span>
                                  <HouseCallServicePriceLabel
                                    basePrice={service.price}
                                    atHomePriceAdjustment={service.at_home_price_adjustment}
                                    isAtHome={isAtHomeVenue}
                                    currency={service.currency}
                                    durationMinutes={service.duration}
                                    t={t}
                                    className="font-semibold text-gray-900"
                                  />
                                </div>
                              </div>
                              {(!selectedService?.baseServiceId || selectedService?.id === service.id) && (
                                <Check className="w-5 h-5 text-primary" />
                              )}
                            </div>
                          </motion.button>
                          
                          {/* Variant options */}
                          {serviceVariants[service.id].map((variant: any) => (
                            <motion.button
                              key={variant.id}
                              whileTap={{ scale: 0.98 }}
                              onClick={() => handleVariantSelect(service.id, variant, service)}
                              className={`w-full p-3 rounded-lg border-2 text-start transition-all touch-target ${
                                selectedService?.id === variant.id
                                  ? "border-primary bg-pink-50"
                                  : "border-gray-200 bg-white hover:border-gray-300"
                              }`}
                            >
                              <div className="flex items-center justify-between">
                                <div>
                                  <span className="font-medium text-gray-900">
                                    {variant.variant_name || variant.title}
                                  </span>
                                  <div className="flex items-center gap-3 mt-1 text-xs text-gray-600">
                                    <span className="flex items-center gap-1">
                                      <Clock className="w-3 h-3" />
                                      {t("booking.minutes", { count: variant.duration })}
                                    </span>
                                    <HouseCallServicePriceLabel
                                      basePrice={variant.price}
                                      atHomePriceAdjustment={service.at_home_price_adjustment}
                                      isAtHome={isAtHomeVenue}
                                      currency={variant.currency ?? service.currency}
                                      durationMinutes={variant.duration}
                                      t={t}
                                      className="font-semibold text-gray-900"
                                    />
                                  </div>
                                </div>
                                {selectedService?.id === variant.id && (
                                  <Check className="w-5 h-5 text-primary" />
                                )}
                              </div>
                            </motion.button>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Staff Selection */}
                    {filteredStaff.length > 0 ? (
                      <div>
                        <Label className="text-sm font-medium text-gray-700 mb-3 block">
                          {t("booking.serviceSelection.selectProfessional")} <span className="text-primary">*</span>
                        </Label>
                        <p className="text-xs text-gray-500 mb-3">
                          {t("booking.serviceSelection.chooseProfessionalHint")}
                        </p>
                        {!selectedService?.staffId && (
                          <p className="text-xs text-primary mb-2 font-medium">
                            {t("booking.serviceSelection.pleaseSelectProfessional")}
                          </p>
                        )}
                        <div className="relative">
                          <div
                            ref={staffScrollRef}
                            className="flex gap-3 overflow-x-auto scrollbar-hide pb-2"
                            style={{ scrollbarWidth: "none", msOverflowStyle: "none" }}
                          >
                            <button
                              type="button"
                              onClick={() =>
                                updateBookingState({
                                  selectedServices: bookingState.selectedServices.map((s) =>
                                    s.id === service.id || s.baseServiceId === service.id
                                      ? {
                                          ...s,
                                          staffId: "any",
                                          staffName: t("web.book.flow.anyProfessional"),
                                        }
                                      : s,
                                  ),
                                })
                              }
                              className={`flex-shrink-0 w-20 flex flex-col items-center gap-2 p-3 rounded-lg border-2 transition-colors touch-target ${
                                selectedService?.staffId === "any"
                                  ? "border-primary bg-pink-50"
                                  : "border-gray-200 bg-white"
                              }`}
                            >
                              <div className="w-12 h-12 rounded-full bg-gray-100 flex items-center justify-center text-xs font-bold text-gray-600">
                                {t("web.book.flow.noPreference").slice(0, 2)}
                              </div>
                              <span className="text-xs font-medium text-center line-clamp-2">
                                {t("web.book.flow.anyProfessional")}
                              </span>
                            </button>
                            {filteredStaff.map((staffMember) => (
                              <button
                                key={staffMember.id}
                                onClick={() => handleStaffSelect(service.id, staffMember)}
                                className={`flex-shrink-0 w-20 flex flex-col items-center gap-2 p-3 rounded-lg border-2 transition-colors touch-target ${
                                  selectedService?.staffId === staffMember.id
                                    ? "border-primary bg-pink-50"
                                    : "border-gray-200 bg-white"
                                }`}
                              >
                                {staffMember.avatar_url ? (
                                  <img
                                    src={staffMember.avatar_url}
                                    alt={staffMember.name}
                                    className="w-12 h-12 rounded-full object-cover"
                                  />
                                ) : (
                                  <div className="w-12 h-12 rounded-full bg-gray-200 flex items-center justify-center">
                                    <span className="text-sm font-semibold text-gray-600">
                                      {staffMember.name.charAt(0)}
                                    </span>
                                  </div>
                                )}
                                <span className="text-xs font-medium text-center line-clamp-2">
                                  {staffMember.name}
                                </span>
                              </button>
                            ))}
                          </div>
                          {filteredStaff.length > 3 && (
                            <>
                              <button
                                onClick={() => scrollStaff("left")}
                                className="absolute left-0 top-1/2 -translate-y-1/2 bg-white rounded-full p-2 shadow-md touch-target"
                                aria-label={t("booking.serviceSelection.scrollLeft")}
                              >
                                <ChevronLeft className="w-4 h-4" />
                              </button>
                              <button
                                onClick={() => scrollStaff("right")}
                                className="absolute right-0 top-1/2 -translate-y-1/2 bg-white rounded-full p-2 shadow-md touch-target"
                                aria-label={t("booking.serviceSelection.scrollRight")}
                              >
                                <ChevronRight className="w-4 h-4" />
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                    ) : (
                      <div className="p-3 bg-gray-50 border border-gray-200 rounded-lg">
                        <p className="text-xs text-gray-600">
                          {t("booking.serviceSelection.anyProfessionalAssigned")}
                        </p>
                      </div>
                    )}

                    {/* Add-ons */}
                    {service.hasAddons && (
                      <ServiceAddons
                        serviceId={service.id}
                        providerSlug={providerSlug}
                        selectedAddons={bookingState.selectedAddons}
                        onAddonsChange={(addons) => {
                          updateBookingState({ selectedAddons: addons });
                        }}
                      />
                    )}
                  </div>
                  </div>
                </motion.div>
              )}
              </AnimatePresence>
            </motion.div>
          );
        })}
      </div>

      {hasMoreServices && (
        <div className="flex flex-col items-center gap-2 pt-2">
          <Button
            type="button"
            variant="outline"
            className="w-full max-w-sm touch-target"
            onClick={() =>
              setVisibleServiceCount((c) =>
                Math.min(c + SERVICE_PAGE_SIZE, searchFilteredServices.length),
              )
            }
          >
            {t("booking.loadMoreServices")}
          </Button>
        </div>
      )}

      {searchFilteredServices.length === 0 && (
        <div className="text-center py-12 text-gray-500">
          <p>{t("common.noResults")}</p>
        </div>
      )}

      {/* Products Section */}
      {bookingState.selectedServices.length > 0 && (
        <div className="mt-8 border-t border-gray-200 pt-6">
          <BookingProducts
            bookingState={bookingState}
            updateBookingState={updateBookingState}
            providerSlug={providerSlug}
          />
        </div>
      )}
    </div>
  );
}

