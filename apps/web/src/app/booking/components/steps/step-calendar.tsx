"use client";

import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { useSearchParams } from "next/navigation";
import { motion, AnimatePresence } from "framer-motion";
import { CalendarDays, ChevronLeft, ChevronRight, Clock, MapPin, CheckCircle2, Sun, Cloud, Moon, Sparkles } from "lucide-react";
import { BookingState } from "../booking-flow";
import { fetcher, FetchError } from "@/lib/http/fetcher";
import { toast } from "sonner";
import { formatDate, formatTime } from "@/lib/utils";
import { getTravelBuffer } from "@/lib/config/house-call-config";
import { useTranslation, type TFunction } from "@beautonomi/i18n";
import AddToWaitlistButton from "@/components/booking/AddToWaitlistButton";
import {
  coerceSelectedDate,
  formatBusinessDayYYYYMMDD,
  startOfBusinessDayLocalDate,
} from "@beautonomi/utils";
import { parseSelectedDatetimeInProviderTz } from "@/lib/bookings/parse-selected-datetime-in-provider-tz";
import { formatInTimeZone } from "date-fns-tz";
import { normalizeProviderTimezone } from "@/lib/availability/time-utils";
import {
  availabilityRouteDurationMinutes,
  slicesFromBookingCart,
} from "@/lib/booking-slot-math/blocked-window-minutes";
import {
  findNextAvailableDate,
  participantServicesQuery,
  type AvailabilitySlot,
} from "@/lib/booking/find-next-available-date";
import { Button } from "@/components/ui/button";

const STRIP_DAYS = 21;

function startOfLocalDay(d: Date): Date {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}

function slotTimePeriod(timeStr: string): "morning" | "afternoon" | "evening" {
  const m = /^(\d{1,2})/.exec(timeStr.trim());
  const hour = m ? parseInt(m[1], 10) : 12;
  if (hour < 12) return "morning";
  if (hour < 17) return "afternoon";
  return "evening";
}

/**
 * Normalize "3:00" / "03:00" / "03:00:00" → "HH:mm".
 * Used when matching legacy `slots[].time` (which is provider-local HH:mm) to
 * the authoritative `public_slots[].start` ISO instants. Direct substring
 * matching on `T(HH:mm)` of the ISO is wrong whenever the provider zone is
 * not UTC (e.g. a 03:00 SAST slot is 01:00Z), which silently dropped the
 * engine-emitted start/end/available_staff_ids for early-morning labels.
 */
function normalizeHHmmLabel(value: string): string {
  const m = value.trim().match(/^(\d{1,2}):(\d{2})/);
  if (!m) return value.trim();
  return `${m[1].padStart(2, "0")}:${m[2]}`;
}

function publicSlotLabelInProviderTz(
  iso: string,
  providerTz?: string | null,
): string {
  const tz = normalizeProviderTimezone(providerTz ?? null);
  if (tz) {
    try {
      return formatInTimeZone(new Date(iso), tz, "HH:mm");
    } catch {
      // Defence-in-depth: fall through to substring fallback.
    }
  }
  const isoTimePart = iso.match(/T(\d{2}:\d{2})/)?.[1] ?? "";
  return isoTimePart;
}

function slotTimeOnSelectedDay(timeStr: string, day: Date, providerTz?: string | null): Date {
  const y = day.getFullYear();
  const m = String(day.getMonth() + 1).padStart(2, "0");
  const d = String(day.getDate()).padStart(2, "0");
  return parseSelectedDatetimeInProviderTz(`${y}-${m}-${d}`, timeStr, providerTz);
}

function isSlotTimeStillSelectable(
  timeStr: string,
  day: Date,
  providerTz?: string | null,
): boolean {
  const slotTime = slotTimeOnSelectedDay(timeStr, day, providerTz);
  return Number.isFinite(slotTime.getTime()) && slotTime.getTime() > Date.now();
}

const WEEKDAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
const MONTH_KEYS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"] as const;

function formatDuration(minutes: number, t: TFunction): string {
  if (minutes < 60) return t("booking.minutes", { count: minutes });
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m > 0
    ? t("booking.durationHoursMinutes", { hours: h, minutes: m })
    : t("booking.durationHoursOnly", { hours: h });
}

interface StepCalendarProps {
  bookingState: BookingState;
  updateBookingState: (updates: Partial<BookingState>) => void;
  onNext: () => void;
  providerSlug: string;
  maxAdvanceDays?: number;
  allowOnlineWaitlist?: boolean;
}

interface TimeSlot {
  time: string;
  available: boolean;
  reason?: string;
}

/**
 * §Release-audit 2026-04: `/api/availability` now also returns the full
 * public-slug slot shape (ISO start/end + any-staff union metadata). We
 * index it by HH:MM label so `handleTimeSelect` can persist the engine's
 * authoritative instant on `BookingState` — avoiding client-side TZ math
 * and keeping the hold / booking routes in exact agreement with the
 * calendar.
 */
interface PublicSlot {
  start: string;
  end: string;
  staff_id?: string;
  location_id?: string;
  is_available: boolean;
  available_staff_ids?: string[];
}

