import { ALL_ADMIN_ROLES } from "@beautonomi/admin-access";

export type UserSecurityAction =
  | "set_password"
  | "recovery_email"
  | "deactivate"
  | "sign_out_all"
  | "reset_mfa";

type Actor = { id: string; role: string };
type Target = { id: string; role?: string | null };

function isAdminRole(role: string | null | undefined): boolean {
  if (!role) return false;
  return (ALL_ADMIN_ROLES as readonly string[]).includes(role);
}

function isSuperadmin(role: string | null | undefined): boolean {
  return role === "superadmin";
}

export class UserSecurityForbiddenError extends Error {
  readonly status = 403;
  readonly code = "FORBIDDEN";

  constructor(message = "Insufficient permissions for this account action") {
    super(message);
    this.name = "UserSecurityForbiddenError";
  }
}

/**
 * Centralizes who may perform break-glass / password / session actions on a user.
 * Throws `UserSecurityForbiddenError` (403) when denied.
 */
export function assertCanManageUserSecurity(input: {
  actor: Actor;
  target: Target;
  action: UserSecurityAction;
}): void {
  const { actor, target, action } = input;
  const actorRole = actor.role;
  const targetRole = target.role ?? "customer";
  const self = actor.id === target.id;
  const targetIsAdmin = isAdminRole(targetRole);
  const targetIsSuperadmin = isSuperadmin(targetRole);
  const actorIsSuperadmin = isSuperadmin(actorRole);

  if (action === "set_password" && self) {
    throw new UserSecurityForbiddenError("Use account settings to change your own password");
  }

  if ((action === "sign_out_all" || action === "reset_mfa") && self) {
    throw new UserSecurityForbiddenError("Use your own account settings for this action");
  }

  if (action === "recovery_email" && self) {
    return;
  }

  if (
    targetIsSuperadmin &&
    !self &&
    (action === "set_password" || action === "recovery_email" || action === "deactivate")
  ) {
    throw new UserSecurityForbiddenError("Cannot modify another superadmin account");
  }

  if (targetIsAdmin && !actorIsSuperadmin) {
    throw new UserSecurityForbiddenError("Only a superadmin can perform this action on an admin account");
  }

  if (action === "reset_mfa" || action === "sign_out_all") {
    if (!actorIsSuperadmin) {
      throw new UserSecurityForbiddenError("Only a superadmin can perform this action");
    }
    return;
  }

  // recovery_email to self: allowed (covered above for superadmin-other rules)
  if (action === "recovery_email") return;

  // set_password, deactivate: non-admin targets OK for admin_trust etc.; admin targets need superadmin (above)
  return;
}

export { isAdminRole };