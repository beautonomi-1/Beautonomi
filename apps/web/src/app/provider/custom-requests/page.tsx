"use client";

import { useTranslation } from "@beautonomi/i18n";

import React, { useEffect, useMemo, useState } from "react";
import RoleGuard from "@/components/auth/RoleGuard";
import { fetcher, FetchError, FetchTimeoutError } from "@/lib/http/fetcher";
import LoadingTimeout from "@/components/ui/loading-timeout";
import EmptyState from "@/components/ui/empty-state";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "sonner";
import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";
import { useConfigBundle } from "@/providers/ConfigBundleProvider";
import { useProviderPortal } from "@/providers/provider-portal/ProviderPortalProvider";

type RequestItem = {
  id: string;
  description: string;
  status: string;
  declined_reason?: string | null;
  created_at: string;
  preferred_start_at?: string | null;
  duration_minutes?: number | null;
  budget_min?: number | null;
  budget_max?: number | null;
  location_type?: string;
  customer?: { id: string; full_name?: string | null; email?: string | null; avatar_url?: string | null };
  offers?: Array<{ id: string; status: string; price: number; currency: string; created_at: string; expiration_at?: string | null; booking_id?: string | null; change_request_note?: string | null }>;
  attachments?: Array<{ id: string; url: string }>;
};

type AvailableSlotRow = { time: string; available?: boolean };

function toDateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function fromDateTimeLocal(value: string): { date: string; time: string } {
  const [date, rawTime] = value.split("T");
  return { date: date || toDateKey(new Date()), time: (rawTime || "10:00").slice(0, 5) };
}

function toDateTimeLocal(date: string, time: string): string {
  return `${date}T${time.slice(0, 5)}`;
}

