import "server-only";

import { createNextRequestFromHeaders } from "@/lib/server/create-next-request";
import { GET as getMeWaitlist } from "@/app/api/me/waitlist/route";
import type { WaitlistEntry } from "./waitlist-types";

export async function fetchWaitlistInitial(): Promise<WaitlistEntry[] | null> {
  const req = await createNextRequestFromHeaders("/api/me/waitlist");
  const res = await getMeWaitlist(req);
  const json = (await res.json().catch(() => ({}))) as { data?: WaitlistEntry[] };
  if (!res.ok) return null;
  const entries = json.data;
  return Array.isArray(entries) ? entries : [];
}