interface AvailabilityData {
  date: string;
  slots: TimeSlot[];
  public_slots?: PublicSlot[];
  provider_timezone?: string | null;
}

/** Skeleton pill for loading state */
function SlotSkeleton() {
  return (
    <div className="flex flex-wrap gap-2">
      {Array.from({ length: 8 }).map((_, i) => (
        <div
          key={i}
          className="h-10 rounded-full bg-gray-100 animate-pulse"
          style={{ width: `${64 + (i % 3) * 8}px`, animationDelay: `${i * 60}ms` }}
        />
      ))}
    </div>
  );
}

const PERIOD_CONFIG = {
  morning:   { Icon: Sun,   gradient: "from-amber-400 to-orange-400" },
  afternoon: { Icon: Cloud, gradient: "from-sky-400 to-blue-500" },
  evening:   { Icon: Moon,  gradient: "from-indigo-500 to-purple-600" },
} as const;

export default function StepCalendar({
  bookingState,
  updateBookingState,
  onNext: _onNext,
  providerSlug,
  maxAdvanceDays: maxAdvanceDaysProp = 365,
  allowOnlineWaitlist = true,
}: StepCalendarProps) {
  const searchParams = useSearchParams();
  const excludeHoldId = searchParams.get("hold_id")?.trim() || undefined;
  const maxAdvanceDays = maxAdvanceDaysProp;
  const [findingNext, setFindingNext] = useState(false);

  const [selectedDate, setSelectedDate] = useState<Date | null>(() =>
    coerceSelectedDate(bookingState.selectedDate)
  );
  const stripScrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setSelectedDate(coerceSelectedDate(bookingState.selectedDate));
  }, [bookingState.selectedDate]);

  const [availability, setAvailability] = useState<AvailabilityData | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [showMonthCalendar, setShowMonthCalendar] = useState(false);
  const [slotClockTick, setSlotClockTick] = useState(0);
  const [monthViewDate, setMonthViewDate] = useState(() => {
    const n = new Date();
    return new Date(n.getFullYear(), n.getMonth(), 1);
  });
  const { t } = useTranslation();

  // §Booking-slot-audit 2026-05: anchor "today" to the provider business day
  // when the salon timezone is known, so cross-TZ customers don't see/select
  // the wrong salon date near midnight boundaries.
  const today = startOfBusinessDayLocalDate(bookingState.providerTimezone ?? null);
  const lastSelectableDay = new Date(today);
  lastSelectableDay.setDate(today.getDate() + maxAdvanceDays - 1);
  const minViewMonth = new Date(today.getFullYear(), today.getMonth(), 1);
  const maxViewMonth = new Date(lastSelectableDay.getFullYear(), lastSelectableDay.getMonth(), 1);
  const canPrevMonth = startOfLocalDay(monthViewDate).getTime() > startOfLocalDay(minViewMonth).getTime();
  const canNextMonth = startOfLocalDay(monthViewDate).getTime() < startOfLocalDay(maxViewMonth).getTime();

  const selectedDay = coerceSelectedDate(selectedDate);

  useEffect(() => {
    const interval = window.setInterval(() => {
      setSlotClockTick((value) => value + 1);
    }, 30_000);
    return () => window.clearInterval(interval);
  }, []);

  const selectableSlots = useMemo(() => {
    if (!availability?.slots?.length || !selectedDay) return [];
    return availability.slots.filter((s) =>
      isSlotTimeStillSelectable(s.time, selectedDay, bookingState.providerTimezone),
    );
  }, [availability, selectedDay, bookingState.providerTimezone, slotClockTick]);

  const availableCount = useMemo(
    () => selectableSlots.filter((s) => s.available).length,
    [selectableSlots]
  );

  useEffect(() => {
    if (!selectedDay || !bookingState.selectedTimeSlot || !availability?.slots) return;
    const row = availability.slots.find((s) => s.time === bookingState.selectedTimeSlot);
    if (!row) return;
    if (isSlotTimeStillSelectable(row.time, selectedDay, bookingState.providerTimezone)) return;
    updateBookingState({ selectedTimeSlot: null });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedDay, bookingState.selectedTimeSlot, availability?.date, slotClockTick]);

  /** Offering id → duration for group participants (matches OnlineBookingFlowNew maxDur logic). */
  const [offeringDurationById, setOfferingDurationById] = useState<Record<string, number>>({});

  useEffect(() => {
    if (!providerSlug || !bookingState.isGroupBooking || !bookingState.groupParticipants?.length) {
      return;
    }
    let cancelled = false;
    fetcher
      .get<{ data?: Array<{ id?: string; duration_minutes?: number }> }>(
        `/api/public/providers/${encodeURIComponent(providerSlug)}/offerings`
      )
      .then((res) => {
        if (cancelled) return;
        const raw = (res as { data?: unknown }).data ?? res;
        const list = Array.isArray(raw) ? raw : [];
        const next: Record<string, number> = {};
        for (const o of list) {
          if (!o || typeof o !== "object") continue;
          const id = "id" in o && o.id != null ? String(o.id) : "";
          if (!id) continue;
          const d =
            "duration_minutes" in o && typeof (o as { duration_minutes?: unknown }).duration_minutes === "number"
              ? (o as { duration_minutes: number }).duration_minutes
              : 0;
          next[id] = Math.max(0, Number.isFinite(d) ? d : 0);
        }
        setOfferingDurationById(next);
      })
      .catch(() => {
        if (!cancelled) setOfferingDurationById({});
      });
    return () => {
      cancelled = true;
    };
  }, [providerSlug, bookingState.isGroupBooking, bookingState.groupParticipants]);

  const totalDuration = useMemo(() => {
    const slices = slicesFromBookingCart(
      bookingState.selectedServices,
      bookingState.selectedAddons
    );
    const base = availabilityRouteDurationMinutes(slices);
    if (!bookingState.isGroupBooking || !bookingState.groupParticipants?.length) {
      return base;
    }
    const stackMinutes = (ids: string[]) =>
      ids.reduce((sum, id) => sum + (offeringDurationById[id] ?? 0), 0);
    let maxDur = base;
    for (const p of bookingState.groupParticipants) {
      maxDur = Math.max(maxDur, stackMinutes(p.serviceIds));
    }
    return maxDur;
  }, [
    bookingState.selectedServices,
    bookingState.selectedAddons,
    bookingState.isGroupBooking,
    bookingState.groupParticipants,
    offeringDurationById,
  ]);

  const travelBuffer = getTravelBuffer(bookingState.mode, bookingState.address?.travelTimeMinutes);

  const loadAvailability = useCallback(async () => {
    const day = coerceSelectedDate(selectedDate);
    if (!day) return;
    try {
      setIsLoading(true);
      // §Booking-slot-audit 2026-05: format the API `date=` param in the
      // provider business timezone when known so the salon receives the
      // calendar day the customer actually intends to book.
      const dateStr = formatBusinessDayYYYYMMDD(day, bookingState.providerTimezone ?? null);
      const mode = bookingState.mode || "salon";
      const effectiveHoldId = bookingState.holdId || excludeHoldId;
      const holdParam = effectiveHoldId ? `&excludeHoldId=${encodeURIComponent(effectiveHoldId)}` : "";
      const providerParam = bookingState.providerId
          ? `&providerId=${encodeURIComponent(bookingState.providerId)}`
          : "";
      const locationParam =
        mode !== "mobile" && bookingState.selectedLocationId
          ? `&locationId=${encodeURIComponent(bookingState.selectedLocationId)}`
          : "";
      const selectedOfferingIds = [
        ...new Set(bookingState.selectedServices.map((service) => service.id).filter(Boolean)),
      ];
      const serviceParam =
        selectedOfferingIds.length > 1
          ? `&service_ids=${encodeURIComponent(selectedOfferingIds.join(","))}`
          : selectedOfferingIds.length === 1
            ? `&service_id=${encodeURIComponent(selectedOfferingIds[0])}`
            : "";
      const partyParam = bookingState.isGroupBooking
        ? participantServicesQuery(bookingState.groupParticipants)
        : "";
      const addr = bookingState.address;
      const structured = addr?.structuredAddress;
      const addressParam =
        mode === "mobile" && addr?.coordinates
          ? `&latitude=${encodeURIComponent(String(addr.coordinates.lat))}&longitude=${encodeURIComponent(String(addr.coordinates.lng))}${
              structured?.line1 ? `&address_line1=${encodeURIComponent(structured.line1)}` : ""
            }${structured?.city ? `&city=${encodeURIComponent(structured.city)}` : ""}${
              structured?.country ? `&country=${encodeURIComponent(structured.country)}` : ""
            }${structured?.postalCode ? `&postal_code=${encodeURIComponent(structured.postalCode)}` : ""}`
          : "";

      const uniqueStaffIds = [
        ...new Set(
          bookingState.selectedServices
            .map((s) => s.staffId)
            .filter((id): id is string => !!id)
        ),
      ];

      const buildUrl = (sid: string | null) =>
        `/api/availability?staffId=${sid || "any"}&date=${dateStr}&mode=${mode}&duration=${totalDuration}&travelBuffer=${travelBuffer}&audience=public${holdParam}${providerParam}${locationParam}${serviceParam}${partyParam}${addressParam}`;

      if (uniqueStaffIds.length <= 1) {
        const response = await fetcher.get<{ data: AvailabilityData }>(
          buildUrl(uniqueStaffIds[0] ?? null),
          { staleTimeMs: 0 }
        );
        setAvailability(response.data);
      } else {
        // Multiple different staff: fetch each staff's availability in parallel
        // and intersect — a slot is available only if ALL assigned staff are free.
        const results = await Promise.all(
          uniqueStaffIds.map((sid) =>
            fetcher.get<{ data: AvailabilityData }>(buildUrl(sid), { staleTimeMs: 0 })
          )
        );
        const allSlotMaps = results.map((r) => {
          const map = new Map<string, boolean>();
          for (const s of r.data?.slots ?? []) map.set(s.time, s.available);
          return map;
        });
        const baseSlots = results[0]?.data?.slots ?? [];
        const intersected: TimeSlot[] = baseSlots.map((slot) => ({
          ...slot,
          available: allSlotMaps.every((m) => m.get(slot.time) === true),
          ...(!allSlotMaps.every((m) => m.get(slot.time) === true) && slot.available
            ? { reason: t("web.booking.stepCalendar.staffUnavailableReason") }
            : {}),
        }));
        // §Release-audit 2026-04: preserve the first staff's public_slots so
        // the calendar can still persist engine-emitted ISO start/end on
        // selection. The intersection only narrows availability — the
        // underlying wall-clock instant is identical across staff.
        const firstPublic = results[0]?.data?.public_slots ?? [];
        const providerTzForMatch = results[0]?.data?.provider_timezone ?? bookingState.providerTimezone ?? null;
        const intersectedPublic: PublicSlot[] = firstPublic.map((p) => {
          const label = publicSlotLabelInProviderTz(p.start, providerTzForMatch);
          return {
            ...p,
            is_available:
              intersected.find((s) => normalizeHHmmLabel(s.time) === label)?.available ?? false,
          };
        });
        setAvailability({
          date: dateStr,
          slots: intersected,
          public_slots: intersectedPublic,
          provider_timezone: results[0]?.data?.provider_timezone ?? null,
        });
      }
    } catch (error) {
      toast.error(error instanceof FetchError ? error.message : t("web.booking.stepCalendar.loadFailed"));
    } finally {
      setIsLoading(false);
    }
  }, [selectedDate, bookingState.selectedServices, bookingState.mode, bookingState.address, bookingState.isGroupBooking, bookingState.groupParticipants, travelBuffer, totalDuration, excludeHoldId, bookingState.holdId, bookingState.providerId, bookingState.selectedLocationId, maxAdvanceDays, bookingState.providerTimezone, t]);

  const calendarStaffId = useMemo(() => {
    const ids = [
      ...new Set(
        bookingState.selectedServices
          .map((s) => s.staffId)
          .filter((id): id is string => !!id && id !== "any"),
      ),
    ];
    if (ids.length <= 1) return ids[0] ?? "any";
    return ids[0];
  }, [bookingState.selectedServices]);

  const handleNextAvailable = useCallback(async () => {
    const serviceId = bookingState.selectedServices[0]?.id;
    if (!serviceId || !providerSlug) return;

    const today = startOfLocalDay(new Date());
    const fromDay = selectedDay ?? today;
    const startDayOffset =
      fromDay.getTime() <= today.getTime()
        ? 0
        : Math.min(
            maxAdvanceDays - 1,
            Math.floor((startOfLocalDay(fromDay).getTime() - today.getTime()) / 86400000),
          );

    setFindingNext(true);
    try {
      const result = await findNextAvailableDate({
        providerSlug,
        providerTimezone: bookingState.providerTimezone ?? null,
        serviceId,
        staffId: calendarStaffId,
        durationMinutes: totalDuration,
        bufferMinutes: travelBuffer,
        locationId: bookingState.mode === "mobile" ? null : bookingState.selectedLocationId ?? null,
        maxAdvanceDays,
        startDayOffset,
        extraQuery: `${bookingState.mode === "mobile" ? "&location_type=at_home" : "&location_type=at_salon"}${
          bookingState.isGroupBooking ? participantServicesQuery(bookingState.groupParticipants) : ""
        }`,
        fetchAvailability: async (url) => {
          const response = await fetcher.get<{ data: { slots?: AvailabilitySlot[] } }>(url, {
            staleTimeMs: 0,
          });
          return { slots: response.data?.slots ?? [] };
        },
      });
      if (!result) {
        toast.error(t("web.book.flow.noSlotsTwoWeeks"));
        return;
      }
      setSelectedDate(result.date);
      updateBookingState({
        selectedDate: result.date,
        selectedTimeSlot: null,
        selectedSlotStart: null,
        selectedSlotEnd: null,
        selectedSlotAvailableStaffIds: null,
      });
    } finally {
      setFindingNext(false);
    }
  }, [
    bookingState.selectedServices,
    bookingState.isGroupBooking,
    bookingState.groupParticipants,
    bookingState.providerTimezone,
    bookingState.selectedLocationId,
    calendarStaffId,
    maxAdvanceDays,
    providerSlug,
    selectedDay,
    totalDuration,
    travelBuffer,
    t,
    updateBookingState,
  ]);

  useEffect(() => {
    if (selectedDate) loadAvailability();
  }, [selectedDate, loadAvailability, bookingState.availabilityRefreshToken]);

  useEffect(() => {
    if (!selectedDate) return;
    const handleFocus = () => loadAvailability();
    window.addEventListener("focus", handleFocus);

    let unsubscribe: (() => void) | null = null;
    const setupRealtime = async () => {
      try {
        const { getSupabaseClient } = await import("@/lib/supabase/client");
        const { subscribeToBookings } = await import("@/lib/websocket/supabase-realtime");
        const supabase = getSupabaseClient();
        if (bookingState.providerId) {
          unsubscribe = subscribeToBookings(supabase, bookingState.providerId, (event) => {
            if (
              event.type === "booking_created" ||
              event.type === "booking_cancelled" ||
              event.type === "booking_services_changed" ||
              event.type === "availability_changed"
            ) {
              loadAvailability();
            }
          });
        }
      } catch {
        const interval = setInterval(() => loadAvailability(), 30000);
        return () => clearInterval(interval);
      }
    };
    setupRealtime();
    return () => {
      window.removeEventListener("focus", handleFocus);
      if (unsubscribe) unsubscribe();
    };
  }, [selectedDate, bookingState.selectedServices, bookingState.mode, bookingState.providerId, loadAvailability]);

  const handleDateSelect = (date: Date) => {
    setSelectedDate(date);
    updateBookingState({
      selectedDate: date,
      selectedTimeSlot: null,
      selectedSlotStart: null,
      selectedSlotEnd: null,
      selectedSlotAvailableStaffIds: null,
      holdId: null,
      holdExpiresAt: null,
    });
  };

  const handleTimeSelect = (time: string) => {
    // §Release-audit 2026-04: look up the authoritative ISO start/end the
    // engine produced for this label and persist them alongside the HH:MM
    // string. Hold creation and booking POST prefer these over re-deriving
    // the instant from the label + provider TZ, which is the root cause of
    // the "invalid time / slot taken" regression in non-UTC deployments.
    //
    // §Booking-slot-audit 2026-05: matching by `T(HH:mm)` ISO substring was
    // wrong whenever the provider zone is not UTC — a 03:00 SAST slot has
    // ISO `01:00Z`, so the lookup missed and the calendar lost the
    // authoritative `start`/`end`/`available_staff_ids` for early-morning
    // labels. Match on provider-local HH:mm derived from the ISO instead.
    const providerTzForMatch =
      availability?.provider_timezone ?? bookingState.providerTimezone ?? null;
    const wantLabel = normalizeHHmmLabel(time);
    const publicSlot = availability?.public_slots?.find((p) => {
      return publicSlotLabelInProviderTz(p.start, providerTzForMatch) === wantLabel;
    }) ?? null;
    const updates: Partial<BookingState> = {
      selectedTimeSlot: time,
      selectedSlotStart: publicSlot?.start ?? null,
      selectedSlotEnd: publicSlot?.end ?? null,
      selectedSlotAvailableStaffIds: publicSlot?.available_staff_ids ?? null,
    };
    if (time !== bookingState.selectedTimeSlot) {
      updateBookingState({ ...updates, holdId: null, holdExpiresAt: null });
    } else {
      updateBookingState(updates);
    }
  };

  // Auto-scroll date strip so selected date is centred
  useEffect(() => {
    if (!stripScrollRef.current || !selectedDay) return;
    const strip = stripScrollRef.current;
    const btn = strip.querySelector<HTMLElement>("[data-selected-date='true']");
    if (!btn) return;
    const btnLeft = btn.offsetLeft;
    const btnWidth = btn.offsetWidth;
    const stripWidth = strip.clientWidth;
    strip.scrollTo({ left: btnLeft - stripWidth / 2 + btnWidth / 2, behavior: "smooth" });
  }, [selectedDay]);

  const stripCount = Math.min(maxAdvanceDays, STRIP_DAYS);
  const stripDates: Date[] = [];
  for (let i = 0; i < stripCount; i++) {
    const date = new Date(today);
    date.setDate(today.getDate() + i);
    stripDates.push(date);
  }

  const year = monthViewDate.getFullYear();
  const month = monthViewDate.getMonth();
  const firstDay = new Date(year, month, 1);
  const lastDay = new Date(year, month + 1, 0);
  const startPad = firstDay.getDay();
  const daysInMonth = lastDay.getDate();
  const monthDays: (Date | null)[] = [];
  for (let i = 0; i < startPad; i++) monthDays.push(null);
  for (let d = 1; d <= daysInMonth; d++) monthDays.push(new Date(year, month, d));

  return (
    <div className="px-4 py-6 space-y-7">

      {/* ── Header ── */}
      <div>
        <div className="flex items-center gap-2 mb-1">
          <div className="w-8 h-8 rounded-xl bg-primary/10 flex items-center justify-center">
            <CalendarDays className="w-4 h-4 text-primary" />
          </div>
          <h2 className="text-xl font-bold text-gray-900">
            {t("booking.selectDateTime")}
          </h2>
        </div>
        <p className="text-sm text-gray-500 ms-10">
          {t("web.booking.stepCalendar.subtitle")}
        </p>
        {totalDuration > 0 && (
          <div className="ms-10 mt-2 inline-flex items-center gap-1.5 rounded-full bg-primary/8 px-3 py-1 text-xs font-medium text-primary">
            <Clock className="w-3 h-3" />
            {t("web.booking.stepCalendar.appointmentDuration", { duration: formatDuration(totalDuration, t) })}
          </div>
        )}
        {bookingState.mode === "mobile" && (
          <motion.div
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0 }}
            className="mt-3 flex items-start gap-2.5 rounded-2xl bg-blue-50 border border-blue-100 px-4 py-3"
          >
            <MapPin className="w-4 h-4 text-blue-500 mt-0.5 shrink-0" />
            <div>
              <p className="text-sm font-semibold text-blue-900">{t("web.booking.stepCalendar.houseCall")}</p>
              <p className="text-xs text-blue-600 mt-0.5">
                {t("web.booking.stepCalendar.houseCallBuffer", { minutes: travelBuffer })}
              </p>
            </div>
          </motion.div>
        )}
      </div>

      {/* ── Date Strip ── */}
      <div>
        <div className="flex items-center justify-between mb-3">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-gray-400">
            {t("booking.selectDate")}
          </h3>
          <button
            type="button"
            onClick={() => {
              const base = selectedDay ?? today;
              setMonthViewDate(new Date(base.getFullYear(), base.getMonth(), 1));
              setShowMonthCalendar(true);
            }}
            className="flex items-center gap-1 text-xs font-medium text-primary hover:text-primary/80 transition-colors rounded-lg px-2 py-1.5 hover:bg-primary/6 min-h-[36px]"
          >
            <CalendarDays className="w-3.5 h-3.5" />
            {t("web.booking.stepCalendar.fullMonth")}
          </button>
        </div>

        <div
          ref={stripScrollRef}
          className="flex gap-2 overflow-x-auto scrollbar-hide pb-2 -mx-1 px-1 snap-x snap-mandatory"
        >
          {stripDates.map((date) => {
            const isSelected = selectedDay?.toDateString() === date.toDateString();
            const isToday = date.toDateString() === today.toDateString();
            const isPast = startOfLocalDay(date).getTime() < today.getTime() && !isToday;
            const afterLast = startOfLocalDay(date).getTime() > startOfLocalDay(lastSelectableDay).getTime();
            const disabled = isPast || afterLast;

            return (
              <motion.button
                key={date.toISOString()}
                type="button"
                data-testid="calendar-day"
                data-selected-date={isSelected ? "true" : undefined}
                onClick={() => !disabled && handleDateSelect(date)}
                disabled={disabled}
                whileTap={!disabled ? { scale: 0.95 } : undefined}
                className={`snap-start shrink-0 flex flex-col items-center justify-center w-[72px] py-3 rounded-2xl border-2 transition-all duration-200 select-none ${
                  isSelected
                    ? "border-primary bg-primary text-white shadow-lg shadow-primary/30"
                    : disabled
                      ? "border-transparent bg-gray-50 opacity-35 cursor-not-allowed"
                      : isToday
                        ? "border-primary/30 bg-primary/5 hover:border-primary/60"
                        : "border-gray-100 bg-white hover:border-gray-300 hover:shadow-sm"
                }`}
                aria-label={t("web.booking.stepCalendar.selectDateAria", { date: formatDate(date) })}
                aria-pressed={isSelected}
              >
                <span
                  className={`text-[10px] font-semibold uppercase tracking-wide mb-0.5 ${
                    isSelected ? "text-white/70" : isToday ? "text-primary" : "text-gray-400"
                  }`}
                >
                  {isToday ? t("web.booking.stepCalendar.today") : t(`web.booking.stepCalendar.weekday.${WEEKDAY_KEYS[date.getDay()]}`)}
                </span>
                <span
                  className={`text-xl font-bold leading-none ${
                    isSelected ? "text-white" : "text-gray-900"
                  }`}
                >
                  {date.getDate()}
                </span>
                <span
                  className={`text-[10px] mt-0.5 ${
                    isSelected ? "text-white/70" : "text-gray-400"
                  }`}
                >
                  {t(`web.booking.stepCalendar.monthShort.${MONTH_KEYS[date.getMonth()]}`)}
                </span>
              </motion.button>
            );
          })}
        </div>
      </div>

      {/* ── Month Calendar Modal ── */}
      <AnimatePresence>
        {showMonthCalendar && (
          <motion.div
            className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-4 bg-black/50 backdrop-blur-sm"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => setShowMonthCalendar(false)}
          >
            <motion.div
              className="w-full max-w-sm rounded-3xl bg-white shadow-2xl overflow-hidden"
              initial={{ opacity: 0, scale: 0.95, y: 20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 20 }}
              transition={{ type: "spring", damping: 28, stiffness: 340 }}
              onClick={(e) => e.stopPropagation()}
            >
              {/* Modal header */}
              <div className="flex items-center justify-between px-5 pt-5 pb-4">
                <button
                  type="button"
                  onClick={() => canPrevMonth && setMonthViewDate((p) => new Date(p.getFullYear(), p.getMonth() - 1, 1))}
                  disabled={!canPrevMonth}
                  className="w-9 h-9 flex items-center justify-center rounded-full hover:bg-gray-100 disabled:opacity-30 disabled:pointer-events-none transition-colors"
                  aria-label={t("web.a11y.previousMonth")}
                >
                  <ChevronLeft className="w-5 h-5" />
                </button>
                <span className="font-bold text-gray-900 text-base">
                  {t(`web.booking.stepCalendar.month.${MONTH_KEYS[month]}`)} {year}
                </span>
                <button
                  type="button"
                  onClick={() => canNextMonth && setMonthViewDate((p) => new Date(p.getFullYear(), p.getMonth() + 1, 1))}
                  disabled={!canNextMonth}
                  className="w-9 h-9 flex items-center justify-center rounded-full hover:bg-gray-100 disabled:opacity-30 disabled:pointer-events-none transition-colors"
                  aria-label={t("web.a11y.nextMonth")}
                >
                  <ChevronRight className="w-5 h-5" />
                </button>
              </div>

              {/* Weekday labels */}
              <div className="grid grid-cols-7 px-4 pb-2">
                {WEEKDAY_KEYS.map((w) => (
                  <div key={w} className="text-center text-[11px] font-semibold text-gray-400 py-1">
                    {t(`web.booking.stepCalendar.weekday.${w}`)}
                  </div>
                ))}
              </div>

              {/* Day grid */}
              <div className="grid grid-cols-7 px-4 pb-5 gap-y-1">
                {monthDays.map((d, i) => {
                  if (!d) return <div key={i} />;
                  const dayStart = startOfLocalDay(d);
                  const outOfRange =
                    dayStart.getTime() < today.getTime() ||
                    dayStart.getTime() > startOfLocalDay(lastSelectableDay).getTime();
                  const isSelected = selectedDay?.toDateString() === d.toDateString();
                  const isTodayCell = d.toDateString() === today.toDateString();
                  return (
                    <button
                      key={i}
                      type="button"
                      disabled={outOfRange}
                      onClick={() => {
                        if (outOfRange) return;
                        handleDateSelect(d);
                        setShowMonthCalendar(false);
                      }}
                      className={`relative mx-auto w-9 h-9 flex items-center justify-center rounded-xl text-sm font-medium transition-all ${
                        outOfRange
                          ? "opacity-25 cursor-not-allowed text-gray-400"
                          : isSelected
                            ? "bg-primary text-white shadow-md shadow-primary/40"
                            : isTodayCell
                              ? "bg-primary/10 text-primary font-bold"
                              : "hover:bg-gray-100 text-gray-900"
                      }`}
                    >
                      {d.getDate()}
                      {isTodayCell && !isSelected && (
                        <span className="absolute bottom-1 left-1/2 -translate-x-1/2 w-1 h-1 rounded-full bg-primary" />
                      )}
                    </button>
                  );
                })}
              </div>

              <div className="px-5 pb-5">
                <button
                  type="button"
                  onClick={() => setShowMonthCalendar(false)}
                  className="w-full py-3 rounded-2xl bg-gray-100 text-sm font-semibold text-gray-700 hover:bg-gray-200 transition-colors"
                >
                  {t("common.close")}
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ── Time Slots ── */}
      <AnimatePresence mode="wait">
        {selectedDay && (
          <motion.div
            key={selectedDay.toDateString()}
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            transition={{ duration: 0.22 }}
            className="space-y-4"
          >
            {/* Section header */}
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-sm font-bold text-gray-900">
                  {t("web.booking.stepCalendar.dateHeading", {
                    weekday: t(`web.booking.stepCalendar.weekdayLong.${WEEKDAY_KEYS[selectedDay.getDay()]}`),
                    month: t(`web.booking.stepCalendar.month.${MONTH_KEYS[selectedDay.getMonth()]}`),
                    day: selectedDay.getDate(),
                  })}
                </h3>
                {!isLoading && availability && (
                  <p className="text-xs text-gray-400 mt-0.5">
                    {availableCount === 0
                      ? t("web.booking.stepCalendar.noSlotsAvailable")
                      : t("web.booking.stepCalendar.slotsAvailable", { count: availableCount })}
                  </p>
                )}
              </div>
              {/* Legend */}
              {!isLoading && availableCount > 0 && (
                <div className="flex items-center gap-2 text-[11px] text-gray-400">
                  <span className="flex items-center gap-1">
                    <span className="w-2 h-2 rounded-full bg-green-400" />
                    {t("web.booking.stepCalendar.legendOpen")}
                  </span>
                  <span className="flex items-center gap-1">
                    <span className="w-2 h-2 rounded-full bg-red-300" />
                    {t("web.booking.stepCalendar.legendTaken")}
                  </span>
                </div>
              )}
            </div>

            {isLoading ? (
              <div className="space-y-5">
                {(["morning", "afternoon"] as const).map((period) => (
                  <div key={period}>
                    <div className="h-4 w-20 rounded-full bg-gray-100 animate-pulse mb-3" />
                    <SlotSkeleton />
                  </div>
                ))}
              </div>
            ) : selectableSlots.length > 0 ? (
              <div className="space-y-6">
                {(["morning", "afternoon", "evening"] as const).map((period) => {
                  const { Icon, gradient } = PERIOD_CONFIG[period];
                  const groupSlots = selectableSlots.filter((s) => slotTimePeriod(s.time) === period);
                  if (groupSlots.length === 0) return null;
                  const groupAvailCount = groupSlots.filter((s) => s.available).length;

                  return (
                    <motion.div
                      key={period}
                      initial={{ opacity: 0, y: 8 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{ delay: period === "morning" ? 0 : period === "afternoon" ? 0.06 : 0.12 }}
                    >
                      {/* Period header */}
                      <div className="flex items-center gap-2 mb-3">
                        <div className={`w-6 h-6 rounded-lg bg-gradient-to-br ${gradient} flex items-center justify-center`}>
                          <Icon className="w-3.5 h-3.5 text-white" />
                        </div>
                        <span className="text-xs font-bold uppercase tracking-wider text-gray-600">{t(`web.booking.stepCalendar.period.${period}`)}</span>
                        <span className="ms-auto text-xs text-gray-400 font-medium">
                          {t("web.booking.stepCalendar.openCount", { count: groupAvailCount })}
                        </span>
                      </div>

                      {/* Slot pills */}
                      <div className="flex flex-wrap gap-2">
                        {groupSlots.map((slot) => {
                          const isSelected = bookingState.selectedTimeSlot === slot.time;
                          const isUnavailable = !slot.available;

                          return (
                            <motion.button
                              key={slot.time}
                              type="button"
                              data-testid={isUnavailable ? undefined : "time-slot"}
                              onClick={() => !isUnavailable && handleTimeSelect(slot.time)}
                              disabled={isUnavailable}
                              whileTap={!isUnavailable ? { scale: 0.92 } : undefined}
                              title={isUnavailable && slot.reason ? slot.reason : undefined}
                              aria-label={isUnavailable ? t("web.booking.stepCalendar.slotUnavailableAria", { time: formatTime(slot.time) }) : t("web.booking.stepCalendar.selectTimeAria", { time: formatTime(slot.time) })}
                              aria-pressed={isSelected}
                              className={`relative h-10 px-4 rounded-full text-sm font-semibold border transition-all duration-150 select-none ${
                                isSelected
                                  ? "bg-primary border-primary text-white shadow-lg shadow-primary/35 scale-105"
                                  : isUnavailable
                                    ? "border-red-200 bg-red-50/60 text-red-300 cursor-not-allowed line-through text-xs"
                                    : "border-green-200 bg-green-50 text-green-800 hover:bg-green-100 hover:border-green-400 hover:shadow-sm"
                              }`}
                            >
                              {formatTime(slot.time)}
                              {isSelected && (
                                <motion.span
                                  layoutId="slot-check"
                                  className="absolute -top-1 -right-1 w-4 h-4 rounded-full bg-white flex items-center justify-center shadow-sm"
                                >
                                  <CheckCircle2 className="w-3.5 h-3.5 text-primary fill-primary" />
                                </motion.span>
                              )}
                            </motion.button>
                          );
                        })}
                      </div>
                    </motion.div>
                  );
                })}
              </div>
            ) : (
              /* Empty state */
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                className="py-10 flex flex-col items-center text-center"
              >
                <div className="w-16 h-16 rounded-2xl bg-gray-100 flex items-center justify-center mb-4">
                  <CalendarDays className="w-8 h-8 text-gray-300" />
                </div>
                <p className="font-semibold text-gray-700">{t("web.booking.stepCalendar.noSlotsForDay")}</p>
                <p className="text-sm text-gray-400 mt-1 max-w-[200px]">
                  {t("web.booking.stepCalendar.noSlotsHint")}
                </p>
                <div className="mt-4 flex flex-col gap-2 w-full max-w-xs">
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={findingNext || bookingState.selectedServices.length === 0}
                    onClick={() => void handleNextAvailable()}
                  >
                    {findingNext ? t("common.loading") : t("web.book.engine.nextAvailableSlot")}
                  </Button>
                </div>
                {allowOnlineWaitlist &&
                  bookingState.providerId &&
                  bookingState.selectedServices.length > 0 && (
                  <div className="mt-5">
                    <AddToWaitlistButton
                      providerId={bookingState.providerId}
                      serviceId={bookingState.selectedServices[0]?.id}
                      staffId={bookingState.selectedServices[0]?.staffId}
                      preferredDate={selectedDay}
                      onSuccess={() => toast.success(t("web.booking.stepCalendar.waitlistAdded"))}
                      variant="outline"
                      size="default"
                      className="mx-auto"
                    />
                  </div>
                )}
              </motion.div>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      {/* ── Selection confirmation banner ── */}
      <AnimatePresence>
        {bookingState.selectedTimeSlot && selectedDay && (
          <motion.div
            initial={{ opacity: 0, y: 16, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 10, scale: 0.97 }}
            transition={{ type: "spring", damping: 24, stiffness: 300 }}
            className="rounded-2xl overflow-hidden border border-primary/20"
          >
            <div className="bg-gradient-to-r from-primary/8 to-primary/4 px-4 py-3.5 flex items-center gap-3">
              <div className="w-9 h-9 rounded-xl bg-primary flex items-center justify-center shrink-0">
                <Sparkles className="w-4 h-4 text-white" />
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-sm font-bold text-gray-900 truncate">
                  {t("web.booking.stepCalendar.dateHeadingShort", {
                    weekday: t(`web.booking.stepCalendar.weekdayLong.${WEEKDAY_KEYS[selectedDay.getDay()]}`),
                    month: t(`web.booking.stepCalendar.monthShort.${MONTH_KEYS[selectedDay.getMonth()]}`),
                    day: selectedDay.getDate(),
                  })}
                  {" · "}
                  {formatTime(bookingState.selectedTimeSlot)}
                </p>
                <p className="text-xs text-gray-500 mt-0.5">
                  {t("web.booking.stepCalendar.nextToContinue", { duration: formatDuration(totalDuration, t) })}
                </p>
              </div>
              <CheckCircle2 className="w-5 h-5 text-primary shrink-0" />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
