function minutesOf(value: string | null | undefined): number | null {
  if (!value || !value.trim()) return null;
  const match = /^(\d{1,2}):(\d{2})/.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}

/**
 * A waitlist row stores a preferred clock range. Both ends mean that range.
 * A start with no end is the single time the client asked for.
 * No times means any time that day.
 */
export function waitlistWindowAllowsTime(
  start: string | null | undefined,
  end: string | null | undefined,
  timeHHMM: string,
): boolean {
  const slot = minutesOf(timeHHMM);
  if (slot == null) return false;
  const startMin = minutesOf(start);
  const endMin = minutesOf(end);
  if (startMin == null && endMin == null) return true;
  if (startMin != null && endMin != null) {
    if (startMin > endMin) return false;
    return slot >= startMin && slot <= endMin;
  }
  if (startMin != null) return slot === startMin;
  return endMin != null && slot <= endMin;
}