export default function ProviderCustomRequestsPage() {
  const { t } = useTranslation();
  const { bundle } = useConfigBundle();
  const { selectedLocationId } = useProviderPortal();
  const tenantCurrency = bundle?.meta?.tenant_region?.default_currency ?? LAST_RESORT_CURRENCY;
  const [items, setItems] = useState<RequestItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<RequestItem | null>(null);
  const [offerOpen, setOfferOpen] = useState(false);

  const [price, setPrice] = useState<string>("");
  const [durationMinutes, setDurationMinutes] = useState<number>(60);
  const [expirationAt, setExpirationAt] = useState<string>("");
  const [scheduledAt, setScheduledAt] = useState<string>("");
  const [notes, setNotes] = useState<string>("");
  const [travelFee, setTravelFee] = useState<string>("");
  const [staffId, setStaffId] = useState<string | null>(null);
  const [locationId, setLocationId] = useState<string | null>(null);
  const [staffMembers, setStaffMembers] = useState<Array<{ id: string; name: string }>>([]);
  const [locations, setLocations] = useState<Array<{ id: string; name: string }>>([]);
  const [availableSlots, setAvailableSlots] = useState<AvailableSlotRow[]>([]);
  const [loadingSlots, setLoadingSlots] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Offer detail sheet
  const [offerDetailOpen, setOfferDetailOpen] = useState(false);
  const [offerDetailLoading, setOfferDetailLoading] = useState(false);
  const [offerDetailData, setOfferDetailData] = useState<Record<string, any> | null>(null);
  const [editingOfferId, setEditingOfferId] = useState<string | null>(null);

  const openOfferDetail = async (offerId: string) => {
    setOfferDetailOpen(true);
    setOfferDetailLoading(true);
    setOfferDetailData(null);
    try {
      const res = await fetcher.get<{ data: Record<string, any> }>(`/api/provider/custom-offers/${offerId}`);
      setOfferDetailData(res.data);
    } catch {
      toast.error(t("web.provider.pages.custom-requests.failedToLoadOfferDetails"));
      setOfferDetailOpen(false);
    } finally {
      setOfferDetailLoading(false);
    }
  };

  const load = async () => {
    try {
      setIsLoading(true);
      setError(null);
      const locQ = selectedLocationId ? `?location_id=${encodeURIComponent(selectedLocationId)}` : "";
      const res = await fetcher.get<{ data: RequestItem[] }>(`/api/provider/custom-requests${locQ}`);
      setItems(res.data || []);
    } catch (err) {
      const errorMessage =
        err instanceof FetchTimeoutError
          ? t("web.provider.common.requestTimeout")
          : err instanceof FetchError
          ? err.message
          : t("web.provider.pages.custom-requests.failedToLoad");
      setError(errorMessage);
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, [selectedLocationId]);

  const loadOfferRefs = async (houseCall = false) => {
    const [staffRes, locationsRes] = await Promise.allSettled([
      fetcher.get<{ data: Array<{ id: string; name: string }> }>(
        houseCall || !selectedLocationId
          ? "/api/provider/team"
          : `/api/provider/team?location_id=${encodeURIComponent(selectedLocationId)}`,
      ),
      fetcher.get<{ data: Array<{ id: string; name: string }> }>("/api/provider/locations"),
    ]);
    if (staffRes.status === "fulfilled") setStaffMembers(staffRes.value.data || []);
    if (locationsRes.status === "fulfilled") setLocations(locationsRes.value.data || []);
  };

  const openOffer = (req: RequestItem, editOfferId?: string) => {
    setSelected(req);
    setEditingOfferId(editOfferId ?? null);
    if (editOfferId) {
      const offer = req.offers?.find((o) => o.id === editOfferId);
      if (offer) {
        setPrice(String(offer.price ?? ""));
        setDurationMinutes(Number(req.duration_minutes || 60));
        const exp = new Date();
        exp.setDate(exp.getDate() + 2);
        setExpirationAt(exp.toISOString().slice(0, 16));
        setNotes("");
        setTravelFee("");
        setStaffId(null);
        setLocationId(null);
        const preferred = req.preferred_start_at ? new Date(req.preferred_start_at) : new Date();
        if (!Number.isFinite(preferred.getTime()) || preferred.getTime() < Date.now()) preferred.setHours(preferred.getHours() + 1, 0, 0, 0);
        setScheduledAt(preferred.toISOString().slice(0, 16));
        setOfferOpen(true);
        void loadOfferRefs(req.location_type === "at_home");
        return;
      }
    }
    setPrice("");
    setDurationMinutes(Number(req.duration_minutes || 60));
    const exp = new Date();
    exp.setDate(exp.getDate() + 2);
    setExpirationAt(exp.toISOString().slice(0, 16));
    setNotes("");
    setTravelFee("");
    setStaffId(null);
    setLocationId(null);
    const preferred = req.preferred_start_at ? new Date(req.preferred_start_at) : new Date();
    if (!Number.isFinite(preferred.getTime()) || preferred.getTime() < Date.now()) preferred.setHours(preferred.getHours() + 1, 0, 0, 0);
    setScheduledAt(preferred.toISOString().slice(0, 16));
    void loadOfferRefs(req.location_type === "at_home");
  };

  const declineRequest = async (requestId: string) => {
    const reason = window.prompt(t("web.provider.pages.custom-requests.optionalDeclineReason"));
    if (reason === null) return;
    try {
      await fetcher.post(`/api/provider/custom-requests/${requestId}/decline`, {
        reason: reason.trim() || null,
      });
      toast.success(t("web.provider.pages.custom-requests.requestDeclined"));
      await load();
    } catch (e) {
      toast.error(e instanceof FetchError ? e.message : t("web.provider.pages.custom-requests.failedToDecline"));
    }
  };

  const dateOptions = useMemo(() => {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return Array.from({ length: 14 }, (_, i) => {
      const d = new Date(today);
      d.setDate(today.getDate() + i);
      return d;
    });
  }, []);
  const selectedSlotParts = fromDateTimeLocal(scheduledAt || toDateTimeLocal(toDateKey(new Date()), "10:00"));

  useEffect(() => {
    if (!offerOpen || !selected) return;
    const duration = Number(durationMinutes || 60);
    if (!Number.isFinite(duration) || duration < 15) return;
    let cancelled = false;
    setLoadingSlots(true);
    const params = new URLSearchParams({
      date: selectedSlotParts.date,
      duration_minutes: String(duration),
      mode: selected.location_type === "at_home" ? "mobile" : "salon",
      travel_buffer: selected.location_type === "at_home" ? "30" : "0",
    });
    if (staffId) params.set("staff_ids", staffId);
    if (selected.location_type !== "at_home" && locationId) params.set("location_id", locationId);
    fetcher
      .get<{ data?: { slots?: string[]; slot_grid?: AvailableSlotRow[] } }>(`/api/provider/bookings/available-slots?${params.toString()}`)
      .then((res) => {
        if (cancelled) return;
        const grid = res.data?.slot_grid;
        const rows = Array.isArray(grid) && grid.length > 0
          ? grid
          : (res.data?.slots ?? []).map((time) => ({ time, available: true }));
        setAvailableSlots(rows);
        const available = rows.filter((slot) => slot.available !== false).map((slot) => slot.time.slice(0, 5));
        if (available.length > 0 && !available.includes(selectedSlotParts.time)) {
          setScheduledAt(toDateTimeLocal(selectedSlotParts.date, available[0]));
        }
      })
      .catch(() => {
        if (!cancelled) setAvailableSlots([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingSlots(false);
      });
    return () => {
      cancelled = true;
    };
  }, [durationMinutes, locationId, offerOpen, selected, selectedSlotParts.date, selectedSlotParts.time, staffId]);

  const offerValidationHint = useMemo(() => {
    if (price.trim() === "" || Number.isNaN(Number(price)) || Number(price) < 0) {
      return t("web.provider.pages.custom-requests.enterValidPrice");
    }
    const dm = Number(durationMinutes);
    if (!Number.isFinite(dm) || dm < 15 || dm > 480) {
      return t("web.provider.pages.custom-requests.durationRange");
    }
    if (!expirationAt.trim()) return t("web.provider.pages.custom-requests.selectWhenExpires");
    const exp = new Date(expirationAt);
    if (!Number.isFinite(exp.getTime()) || exp.getTime() <= Date.now()) {
      return t("web.provider.pages.custom-requests.expirationInFuture");
    }
    return null;
  }, [price, durationMinutes, expirationAt, t]);

  const canSubmitOffer = offerValidationHint === null;

  const sendOffer = async () => {
    if (!selected || !canSubmitOffer) return;
    try {
      setIsSubmitting(true);
      const payload: Record<string, unknown> = {
        price: Number(price || 0),
        currency: tenantCurrency,
        duration_minutes: Number(durationMinutes || 60),
        expiration_at: expirationAt,
        notes: notes || null,
        scheduled_at: scheduledAt ? new Date(scheduledAt).toISOString() : null,
        staff_id: staffId || null,
        location_id: selected.location_type !== "at_home" ? locationId || null : null,
      };
      if (selected.location_type === "at_home" && travelFee.trim() !== "") {
        const fee = Number(travelFee);
        if (!Number.isNaN(fee) && fee >= 0) payload.travel_fee = fee;
      }
      if (editingOfferId) {
        await fetcher.patch(`/api/provider/custom-offers/${editingOfferId}`, payload);
        toast.success(t("web.provider.pages.custom-requests.offerUpdated"));
      } else {
        await fetcher.post(`/api/provider/custom-requests/${selected.id}/offers`, payload);
        toast.success(t("web.provider.pages.custom-requests.offerSent"));
      }
      setOfferOpen(false);
      setEditingOfferId(null);
      await load();
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : t("web.provider.pages.custom-requests.failedToSendOffer"));
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <RoleGuard allowedRoles={["provider_owner", "provider_staff"]}>
      <div className="container mx-auto px-4 py-8">
        <div className="mb-6">
          <h1 className="text-3xl font-semibold mb-2">{t("web.provider.pages.custom-requests.title")}</h1>
          <p className="text-gray-600">{t("web.provider.pages.custom-requests.subtitle")}</p>
        </div>

        {isLoading ? (
          <LoadingTimeout loadingMessage={t("web.provider.pages.custom-requests.loading")} />
        ) : error ? (
          <EmptyState title={t("web.provider.pages.custom-requests.failedToLoadTitle")} description={error} action={{ label: t("web.provider.common.retry"), onClick: load }} />
        ) : items.length === 0 ? (
          <EmptyState title={t("web.provider.pages.custom-requests.noRequestsYet")} description={t("web.provider.pages.custom-requests.noRequestsHint")} />
        ) : (
          <div className="space-y-4">
            {items.map((r) => (
              <div key={r.id} className="bg-white border rounded-lg p-4">
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0">
                    <div className="text-sm text-gray-600">
                      {r.customer?.full_name || r.customer?.email || t("web.provider.common.customer")} •{" "}
                      <span className="capitalize">{r.status}</span>
                    </div>
                    <div className="font-medium mt-1 break-words">{r.description}</div>
                    {r.status === "declined" && r.declined_reason ? (
                      <div className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg p-2 mt-2">
{t("web.provider.pages.custom-requests.declined", { reason: r.declined_reason })}
                      </div>
                    ) : null}
                    <div className="text-sm text-gray-600 mt-2">
                      {r.preferred_start_at ? t("web.provider.pages.custom-requests.preferred", { value: new Date(r.preferred_start_at).toLocaleString() }) : t("web.provider.pages.custom-requests.preferredNotSet")} •{" "}
                      {r.location_type || "at_salon"}
                      {r.budget_min != null || r.budget_max != null ? ` • ${t("web.provider.pages.custom-requests.budget", { currency: tenantCurrency, min: r.budget_min ?? "0", max: r.budget_max ?? "∞" })}` : ""}
                    </div>
                  </div>
                  <div className="flex gap-2 shrink-0">
                    {["pending", "offered"].includes(r.status) &&
                      !r.offers?.some((o) =>
                        ["payment_pending", "paid", "finalize_failed", "accepted"].includes(
                          String(o.status || "").toLowerCase(),
                        ),
                      ) && (
                      <>
                        <Button variant="outline" onClick={() => openOffer(r)}>
                          {t("web.provider.pages.custom-requests.sendOffer")}
                        </Button>
                        <Button variant="outline" className="text-red-600 border-red-200 hover:bg-red-50" onClick={() => void declineRequest(r.id)}>
                          {t("web.provider.pages.custom-requests.decline")}
                        </Button>
                      </>
                    )}
                  </div>
                </div>
                {r.offers && r.offers.length > 0 ? (
                  <div className="mt-3 space-y-2">
                    {r.offers.map((o) => {
                      const st = String(o.status || "pending").toLowerCase();
                      const pastExpiration = !!o.expiration_at && new Date(o.expiration_at).getTime() <= Date.now();
                      const isPaid = st === "paid" || (st === "accepted" && !!o.booking_id);
                      const isWithdrawn = st === "withdrawn";
                      const isDeclined = st === "declined";
                      const isFinalizeFailed = st === "finalize_failed";
                      const isExpired =
                        st === "expired" ||
                        (pastExpiration && !isPaid && !isFinalizeFailed && !isWithdrawn && !isDeclined);
                      const isPaymentPending = st === "payment_pending" && !isExpired;
                      const isChangesRequested = st === "changes_requested" && !isExpired;
                      const badgeClass = isPaid
                        ? "bg-emerald-100 text-emerald-700 border border-emerald-200"
                        : isFinalizeFailed
                          ? "bg-red-100 text-red-700 border border-red-200"
                          : isWithdrawn || isDeclined
                            ? "bg-slate-100 text-slate-500 border border-slate-200"
                            : isExpired
                              ? "bg-amber-100 text-amber-700 border border-amber-200"
                              : isPaymentPending
                                ? "bg-yellow-100 text-yellow-700 border border-yellow-200"
                                : isChangesRequested
                                  ? "bg-indigo-100 text-indigo-700 border border-indigo-200"
                                  : "bg-blue-50 text-blue-700 border border-blue-200";
                      const badgeLabel = isPaid
                        ? t("web.provider.pages.custom-requests.booked")
                        : isFinalizeFailed
                          ? t("web.provider.pages.custom-requests.statusNeedsSupport")
                          : isWithdrawn
                            ? t("web.provider.pages.custom-requests.withdrawn")
                            : isDeclined
                              ? t("web.provider.pages.custom-requests.statusDeclined")
                              : isExpired
                                ? t("web.provider.pages.custom-requests.expired")
                                : isPaymentPending
                                  ? t("web.provider.pages.custom-requests.statusPaymentInProgress")
                                  : isChangesRequested
                                    ? t("web.provider.pages.custom-requests.changesRequested")
                                    : t("web.provider.common.status.pending");
                      return (
                        <div
                          key={o.id}
                          className="border rounded-md p-3 flex items-center justify-between gap-3 cursor-pointer hover:bg-gray-50 transition-colors"
                          onClick={() => openOfferDetail(o.id)}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2 mb-1">
                              <span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${badgeClass}`}>{badgeLabel}</span>
                            </div>
                            <div className="text-sm font-medium">{o.currency} {o.price}</div>
                            {isChangesRequested && o.change_request_note ? (
                              <div className="text-xs text-indigo-700 mt-1 bg-indigo-50 rounded px-2 py-1">{o.change_request_note}</div>
                            ) : null}
<div className="text-[11px] text-gray-400 mt-0.5">{t("web.provider.pages.custom-requests.tapForDetails")}</div>
                          </div>
                        </div>
                      );
                    })}
                    {/* All-withdrawn/expired nudge */}
                    {r.offers.every((o) => ["withdrawn", "expired"].includes(String(o.status || "").toLowerCase())) &&
                      ["pending", "offered"].includes(r.status) && (
                        <div className="text-sm text-blue-700 bg-blue-50 border border-blue-200 rounded-lg p-3 flex items-start gap-2">
                          <span className="mt-0.5 shrink-0">ℹ</span>
<span>{t("web.provider.pages.custom-requests.allOffersWithdrawn")}</span>
                        </div>
                      )}
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        )}

        <Dialog open={offerOpen} onOpenChange={setOfferOpen}>
          <DialogContent className="max-w-lg">
            <DialogHeader>
              <DialogTitle>{t("web.provider.pages.custom-requests.sendCustomOffer")}</DialogTitle>
            </DialogHeader>
            <div className="space-y-4">
              <div className="space-y-2">
                <Label>{t("web.provider.pages.custom-requests.price", { currency: tenantCurrency })}</Label>
                <Input type="number" min={0} value={price} onChange={(e) => setPrice(e.target.value)} />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-2">
                  <Label>{t("web.provider.pages.custom-requests.durationMinutes")}</Label>
                  <Input type="number" min={15} step={15} value={durationMinutes} onChange={(e) => setDurationMinutes(Number(e.target.value))} />
                </div>
                <div className="space-y-2">
                  <Label>{t("web.provider.pages.custom-requests.expiration")}</Label>
                  <Input type="datetime-local" value={expirationAt} onChange={(e) => setExpirationAt(e.target.value)} />
                </div>
              </div>
              {selected?.location_type === "at_home" && (
                <div className="space-y-2">
                  <Label>{t("web.provider.pages.custom-requests.travelFeeOptional", { currency: tenantCurrency })}</Label>
                  <Input
                    type="number"
                    min={0}
                    step="0.01"
                    value={travelFee}
                    onChange={(e) => setTravelFee(e.target.value)}
                    placeholder="0"
                  />
                </div>
              )}
              {selected?.location_type !== "at_home" && locations.length > 0 && (
                <div className="space-y-2">
                  <Label>{t("web.provider.pages.custom-requests.venueOptional")}</Label>
                  <div className="flex flex-wrap gap-2">
                    {locations.map((loc) => {
                      const active = locationId === loc.id;
                      return (
                        <button
                          key={loc.id}
                          type="button"
                          onClick={() => setLocationId(active ? null : loc.id)}
                          className={`rounded-full border px-3 py-1.5 text-xs font-semibold ${
                            active ? "border-primary bg-primary/10 text-primary" : "border-gray-200 bg-white text-gray-600"
                          }`}
                        >
                          {loc.name}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
              {staffMembers.length > 0 && (
                <div className="space-y-2">
                  <Label>{t("web.provider.pages.custom-requests.staffOptional")}</Label>
                  <div className="flex flex-wrap gap-2">
                    {staffMembers.map((staff) => {
                      const active = staffId === staff.id;
                      return (
                        <button
                          key={staff.id}
                          type="button"
                          onClick={() => setStaffId(active ? null : staff.id)}
                          className={`rounded-full border px-3 py-1.5 text-xs font-semibold ${
                            active ? "border-primary bg-primary/10 text-primary" : "border-gray-200 bg-white text-gray-600"
                          }`}
                        >
                          {staff.name}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
              <div className="space-y-2">
                <Label>{t("web.provider.pages.custom-requests.appointmentSlot")}</Label>
                <div className="rounded-xl border border-gray-200 bg-gray-50 p-3">
                  <p className="mb-2 text-xs text-gray-500">{t("web.provider.pages.custom-requests.slotHint")}</p>
                  <div className="mb-3 flex gap-2 overflow-x-auto pb-1">
                    {dateOptions.map((d) => {
                      const key = toDateKey(d);
                      const active = selectedSlotParts.date === key;
                      return (
                        <button
                          key={key}
                          type="button"
                          onClick={() => setScheduledAt(toDateTimeLocal(key, selectedSlotParts.time))}
                          className={`shrink-0 rounded-full border px-3 py-1.5 text-xs font-semibold ${
                            active ? "border-emerald-600 bg-emerald-50 text-emerald-700" : "border-gray-200 bg-white text-gray-600"
                          }`}
                        >
                          {d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })}
                        </button>
                      );
                    })}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {loadingSlots ? (
                      <p className="text-xs text-gray-500">{t("web.provider.pages.custom-requests.loadingTimes")}</p>
                    ) : availableSlots.length === 0 ? (
                      <p className="text-xs text-amber-700">{t("web.provider.pages.custom-requests.noSlots")}</p>
                    ) : (
                      availableSlots.slice(0, 32).map((slot) => {
                        const time = slot.time.slice(0, 5);
                        const available = slot.available !== false;
                        const active = selectedSlotParts.time === time;
                        return (
                          <button
                            key={slot.time}
                            type="button"
                            disabled={!available}
                            onClick={() => setScheduledAt(toDateTimeLocal(selectedSlotParts.date, time))}
                            className={`rounded-full border px-3 py-1.5 text-xs font-semibold disabled:opacity-40 ${
                              active
                                ? "border-emerald-700 bg-emerald-600 text-white"
                                : available
                                  ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                                  : "border-gray-200 bg-gray-100 text-gray-400"
                            }`}
                          >
                            {time}
                          </button>
                        );
                      })
                    )}
                  </div>
                </div>
              </div>
              <div className="space-y-2">
                <Label>{t("web.provider.pages.custom-requests.notesOptional")}</Label>
                <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={4} />
              </div>
              <div className="flex flex-col items-end gap-2">
                {offerValidationHint ? (
                  <p className="w-full text-sm text-amber-700">{offerValidationHint}</p>
                ) : null}
                <div className="flex justify-end gap-2">
                <Button variant="outline" onClick={() => setOfferOpen(false)} disabled={isSubmitting}>
                  {t("web.provider.common.cancel")}
                </Button>
                <Button onClick={sendOffer} disabled={isSubmitting || !canSubmitOffer}>
                  {isSubmitting ? t("web.provider.pages.custom-requests.sending") : editingOfferId ? t("web.provider.pages.custom-requests.updateOffer") : t("web.provider.pages.custom-requests.sendOffer")}
                </Button>
                </div>
              </div>
            </div>
          </DialogContent>
        </Dialog>

        {/* Offer Detail Sheet */}
        <Dialog open={offerDetailOpen} onOpenChange={setOfferDetailOpen}>
          <DialogContent className="max-w-md max-h-[90vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>{t("web.provider.pages.custom-requests.customOfferDetails")}</DialogTitle>
            </DialogHeader>
            {offerDetailLoading ? (
              <div className="flex items-center justify-center py-12">
                <div className="w-6 h-6 border-2 border-primary border-t-transparent rounded-full animate-spin" />
              </div>
            ) : offerDetailData ? (() => {
              const d = offerDetailData;
              const req = d.request ?? d;
              const rawStatus = String(d.status ?? "pending").toLowerCase();
              const pastExpiration = !!d.expiration_at && new Date(d.expiration_at).getTime() <= Date.now();
              const isPaid = rawStatus === "paid" || (rawStatus === "accepted" && !!d.booking_id);
              const isWithdrawn = rawStatus === "withdrawn";
              const isDeclined = rawStatus === "declined";
              const isFinalizeFailed = rawStatus === "finalize_failed" || (rawStatus === "accepted" && !d.booking_id);
              const isExpired =
                rawStatus === "expired" ||
                (pastExpiration && !isPaid && !isFinalizeFailed && !isWithdrawn && !isDeclined);
              const isPaymentPending = rawStatus === "payment_pending" && !isExpired;
              const isChangesRequested = rawStatus === "changes_requested" && !isExpired;
              const statusLabel = isPaid
                ? t("web.provider.pages.custom-requests.booked")
                : isFinalizeFailed
                  ? t("web.provider.pages.custom-requests.statusNeedsSupport")
                  : isWithdrawn
                    ? t("web.provider.pages.custom-requests.withdrawn")
                    : isDeclined
                      ? t("web.provider.pages.custom-requests.statusDeclined")
                      : isExpired
                        ? t("web.provider.pages.custom-requests.expired")
                        : isPaymentPending
                          ? t("web.provider.pages.custom-requests.statusPaymentInProgress")
                          : isChangesRequested
                            ? t("web.provider.pages.custom-requests.changesRequested")
                            : t("web.provider.common.status.pending");
              const statusClass = isPaid
                ? "bg-emerald-100 text-emerald-700"
                : isFinalizeFailed
                  ? "bg-red-100 text-red-700"
                  : isWithdrawn || isDeclined
                    ? "bg-slate-100 text-slate-600"
                    : isExpired
                      ? "bg-amber-100 text-amber-700"
                      : isPaymentPending
                        ? "bg-yellow-100 text-yellow-700"
                        : isChangesRequested
                          ? "bg-indigo-100 text-indigo-700"
                          : "bg-blue-50 text-blue-700";
              return (
                <div className="space-y-4 pb-2">
                  <div className="flex items-center gap-2">
                    <span className={`text-xs font-semibold px-2.5 py-1 rounded-full ${statusClass}`}>{statusLabel}</span>
                  </div>
                  {(req.service_name || req.description) && (
                    <div>
                      <div className="text-xs text-gray-500 font-medium uppercase tracking-wider mb-1">{t("web.provider.common.service")}</div>
                      <div className="font-semibold text-gray-900">{req.service_name || req.description}</div>
                    </div>
                  )}
                  <div className="flex gap-6">
                    <div>
                      <div className="text-xs text-gray-500 font-medium uppercase tracking-wider mb-1">{t("web.provider.pages.custom-requests.priceLabel")}</div>
                      <div className="font-bold text-lg text-gray-900">{d.currency} {d.price}</div>
                      {d.travel_fee ? <div className="text-xs text-gray-500">{t("web.provider.pages.custom-requests.plusTravelFee", { currency: d.currency, fee: d.travel_fee })}</div> : null}
                    </div>
                    {d.duration_minutes && (
                      <div>
                        <div className="text-xs text-gray-500 font-medium uppercase tracking-wider mb-1">{t("web.provider.pages.custom-requests.duration")}</div>
                        <div className="font-semibold text-gray-900">{t("web.provider.pages.custom-requests.durationMins", { minutes: d.duration_minutes })}</div>
                      </div>
                    )}
                  </div>
                  {(d.scheduled_at ?? req.preferred_start_at) && (
                    <div>
                      <div className="text-xs text-gray-500 font-medium uppercase tracking-wider mb-1">{t("web.provider.pages.custom-requests.preferredTime")}</div>
                      <div className="text-sm text-gray-800">{new Date(d.scheduled_at ?? req.preferred_start_at).toLocaleString()}</div>
                    </div>
                  )}
                  {(req.location_type || d.location?.name) && (
                    <div>
                      <div className="text-xs text-gray-500 font-medium uppercase tracking-wider mb-1">{t("web.provider.common.location")}</div>
                      <div className="text-sm text-gray-800 capitalize">
                        {d.location?.name || (req.location_type === "at_home" ? t("web.provider.pages.custom-requests.atCustomersHome") : req.location_type === "at_salon" ? t("web.provider.pages.custom-requests.atTheSalon") : req.location_type || "–")}
                      </div>
                    </div>
                  )}
                  {d.expiration_at && (
                    <div>
                      <div className="text-xs text-gray-500 font-medium uppercase tracking-wider mb-1">{t("web.provider.pages.custom-requests.offerExpires")}</div>
                      <div className={`text-sm ${isExpired ? "text-amber-600 font-medium" : "text-gray-800"}`}>
                        {new Date(d.expiration_at).toLocaleString()}{isExpired ? t("web.provider.pages.custom-requests.expiredSuffix") : ""}
                      </div>
                    </div>
                  )}
                  {d.notes && (
                    <div>
                      <div className="text-xs text-gray-500 font-medium uppercase tracking-wider mb-1">{t("web.provider.common.notes")}</div>
                      <div className="text-sm text-gray-800 bg-gray-50 rounded-lg p-2.5">{d.notes}</div>
                    </div>
                  )}
                  {isChangesRequested && d.change_request_note && (
                    <div className="text-sm text-indigo-800 bg-indigo-50 border border-indigo-200 rounded-lg p-3">
                      <span className="font-semibold">{t("web.provider.pages.custom-requests.customerRequestedChanges")} </span>
                      {d.change_request_note}
                    </div>
                  )}
                  {isPaid && d.booking_id && (
                    <div className="text-sm text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg p-3">
{t("web.provider.pages.custom-requests.bookingCreated", { id: d.booking_id })}
                    </div>
                  )}
                  <div className="flex flex-col gap-2 pt-2 border-t border-gray-100">
                    {((rawStatus === "pending" && !isExpired) || isChangesRequested) && d.id && (
                      <Button
                        className="w-full"
                        onClick={() => {
                          setOfferDetailOpen(false);
                          const parentReq = items.find((r) => r.offers?.some((o) => o.id === d.id));
                          if (parentReq) openOffer(parentReq, d.id);
                        }}
                      >
                        {t("web.provider.pages.custom-requests.editOffer")}
                      </Button>
                    )}
                    {((rawStatus === "pending" && !isExpired) || isChangesRequested) && d.id && (
                      <Button
                        variant="outline"
                        className="w-full border-amber-300 text-amber-700 hover:bg-amber-50"
                        onClick={async () => {
                          if (!confirm(t("web.provider.pages.custom-requests.confirmWithdraw"))) return;
                          try {
                            await fetcher.post(`/api/provider/custom-offers/${d.id}/retract`, {});
                            toast.success(t("web.provider.pages.custom-requests.offerWithdrawn"));
                            setOfferDetailOpen(false);
                            load();
                          } catch {
                            toast.error(t("web.provider.pages.custom-requests.failedToWithdraw"));
                          }
                        }}
                      >
                        {t("web.provider.pages.custom-requests.withdrawOffer")}
                      </Button>
                    )}
                  </div>
                </div>
              );
            })() : (
              <div className="text-sm text-gray-500 py-4 text-center">{t("web.provider.pages.custom-requests.couldNotLoadDetails")}</div>
            )}
          </DialogContent>
        </Dialog>
      </div>
    </RoleGuard>
  );
}

