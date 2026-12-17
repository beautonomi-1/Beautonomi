import { api } from "@/lib/api-client";
import type { InterpretResponse } from "@beautonomi/utils";

const TIMEOUT_MS = 3000;

export async function interpretSearchQuery(args: {
  q: string;
  lat?: number;
  lng?: number;
  locale?: string;
  category?: string;
  sessionKey?: string;
}): Promise<InterpretResponse> {
  const sp = new URLSearchParams();
  sp.set("q", args.q);
  sp.set("platform", "customer");
  if (args.lat != null) sp.set("lat", String(args.lat));
  if (args.lng != null) sp.set("lng", String(args.lng));
  if (args.locale) sp.set("locale", args.locale);
  if (args.category) sp.set("category", args.category);
  if (args.sessionKey) sp.set("session_key", args.sessionKey);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await api.get<{ data?: InterpretResponse }>(
      `/api/public/search/interpret?${sp.toString()}`,
      { signal: controller.signal },
    );
    return (res.data as { data?: InterpretResponse })?.data ?? { interpreted: false, source: "none" };
  } catch {
    return { interpreted: false, source: "none", fallback_reason: "error" };
  } finally {
    clearTimeout(timer);
  }
}