"use client";

import { useCallback, useRef } from "react";
import { fetcher } from "@/lib/http/fetcher";
import type { InterpretResponse } from "@beautonomi/utils";

const TIMEOUT_MS = 3000;

export function useSearchInterpret() {
  const abortRef = useRef<AbortController | null>(null);

  const interpret = useCallback(
    async (args: {
      q: string;
      lat?: number;
      lng?: number;
      locale?: string;
      category?: string;
      sessionKey?: string;
    }): Promise<InterpretResponse> => {
      abortRef.current?.abort();
      const ac = new AbortController();
      abortRef.current = ac;
      const sp = new URLSearchParams();
      sp.set("q", args.q);
      if (args.lat != null) sp.set("lat", String(args.lat));
      if (args.lng != null) sp.set("lng", String(args.lng));
      if (args.locale) sp.set("locale", args.locale);
      if (args.category) sp.set("category", args.category);
      if (args.sessionKey) sp.set("session_key", args.sessionKey);
      sp.set("platform", "web");

      const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
      try {
        const res = await fetcher.get<{ data: InterpretResponse; error: null }>(
          `/api/public/search/interpret?${sp.toString()}`,
          { signal: ac.signal },
        );
        return res.data ?? { interpreted: false, source: "none" };
      } catch {
        return { interpreted: false, source: "none", fallback_reason: "error" };
      } finally {
        clearTimeout(timer);
      }
    },
    [],
  );

  return { interpret };
}