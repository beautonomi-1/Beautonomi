"use client";

import { useState, useEffect, useCallback } from "react";
import { Check, AlertCircle, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { fetcher } from "@/lib/http/fetcher";
import { toast } from "sonner";
import { useTranslation } from "@beautonomi/i18n";
import { isBookingResourceLocked } from "@beautonomi/utils";

interface Resource {
  id: string;
  name: string;
  description?: string;
  group_id?: string;
  // GET /api/provider/resources exposes the group name as `group_name`.
  group_name?: string | null;
  capacity?: number;
}

interface BookingResource {
  id: string;
  resource_id: string;
  resource_name: string;
  booking_id: string;
}

interface ResourceAssignmentPanelProps {
  bookingId: string;
  bookingStatus?: string;
  bookingDate: Date;
  bookingTime: string;
  locationType?: string | null;
  onUpdate?: () => void;
}

export default function ResourceAssignmentPanel({
  bookingId,
  bookingStatus,
  bookingDate: _bookingDate,
  bookingTime: _bookingTime,
  locationType,
  onUpdate,
}: ResourceAssignmentPanelProps) {
  const { t } = useTranslation();
  const resourcesLocked = isBookingResourceLocked(bookingStatus);
  const [availableResources, setAvailableResources] = useState<Resource[]>([]);
  const [assignedResources, setAssignedResources] = useState<BookingResource[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [selectedResourceId, setSelectedResourceId] = useState<string>("");

  const loadResources = useCallback(async () => {
    setIsLoading(true);
    try {
      const response = await fetcher.get<{ data?: Resource[]; resources?: Resource[] }>(
        `/api/provider/resources`
      );
      const list = response.data ?? response.resources ?? [];
      setAvailableResources(Array.isArray(list) ? list : []);
    } catch (error: unknown) {
      toast.error(error instanceof Error ? error.message : t("web.provider.portal.resourceAssignment.loadFailed"));
    } finally {
      setIsLoading(false);
    }
  }, []);

  const loadAssignedResources = useCallback(async () => {
    try {
      const response = await fetcher.get<{ data?: { resources?: BookingResource[] }; resources?: BookingResource[] }>(
        `/api/provider/bookings/${bookingId}/resources`
      );
      const list = response.data?.resources ?? response.resources ?? [];
      setAssignedResources(Array.isArray(list) ? list : []);
    } catch {
      setAssignedResources([]);
    }
  }, [bookingId]);

  useEffect(() => {
    loadResources();
    loadAssignedResources();
  }, [bookingId, loadResources, loadAssignedResources]);

  const handleAssignResource = async () => {
    if (!selectedResourceId) return;

    setIsLoading(true);
    try {
      await fetcher.post(`/api/provider/bookings/${bookingId}/resources`, {
        resource_id: selectedResourceId,
      });

      toast.success(t("web.provider.portal.resourceAssignment.assigned"));
      setSelectedResourceId("");
      loadAssignedResources();
      onUpdate?.();
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : t("web.provider.portal.resourceAssignment.assignFailed");
      toast.error(msg.includes("not available") ? t("web.provider.portal.resourceAssignment.notAvailable") : msg);
    } finally {
      setIsLoading(false);
    }
  };

  const handleRemoveResource = async (resourceId: string) => {
    setIsLoading(true);
    try {
      await fetcher.delete(
        `/api/provider/bookings/${bookingId}/resources/${resourceId}`
      );
      toast.success(t("web.provider.portal.resourceAssignment.removed"));
      loadAssignedResources();
      onUpdate?.();
    } catch (error: unknown) {
      toast.error(error instanceof Error ? error.message : t("web.provider.portal.resourceAssignment.removeFailed"));
    } finally {
      setIsLoading(false);
    }
  };

  const unassignedResources = availableResources.filter(
    (r) => !assignedResources.some((ar) => ar.resource_id === r.id)
  );

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("web.provider.portal.resourceAssignment.title")}</CardTitle>
        <CardDescription>
          {t(
            locationType === "at_home"
              ? "web.provider.portal.resourceAssignment.descriptionAtHome"
              : "web.provider.portal.resourceAssignment.description",
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {/* Assigned Resources */}
        {assignedResources.length > 0 && (
          <div className="space-y-2">
            <Label>{t("web.provider.portal.resourceAssignment.assignedLabel")}</Label>
            <div className="space-y-2">
              {assignedResources.map((resource) => (
                <div
                  key={resource.id}
                  className="flex items-center justify-between p-3 bg-gray-50 rounded-lg"
                >
                  <div className="flex items-center gap-2">
                    <Check className="w-4 h-4 text-green-600" />
                    <span className="text-sm font-medium">{resource.resource_name}</span>
                  </div>
                  {!resourcesLocked ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => handleRemoveResource(resource.resource_id)}
                      className="text-red-600 hover:text-red-700"
                    >
                      <Trash2 className="w-4 h-4" />
                    </Button>
                  ) : null}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Assign New Resource */}
        {!resourcesLocked && unassignedResources.length > 0 && (
          <div className="space-y-2">
            <Label>{t("web.provider.portal.resourceAssignment.assignLabel")}</Label>
            <div className="flex gap-2">
              <Select value={selectedResourceId} onValueChange={setSelectedResourceId}>
                <SelectTrigger className="flex-1">
                  <SelectValue placeholder={t("web.provider.portal.resourceAssignment.selectPlaceholder")} />
                </SelectTrigger>
                <SelectContent>
                  {unassignedResources.map((resource) => (
                    <SelectItem key={resource.id} value={resource.id}>
                      {resource.name}
                      {resource.group_name && (
                        <span className="text-gray-500 ms-2">
                          ({resource.group_name})
                        </span>
                      )}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button
                onClick={handleAssignResource}
                disabled={!selectedResourceId || isLoading}
                className="bg-primary hover:bg-primary-hover"
              >
                <Plus className="w-4 h-4 me-1" />
                {t("web.provider.portal.resourceAssignment.assign")}
              </Button>
            </div>
          </div>
        )}

        {availableResources.length === 0 && (
          <div className="text-center py-8 text-gray-500">
            <AlertCircle className="w-8 h-8 mx-auto mb-2 text-gray-400" />
            <p className="text-sm">{t("web.provider.portal.resourceAssignment.empty")}</p>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
