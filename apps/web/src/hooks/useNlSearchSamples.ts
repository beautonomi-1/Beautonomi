"use client";

import { useMemo } from "react";
import { useTranslation } from "@beautonomi/i18n";

/** Rotating NL search examples (web.search.nl.sample1–3). */
export function useNlSearchSamples(): string[] {
  const { t } = useTranslation();
  return useMemo(
    () => [
      t("web.search.nl.sample1"),
      t("web.search.nl.sample2"),
      t("web.search.nl.sample3"),
    ],
    [t],
  );
}