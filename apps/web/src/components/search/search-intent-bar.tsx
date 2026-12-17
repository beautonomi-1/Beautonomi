"use client";

import React from "react";
import { X } from "lucide-react";
import { chipsFromParams, removeChip, relaxations, type SearchIntentChipKind, type SearchParamsRecord } from "@beautonomi/utils";
import { useTranslation } from "@beautonomi/i18n";
import { Button } from "@/components/ui/button";

type Props = {
  params: SearchParamsRecord;
  total?: number;
  placeNotFound?: boolean;
  needsLocation?: boolean;
  onParamsChange: (next: SearchParamsRecord) => void;
  showRelaxations?: boolean;
  onRelaxation?: (next: SearchParamsRecord) => void;
  relaxationCounts?: Record<string, number>;
};

export function SearchIntentBar({
  params,
  total,
  placeNotFound,
  needsLocation,
  onParamsChange,
  showRelaxations,
  onRelaxation,
  relaxationCounts,
}: Props) {
  const { t } = useTranslation();
  const chips = chipsFromParams(params);

  if (params.nl !== "1" && chips.length === 0) return null;

  const rel = showRelaxations ? relaxations(params) : [];

  return (
    <div className="mb-4 space-y-2">
      {params.nlq && chips.length > 0 ? (
        <p className="text-sm text-gray-600">
          {t("web.search.nl.summary", {
            defaultValue: "Showing {{summary}}",
            summary: chips.map((c) => c.label).join(" · "),
          })}
          {total != null ? (
            <span className="text-gray-500">
              {" "}
              · {t("web.search.nl.resultCount", { defaultValue: "{{count}} salons", count: total })}
            </span>
          ) : null}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {chips.map((chip) => (
          <button
            key={`${chip.kind}-${chip.label}`}
            type="button"
            className="inline-flex min-h-[44px] items-center gap-1 rounded-full border border-pink-100 bg-pink-50 px-3 py-1.5 text-sm text-gray-900"
            onClick={() => onParamsChange(removeChip(params, chip.kind as SearchIntentChipKind))}
            aria-label={t("web.search.nl.removeChip", { defaultValue: "Remove {{label}}", label: chip.label })}
          >
            {chip.label}
            <X className="h-3.5 w-3.5" aria-hidden />
          </button>
        ))}
      </div>
      {placeNotFound ? (
        <p className="text-xs text-amber-700">{t("web.search.nl.placeNotFound", { defaultValue: "Could not find that place." })}</p>
      ) : null}
      {needsLocation ? (
        <p className="text-xs text-amber-700">{t("web.search.nl.needsLocation", { defaultValue: "Add a place to search near you." })}</p>
      ) : null}
      {rel.length > 0 && onRelaxation ? (
        <div className="flex flex-wrap gap-2">
          {rel.map((r) => (
            <Button
              key={r.id}
              type="button"
              size="sm"
              variant="outline"
              onClick={() => onRelaxation(r.params)}
            >
              {t(`web.search.nl.${r.labelKey}`, { defaultValue: r.labelKey })}
              {relaxationCounts?.[r.id] != null ? ` (${relaxationCounts[r.id]})` : ""}
            </Button>
          ))}
        </div>
      ) : null}
    </div>
  );
}