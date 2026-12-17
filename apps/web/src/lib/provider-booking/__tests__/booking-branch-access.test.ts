import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  getSupabaseServer: vi.fn(),
}));

vi.mock("@/lib/supabase/admin", () => ({
  getSupabaseAdmin: vi.fn(),
}));

vi.mock("@/lib/provider/staff-location-scope", () => ({
  loadProviderLocationAssignmentUsage: vi.fn(),
  decideUnassignedStaffBranchAccess: vi.fn(),
}));

import {
  decideUnassignedStaffBranchAccess,
  loadProviderLocationAssignmentUsage,
} from "@/lib/provider/staff-location-scope";
import { assertProviderUserCanAccessBookingBranch } from "../booking-branch-access";

const decide = vi.mocked(decideUnassignedStaffBranchAccess);
const loadUsage = vi.mocked(loadProviderLocationAssignmentUsage);

function adminFor(staff: Record<string, unknown>) {
  const chain = (data: unknown) => {
    const api: Record<string, unknown> = {};
    const self = () => api;
    api.select = self;
    api.eq = self;
    api.maybeSingle = vi.fn().mockResolvedValue({ data, error: null });
    return api;
  };
  return {
    from: vi.fn((table: string) => {
      if (table === "providers") return chain(null);
      if (table === "provider_staff") return chain(staff);
      throw new Error(`Unexpected table ${table}`);
    }),
  };
}

describe("assertProviderUserCanAccessBookingBranch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    decide.mockReturnValue({ allowed: false, message: "This booking is at another branch." });
    loadUsage.mockResolvedValue({
      activeLocationCount: 2,
      providerJunctionCount: 1,
      staffIds: ["s1"],
    });
  });

  it("lets an employee who also manages the team open any branch", async () => {
    const admin = adminFor({
      id: "s1",
      role: "employee",
      permissions: { manage_team: true, view_calendar: true },
      role_id: null,
      is_admin: false,
    });

    const result = await assertProviderUserCanAccessBookingBranch(
      admin as never,
      "user-1",
      "provider_staff",
      "prov-1",
      "loc-other",
    );

    expect(result).toEqual({ allowed: true });
    expect(decide).not.toHaveBeenCalled();
  });

  it("keeps a receptionist on their assigned branches", async () => {
    const admin = adminFor({
      id: "s1",
      role: "employee",
      permissions: {
        view_calendar: true,
        calendar_scope: "all",
        create_appointments: true,
        process_payments: true,
      },
      role_id: null,
      is_admin: false,
    });
    admin.from.mockImplementation((table: string) => {
      const chain = (data: unknown) => {
        const api: Record<string, unknown> = {};
        const self = () => api;
        api.select = self;
        api.eq = self;
        api.maybeSingle = vi.fn().mockResolvedValue({ data, error: null });
        return api;
      };
      if (table === "providers") return chain(null);
      if (table === "provider_staff") {
        return chain({
          id: "s1",
          role: "employee",
          permissions: {
            view_calendar: true,
            calendar_scope: "all",
            create_appointments: true,
            process_payments: true,
          },
          role_id: null,
          is_admin: false,
        });
      }
      if (table === "provider_staff_locations") return chain([{ location_id: "loc-home" }]);
      throw new Error(`Unexpected table ${table}`);
    });

    const result = await assertProviderUserCanAccessBookingBranch(
      admin as never,
      "user-1",
      "provider_staff",
      "prov-1",
      "loc-other",
    );

    expect(result.allowed).toBe(false);
    expect(decide).toHaveBeenCalled();
  });
});
