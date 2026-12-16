/**
 * Same rule as apps/web permission-editor and normalizeStaffPermissions:
 * edit_settings always includes manage_finance.
 */

export const STAFF_PERMISSION_FIELDS = [
  { key: "view_calendar", labelKey: "permViewCalendar" },
  { key: "create_appointments", labelKey: "permCreateAppointments" },
  { key: "edit_appointments", labelKey: "permEditAppointments" },
  { key: "cancel_appointments", labelKey: "permCancelAppointments" },
  { key: "delete_appointments", labelKey: "permDeleteAppointments" },
  { key: "view_clients", labelKey: "permViewClients" },
  { key: "edit_clients", labelKey: "permEditClients" },
  { key: "view_reports", labelKey: "permViewReports" },
  { key: "view_team", labelKey: "permViewTeam" },
  { key: "manage_team", labelKey: "permManageTeam" },
  { key: "view_settings", labelKey: "permViewSettings" },
  { key: "edit_settings", labelKey: "permEditSettings" },
  { key: "view_sales", labelKey: "permViewSales" },
  { key: "create_sales", labelKey: "permCreateSales" },
  { key: "process_payments", labelKey: "permProcessPayments" },
  { key: "issue_refunds", labelKey: "permIssueRefunds" },
  { key: "manage_finance", labelKey: "permManageFinance" },
  { key: "manage_payroll", labelKey: "permManagePayroll" },
  { key: "view_own_earnings", labelKey: "permViewOwnEarnings" },
  { key: "manage_marketing", labelKey: "permManageMarketing" },
  { key: "view_services", labelKey: "permViewServices" },
  { key: "edit_services", labelKey: "permEditServices" },
  { key: "view_products", labelKey: "permViewProducts" },
  { key: "edit_products", labelKey: "permEditProducts" },
  { key: "view_messages", labelKey: "permViewMessages" },
  { key: "send_messages", labelKey: "permSendMessages" },
  { key: "create_explore_posts", labelKey: "permCreateExplorePosts" },
  { key: "view_reviews", labelKey: "permViewReviews" },
  { key: "edit_reviews", labelKey: "permEditReviews" },
  { key: "view_client_ratings", labelKey: "permViewClientRatings" },
  { key: "rate_clients", labelKey: "permRateClients" },
] as const;

const LEGACY_ALIASES: Record<string, string[]> = {
  view_calendar: ["view_bookings", "manage_bookings"],
  edit_appointments: ["manage_bookings"],
  cancel_appointments: ["manage_bookings"],
  view_products: ["manage_products"],
  edit_products: ["manage_products"],
  view_sales: ["process_sales", "view_finances"],
  create_sales: ["process_sales"],
  process_payments: ["process_sales", "view_finances", "manage_payments"],
  view_team: ["manage_staff"],
  manage_team: ["manage_staff"],
  view_reports: ["view_finances"],
  manage_finance: ["view_finances"],
  view_clients: ["manage_clients"],
  edit_clients: ["manage_clients"],
  edit_services: ["manage_services"],
  view_services: ["manage_services"],
  view_settings: ["manage_settings"],
  edit_settings: ["manage_settings"],
};

export function booleansFromStoredPermissions(
  source: Record<string, boolean | string> | null | undefined,
): Record<string, boolean> {
  const raw = source ?? {};
  const normalized: Record<string, boolean> = {};
  for (const field of STAFF_PERMISSION_FIELDS) {
    const legacy = LEGACY_ALIASES[field.key];
    normalized[field.key] =
      raw[field.key] === true || (legacy?.some((key) => raw[key] === true) ?? false);
  }
  if (normalized.edit_settings) normalized.manage_finance = true;
  return normalized;
}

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
