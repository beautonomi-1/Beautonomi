import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "@beautonomi/i18n";
import { isUsableSampleCoordinate } from "@beautonomi/utils";
import { api } from "@/lib/api-client";

type SamplesPayload = { samples?: unknown };

function asSampleList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

export function useNlSearchSamples(options?: {
  enabled?: boolean;
  lat?: number | null;
  lng?: number | null;
}): string[] {
  const { t, i18n } = useTranslation();
  const enabled = options?.enabled ?? true;
  const lat = options?.lat;
  const lng = options?.lng;
  const fallback = useMemo(
    () => [
      t("customer.searchScreen.nl.sample1"),
      t("customer.searchScreen.nl.sample2"),
      t("customer.searchScreen.nl.sample3"),
    ],
    [t],
  );
  const [samples, setSamples] = useState<string[]>(fallback);

  useEffect(() => {
    setSamples(fallback);
  }, [fallback]);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const sp = new URLSearchParams();
    sp.set("locale", i18n.language || "en");
    sp.set("surface", "customer");
    if (isUsableSampleCoordinate(lat ?? undefined, lng ?? undefined)) {
      sp.set("lat", String(lat));
      sp.set("lng", String(lng));
    }
    void api
      .get<SamplesPayload>(`/api/public/search/samples?${sp.toString()}`)
      .then((res) => {
        if (cancelled) return;
        const next = asSampleList(res.data?.samples);
        if (next.length > 0) setSamples(next);
      })
      .catch(() => {
        /* keep i18n fallback */
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, lat, lng, i18n.language]);

  return samples.length > 0 ? samples : fallback;
}
