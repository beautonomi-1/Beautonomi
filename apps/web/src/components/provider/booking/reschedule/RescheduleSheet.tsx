"use client";

import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import type { Appointment } from "@/lib/provider-portal/types";
import { providerApi } from "@/lib/provider-portal/api";
import { formatApiErrorMessage } from "@/lib/http/api-error";
import { FetchError } from "@/lib/http/fetcher";
import { AvailabilitySlotPicker } from "@/components/appointments/AvailabilitySlotPicker";
import { Switch } from "@/components/ui/switch";
import { usePermissions } from "@/hooks/usePermissions";
import { PermissionGateInline } from "../scenario/PermissionGateInline";
import {
  BookingBottomSheet,
  BookingActionButton,
  BookingSectionCard,
  BookingSectionLabel,
} from "../ui";
import { useTranslation } from "@beautonomi/i18n";

interface RescheduleSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  appointment: Appointment;
  onSuccess?: () => void;
}

export function RescheduleSheet({
  open,
  onOpenChange,
  appointment,
  onSuccess,
}: RescheduleSheetProps) {
  const { t } = useTranslation();
  const { hasPermission, isOwner } = usePermissions();
  const canEditAppointments = isOwner || hasPermission("edit_appointments");
  const [date, setDate] = useState(appointment.scheduled_date ?? "");
  const [time, setTime] = useState(appointment.scheduled_time ?? "");
  const [saving, setSaving] = useState(false);
  const [notifyClient, setNotifyClient] = useState(true);

  useEffect(() => {
    if (open) {
      setDate(appointment.scheduled_date ?? "");
      setTime((appointment.scheduled_time ?? "").slice(0, 5));
      setNotifyClient(true);
    }
  }, [open, appointment]);

  const staffId = appointment.team_member_id ?? "";
  const locationId = appointment.location_id ?? "";
  const duration = appointment.duration_minutes ?? 60;
  const isAtHome = appointment.location_type === "at_home";

  const handleSave = async () => {
    if (!date || !time) {
      toast.error(t("web.provider.bookings.rescheduleSheet.selectDateTime"));
      return;
    }
    setSaving(true);
    try {
      await providerApi.rescheduleAppointment(appointment.id, date, time, {
        notify_customer: notifyClient,
      });

      toast.success(t("web.provider.bookings.detail.toast.rescheduled"));
      onSuccess?.();
      onOpenChange(false);
    } catch (error) {
      toast.error(
        error instanceof FetchError && error.status === 409
          ? t("web.provider.bookings.detail.toast.bookingChanged")
          : formatApiErrorMessage(error, t("web.provider.bookings.detail.toast.rescheduleFailed")),
      );
    } finally {
      setSaving(false);
    }
  };

  const footer = canEditAppointments ? (
    <BookingActionButton disabled={saving || !date || !time} onClick={handleSave}>
      {saving ? (
        <>
          <Loader2 className="me-2 h-4 w-4 animate-spin" />
          {t("web.provider.bookings.rescheduleSheet.saving")}
        </>
      ) : (
        t("web.provider.bookings.rescheduleSheet.saveNewTime")
      )}
    </BookingActionButton>
  ) : undefined;

  return (
    <BookingBottomSheet
      open={open}
      onOpenChange={onOpenChange}
      mode="edit"
      title={t("web.provider.appointmentViewSheet.reschedule")}
      footer={footer}
    >
      {!canEditAppointments ? (
        <PermissionGateInline
          allowed={false}
          message={t("web.provider.bookings.rescheduleSheet.permissionDenied")}
        />
      ) : staffId && (locationId || isAtHome) ? (
        <>
          <AvailabilitySlotPicker
            staffId={staffId}
            locationId={isAtHome ? "" : locationId}
            duration={duration}
            selectedDate={date}
            selectedTime={time}
            onDateChange={setDate}
            onTimeChange={setTime}
            mode={isAtHome ? "mobile" : "salon"}
            excludeBookingId={appointment.booking_id || appointment.id}
            latitude={appointment.address_latitude}
            longitude={appointment.address_longitude}
            addressLine1={appointment.address_line1}
            city={appointment.address_city}
            country={appointment.address_country}
            postalCode={appointment.address_postal_code}
            serviceIds={[
              appointment.service_id,
              ...(appointment.cart_items ?? []).map((item) => item.service_id ?? ""),
            ].filter(Boolean)}
          />
          <BookingSectionCard className="mt-4">
            <div className="flex items-center justify-between gap-3">
              <BookingSectionLabel className="mb-0">{t("web.provider.bookings.rescheduleSheet.notifyClient")}</BookingSectionLabel>
              <Switch checked={notifyClient} onCheckedChange={setNotifyClient} />
            </div>
          </BookingSectionCard>
        </>
      ) : (
        <p className="text-sm text-gray-500 py-4">
{t("web.provider.bookings.rescheduleSheet.missingStaffLocation")}
        </p>
      )}
    </BookingBottomSheet>
  );
}
