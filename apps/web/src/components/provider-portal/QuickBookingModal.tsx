"use client";

import { useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Calendar, Loader2 } from "lucide-react";
import { fetcher } from "@/lib/http/fetcher";
import { toast } from "sonner";
import { format } from "date-fns";
import { calendarDayFromYmd } from "@/lib/dates/provider-tz";
import { useTranslation } from "@beautonomi/i18n";

interface AvailableSlot {
  date: string;
  time: string;
  staff_id: string;
  staff_name: string;
}

interface QuickBookingModalProps {
  isOpen: boolean;
  onClose: () => void;
  waitlistEntryId: string;
  clientName: string;
  serviceName: string;
  availableSlots: AvailableSlot[];
  onSuccess?: () => void;
}

export default function QuickBookingModal({
  isOpen,
  onClose,
  waitlistEntryId,
  clientName,
  serviceName,
  availableSlots,
  onSuccess,
}: QuickBookingModalProps) {
  const { t } = useTranslation();
  const [selectedSlot, setSelectedSlot] = useState<string>("");
  const [isSubmitting, setIsSubmitting] = useState(false);

  const handleSubmit = async () => {
    if (!selectedSlot) {
      toast.error(t("web.provider.portal.quickBookingModal.selectSlot"));
      return;
    }

    setIsSubmitting(true);
    try {
      const [date, time, staffId] = selectedSlot.split("|");
      await fetcher.post(`/api/provider/waitlist/${waitlistEntryId}/quick-book`, {
        date,
        time,
        staff_id: staffId,
      });

      toast.success(t("web.provider.portal.quickBookingModal.created"));
      onClose();
      setSelectedSlot("");
      onSuccess?.();
    } catch (error: unknown) {
      const msg =
        error instanceof Error && error.message.trim()
          ? error.message
          : t("web.provider.portal.quickBookingModal.createFailed");
      toast.error(msg);
    } finally {
      setIsSubmitting(false);
    }
  };

  const slotOptions = availableSlots.map((slot) => ({
    value: `${slot.date}|${slot.time}|${slot.staff_id}`,
    label: t("web.provider.portal.quickBookingModal.slotLabel", {
      date: format(calendarDayFromYmd(slot.date), "MMM d, yyyy"),
      time: slot.time,
      staff: slot.staff_name,
    }),
    slot,
  }));

  return (
    <Dialog open={isOpen} onOpenChange={onClose}>
      <DialogContent className="sm:max-w-[500px]">
        <DialogHeader>
          <DialogTitle>{t("web.provider.portal.quickBookingModal.title")}</DialogTitle>
          <DialogDescription>
            {t("web.provider.portal.quickBookingModal.description", { client: clientName })}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="bg-gray-50 p-4 rounded-lg">
            <div className="space-y-2">
              <div>
                <span className="text-sm font-medium text-gray-700">
                  {t("web.provider.portal.quickBookingModal.client")}
                </span>
                <span className="ms-2 text-sm text-gray-900">{clientName}</span>
              </div>
              <div>
                <span className="text-sm font-medium text-gray-700">
                  {t("web.provider.portal.quickBookingModal.service")}
                </span>
                <span className="ms-2 text-sm text-gray-900">{serviceName}</span>
              </div>
            </div>
          </div>

          <div className="space-y-2">
            <Label htmlFor="slot">{t("web.provider.portal.quickBookingModal.selectTimeSlot")}</Label>
            <Select value={selectedSlot} onValueChange={setSelectedSlot}>
              <SelectTrigger>
                <SelectValue placeholder={t("web.provider.portal.quickBookingModal.chooseSlot")} />
              </SelectTrigger>
              <SelectContent>
                {slotOptions.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    <div className="flex items-center gap-2">
                      <Calendar className="w-4 h-4" />
                      <span>{option.label}</span>
                    </div>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {slotOptions.length === 0 && (
              <p className="text-sm text-amber-600">
                {t("web.provider.portal.quickBookingModal.noSlots")}
              </p>
            )}
          </div>

          {selectedSlot && (
            <div className="bg-blue-50 p-4 rounded-lg">
              <p className="text-sm text-blue-900">
                {t("web.provider.portal.quickBookingModal.willNotify")}
              </p>
            </div>
          )}

          <div className="flex gap-3 pt-4">
            <Button
              type="button"
              variant="outline"
              onClick={onClose}
              className="flex-1"
              disabled={isSubmitting}
            >
              {t("web.provider.portal.quickBookingModal.cancel")}
            </Button>
            <Button
              onClick={handleSubmit}
              className="flex-1 bg-primary hover:bg-primary-hover"
              disabled={isSubmitting || !selectedSlot || slotOptions.length === 0}
            >
              {isSubmitting ? (
                <>
                  <Loader2 className="w-4 h-4 me-2 animate-spin" />
                  {t("web.provider.portal.quickBookingModal.creating")}
                </>
              ) : (
                t("web.provider.portal.quickBookingModal.createBooking")
              )}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
