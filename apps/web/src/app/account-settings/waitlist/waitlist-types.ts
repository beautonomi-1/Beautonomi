import type { WaitlistAppStatus } from "@/lib/waitlist/waitlist-app-status";

export type WaitlistEntry = {
  id: string;
  provider_id: string;
  provider_name: string;
  provider_slug: string | null;
  service_name: string;
  date_added: string;
  position: number;
  status: WaitlistAppStatus;
  preferred_date: string | null;
  preferred_time_start: string | null;
  preferred_time_end: string | null;
  slot_passed: boolean;
  booking_id: string | null;
};