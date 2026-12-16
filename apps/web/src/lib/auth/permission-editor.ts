/**
 * Editor state for staff permission toggles.
 * Saving runs normalizeStaffPermissions, which turns manage_finance on whenever
 * edit_settings is on. The editor applies the same rule so the switch matches the save.
 */

export function setStaffPermission(
  current: Record<string, boolean>,
  key: string,
  value: boolean,
): Record<string, boolean> {
  const next = { ...current, [key]: value };
  if (next.edit_settings) next.manage_finance = true;
  return next;
}

export function toggleStaffPermission(
  current: Record<string, boolean>,
  key: string,
): Record<string, boolean> {
  return setStaffPermission(current, key, current[key] !== true);
}

export function setStaffPermissionGroup(
  current: Record<string, boolean>,
  keys: readonly string[],
  value: boolean,
): Record<string, boolean> {
  const next = { ...current };
  for (const key of keys) next[key] = value;
  if (next.edit_settings) next.manage_finance = true;
  return next;
}

export function financeLockedBySettings(permissions: Record<string, boolean> | undefined): boolean {
  return permissions?.edit_settings === true;
}
