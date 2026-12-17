/**
 * Staff display name from a PostgREST embed.
 * Prefer `provider_staff.name`. The signed-in role cannot read
 * `provider_staff.user_id`, so embedding `users(full_name)` through that
 * foreign key fails the whole query.
 */
export function staffRecordName(
  staff: { name?: unknown } | null | undefined,
  fallback = "",
): string {
  const name = staff?.name;
  if (typeof name === "string" && name.trim()) return name.trim();
  if (name && typeof name === "object" && "full_name" in name) {
    const full = (name as { full_name?: unknown }).full_name;
    if (typeof full === "string" && full.trim()) return full.trim();
  }
  return fallback;
}
