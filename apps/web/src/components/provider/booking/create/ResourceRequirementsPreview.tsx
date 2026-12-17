"use client";

import { useTranslation } from "@beautonomi/i18n";

import { useEffect, useMemo, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { fetcher } from "@/lib/http/fetcher";
import { BookingSectionCard, BookingSectionLabel } from "../ui";
import { isCustomServicePlaceholderId } from "@/lib/bookings/walk-in-custom-service";
import { isSalonFloorResource } from "@/lib/resources/assignment";

type ServiceWithResources = {
  id: string;
  name: string;
  resource_requirements?: Array<{
    resource_name?: string;
    name?: string;
    quantity?: number;
    resource_type?: string | null;
  }>;
};

interface ResourceRequirementsPreviewProps {
  serviceIds: string[];
  atHome?: boolean;
}

export function ResourceRequirementsPreview({ serviceIds, atHome = false }: ResourceRequirementsPreviewProps) {
  const { t } = useTranslation();
  const [services, setServices] = useState<ServiceWithResources[]>([]);

  const filteredIds = useMemo(
    () => serviceIds.filter((id) => Boolean(id) && !isCustomServicePlaceholderId(id)),
    [serviceIds],
  );
  const key = useMemo(() => filteredIds.sort().join(","), [filteredIds]);

  useEffect(() => {
    if (!key) {
      setServices([]);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const res = await fetcher.get<{ data?: ServiceWithResources[] }>(
          "/api/provider/services?include_offering_resources=true",
        );
        if (cancelled) return;
        const all = res?.data ?? [];
        setServices(all.filter((s) => filteredIds.includes(s.id)));
      } catch {
        if (!cancelled) setServices([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [key, filteredIds]);

  const requirements = services.flatMap((s) =>
    (s.resource_requirements ?? [])
      .filter((r) => !atHome || !isSalonFloorResource(r.resource_type))
      .map((r) => ({
      serviceName: s.name,
      resourceName: r.resource_name || r.name || t("web.provider.bookings.detail.resources.fallback"),
      quantity: r.quantity ?? 1,
    })),
  );

  if (requirements.length === 0) return null;

  return (
    <BookingSectionCard className="border-amber-200 bg-amber-50/50">
      <BookingSectionLabel className="mb-2 flex items-center gap-2 text-amber-900">
        <AlertTriangle className="h-4 w-4" />
        {t("web.provider.bookings.detail.resources.title")}
      </BookingSectionLabel>
      <ul className="space-y-1 text-sm text-amber-900">
        {requirements.map((r, i) => (
          <li key={`${r.serviceName}-${r.resourceName}-${i}`}>
            {r.serviceName}: {r.resourceName}
            {r.quantity > 1 ? ` ×${r.quantity}` : ""}
          </li>
        ))}
      </ul>
      <p className="text-xs text-amber-800 mt-2">
        {t(atHome ? "web.provider.bookings.detail.resources.assignHintAtHome" : "web.provider.bookings.detail.resources.assignHint")}
      </p>
    </BookingSectionCard>
  );
}
