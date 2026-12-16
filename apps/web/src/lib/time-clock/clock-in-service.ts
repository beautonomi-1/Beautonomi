import type { SupabaseClient } from "@supabase/supabase-js";
import { getProviderPayrollTimezone } from "@/lib/payroll/provider-payroll-context";
import { calendarDayInTimezone } from "@/lib/payroll/period-bounds";
import {
  computeTimeClockPinFingerprint,
  isValidKioskPin,
  pinStorageFieldsForUpdate,
  staffPinMatches,
  type StaffPinRow,
} from "@/lib/time-clock/pin";

export type ClockInResult = {
  id: string;
  staff_id: string;
  date: string;
  clock_in_time: string;
  clock_out_time: null;
  status: "clocked_in";
};

export async function resolvePayrollToday(
  supabase: SupabaseClient,
  providerId: string,
  at: Date = new Date(),
): Promise<string> {
  const tz = await getProviderPayrollTimezone(supabase, providerId);
  return calendarDayInTimezone(at, tz);
}

export async function findStaffByKioskPin(
  admin: SupabaseClient,
  providerId: string,
  pin: string,
): Promise<(StaffPinRow & { id: string; name?: string | null }) | null> {
  if (!isValidKioskPin(pin)) return null;
  const fingerprint = computeTimeClockPinFingerprint(providerId, pin);

  const { data: byFp } = await admin
    .from("provider_staff")
    .select("id, name, time_clock_enabled, time_clock_pin, time_clock_pin_fingerprint, time_clock_pin_hash")
    .eq("provider_id", providerId)
    .eq("time_clock_enabled", true)
    .eq("time_clock_pin_fingerprint", fingerprint)
    .maybeSingle();

  if (byFp) return byFp as StaffPinRow & { id: string; name?: string | null };

  const { data: legacyRows } = await admin
    .from("provider_staff")
    .select("id, name, time_clock_enabled, time_clock_pin, time_clock_pin_fingerprint, time_clock_pin_hash")
    .eq("provider_id", providerId)
    .eq("time_clock_enabled", true)
    .eq("time_clock_pin", pin);

  const match = (legacyRows ?? []).find((row) =>
    staffPinMatches(row as StaffPinRow, providerId, pin),
  );
  if (!match) return null;

  const storage = pinStorageFieldsForUpdate(providerId, pin);
  await admin.from("provider_staff").update(storage).eq("id", match.id);
  return match as StaffPinRow & { id: string; name?: string | null };
}

export async function assertNoOpenTimeCard(
  admin: SupabaseClient,
  providerId: string,
  staffId: string,
): Promise<{ hasOpen: boolean; openId?: string }> {
  const { data: activeTimeCard } = await admin
    .from("staff_time_cards")
    .select("id")
    .eq("staff_id", staffId)
    .eq("provider_id", providerId)
    .is("clock_out_time", null)
    .order("clock_in_time", { ascending: false })
    .limit(1)
    .maybeSingle();

  return activeTimeCard
    ? { hasOpen: true, openId: activeTimeCard.id as string }
    : { hasOpen: false };
}

export async function clockInStaffMember(
  admin: SupabaseClient,
  providerId: string,
  staffId: string,
  at: Date = new Date(),
): Promise<ClockInResult> {
  const today = await resolvePayrollToday(admin, providerId, at);
  const open = await assertNoOpenTimeCard(admin, providerId, staffId);
  if (open.hasOpen) {
    throw new ClockInServiceError("ALREADY_CLOCKED_IN", "Already clocked in");
  }

  const { data: timeCard, error } = await admin
    .from("staff_time_cards")
    .insert({
      staff_id: staffId,
      provider_id: providerId,
      date: today,
      clock_in_time: at.toISOString(),
      clock_out_time: null,
    })
    .select("id, clock_in_time")
    .single();

  if (error) throw error;

  return {
    id: timeCard.id,
    staff_id: staffId,
    date: today,
    clock_in_time: timeCard.clock_in_time,
    clock_out_time: null,
    status: "clocked_in",
  };
}

export async function clockOutStaffMember(
  admin: SupabaseClient,
  providerId: string,
  staffId: string,
  at: Date = new Date(),
): Promise<{
  id: string;
  staff_id: string;
  date: string;
  clock_in_time: string;
  clock_out_time: string;
  total_hours: number | null;
  status: "clocked_out";
}> {
  const { data: timeCard, error: findError } = await admin
    .from("staff_time_cards")
    .select("id, date, clock_in_time")
    .eq("staff_id", staffId)
    .eq("provider_id", providerId)
    .is("clock_out_time", null)
    .order("clock_in_time", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (findError || !timeCard) {
    throw new ClockInServiceError("NO_ACTIVE_CLOCK_IN", "No active clock-in found");
  }

  const openHours =
    (at.getTime() - new Date(timeCard.clock_in_time).getTime()) / 3600000;
  const { data: updatedCard, error: updateError } = await admin
    .from("staff_time_cards")
    .update({
      clock_out_time: at.toISOString(),
      total_hours:
        Number.isFinite(openHours) && openHours >= 0 && openHours <= 999.99
          ? Math.round(openHours * 100) / 100
          : null,
    })
    .eq("id", timeCard.id)
    .select()
    .single();

  if (updateError) throw updateError;

  return {
    id: updatedCard.id,
    staff_id: staffId,
    date: timeCard.date,
    clock_in_time: updatedCard.clock_in_time,
    clock_out_time: updatedCard.clock_out_time,
    total_hours: updatedCard.total_hours ?? null,
    status: "clocked_out",
  };
}

export class ClockInServiceError extends Error {
  constructor(
    public readonly code: "ALREADY_CLOCKED_IN" | "NO_ACTIVE_CLOCK_IN" | "INVALID_PIN",
    message: string,
  ) {
    super(message);
    this.name = "ClockInServiceError";
  }
}

export function verifyStaffPinForClockIn(
  staff: StaffPinRow,
  providerId: string,
  pin: string | undefined,
): boolean {
  if (!pin) return true;
  return staffPinMatches(staff, providerId, pin);
}