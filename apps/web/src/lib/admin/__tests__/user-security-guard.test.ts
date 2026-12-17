import { describe, expect, it } from "vitest";
import {
  assertCanManageUserSecurity,
  UserSecurityForbiddenError,
} from "@/lib/admin/user-security-guard";

const ACTOR_SUPER = { id: "a-super", role: "superadmin" };
const ACTOR_TRUST = { id: "a-trust", role: "admin_trust" };
const ACTOR_FINANCE = { id: "a-finance", role: "admin_finance" };

const TARGET_CUSTOMER = { id: "t-cust", role: "customer" };
const TARGET_ADMIN = { id: "t-admin", role: "admin_trust" };
const TARGET_SUPER = { id: "t-super", role: "superadmin" };

function expectForbidden(fn: () => void) {
  expect(fn).toThrow(UserSecurityForbiddenError);
}

describe("assertCanManageUserSecurity", () => {
  describe("set_password", () => {
    it("allows admin_trust on a provider owner", () => {
      expect(() =>
        assertCanManageUserSecurity({
          actor: ACTOR_TRUST,
          target: { id: "t-owner", role: "provider_owner" },
          action: "set_password",
        }),
      ).not.toThrow();
    });

    it("allows admin_trust on customer", () => {
      expect(() =>
        assertCanManageUserSecurity({
          actor: ACTOR_TRUST,
          target: TARGET_CUSTOMER,
          action: "set_password",
        }),
      ).not.toThrow();
    });

    it("denies self", () => {
      expectForbidden(() =>
        assertCanManageUserSecurity({
          actor: ACTOR_TRUST,
          target: { id: ACTOR_TRUST.id, role: "admin_trust" },
          action: "set_password",
        }),
      );
    });

    it("denies admin_finance on an admin target", () => {
      expectForbidden(() =>
        assertCanManageUserSecurity({
          actor: ACTOR_FINANCE,
          target: TARGET_ADMIN,
          action: "set_password",
        }),
      );
    });

    it("denies admin_trust on admin target", () => {
      expectForbidden(() =>
        assertCanManageUserSecurity({
          actor: ACTOR_TRUST,
          target: TARGET_ADMIN,
          action: "set_password",
        }),
      );
    });

    it("allows superadmin on admin target", () => {
      expect(() =>
        assertCanManageUserSecurity({
          actor: ACTOR_SUPER,
          target: TARGET_ADMIN,
          action: "set_password",
        }),
      ).not.toThrow();
    });

    it("denies changing another superadmin password", () => {
      expectForbidden(() =>
        assertCanManageUserSecurity({
          actor: ACTOR_SUPER,
          target: TARGET_SUPER,
          action: "set_password",
        }),
      );
    });
  });

  describe("recovery_email", () => {
    it("allows admin_finance on customer", () => {
      expect(() =>
        assertCanManageUserSecurity({
          actor: ACTOR_FINANCE,
          target: TARGET_CUSTOMER,
          action: "recovery_email",
        }),
      ).not.toThrow();
    });

    it("allows recovery to self", () => {
      expect(() =>
        assertCanManageUserSecurity({
          actor: ACTOR_TRUST,
          target: { id: ACTOR_TRUST.id, role: "admin_trust" },
          action: "recovery_email",
        }),
      ).not.toThrow();
    });

    it("denies recovery for another superadmin", () => {
      expectForbidden(() =>
        assertCanManageUserSecurity({
          actor: ACTOR_SUPER,
          target: TARGET_SUPER,
          action: "recovery_email",
        }),
      );
    });
  });

  describe("deactivate", () => {
    it("allows superadmin on customer", () => {
      expect(() =>
        assertCanManageUserSecurity({
          actor: ACTOR_SUPER,
          target: TARGET_CUSTOMER,
          action: "deactivate",
        }),
      ).not.toThrow();
    });

    it("denies admin_trust on superadmin", () => {
      expectForbidden(() =>
        assertCanManageUserSecurity({
          actor: ACTOR_TRUST,
          target: TARGET_SUPER,
          action: "deactivate",
        }),
      );
    });
  });

  describe("sign_out_all and reset_mfa", () => {
    it("requires superadmin for customer", () => {
      expectForbidden(() =>
        assertCanManageUserSecurity({
          actor: ACTOR_TRUST,
          target: TARGET_CUSTOMER,
          action: "sign_out_all",
        }),
      );
      expectForbidden(() =>
        assertCanManageUserSecurity({
          actor: ACTOR_TRUST,
          target: TARGET_CUSTOMER,
          action: "reset_mfa",
        }),
      );
    });

    it("denies self", () => {
      expectForbidden(() =>
        assertCanManageUserSecurity({
          actor: ACTOR_SUPER,
          target: { id: ACTOR_SUPER.id, role: "superadmin" },
          action: "sign_out_all",
        }),
      );
    });

    it("allows superadmin on another superadmin (break-glass)", () => {
      expect(() =>
        assertCanManageUserSecurity({
          actor: ACTOR_SUPER,
          target: TARGET_SUPER,
          action: "sign_out_all",
        }),
      ).not.toThrow();
      expect(() =>
        assertCanManageUserSecurity({
          actor: ACTOR_SUPER,
          target: TARGET_SUPER,
          action: "reset_mfa",
        }),
      ).not.toThrow();
    });
  });
});