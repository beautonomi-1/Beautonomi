import { describe, expect, it, vi } from "vitest";
import {
  resolveTerminalExpectedAmount,
  terminalExpectedAmountForDisplay,
} from "../resolve-terminal-expected-amount";

describe("terminalExpectedAmountForDisplay (F3-17)", () => {
  it("uses the server remaining balance when an entity is named", () => {
    expect(
      terminalExpectedAmountForDisplay({ derived: 80, hasEntity: true, clientHint: 999 }),
    ).toBe(80);
  });

  it("keeps a zero remaining balance instead of the client hint", () => {
    expect(
      terminalExpectedAmountForDisplay({ derived: 0, hasEntity: true, clientHint: 50 }),
    ).toBe(0);
  });

  it("does not echo the client amount when the entity cannot be resolved", () => {
    expect(
      terminalExpectedAmountForDisplay({ derived: null, hasEntity: true, clientHint: 50 }),
    ).toBeNull();
  });

  it("uses the client hint only for ad-hoc collections", () => {
    expect(
      terminalExpectedAmountForDisplay({ derived: null, hasEntity: false, clientHint: 25.5 }),
    ).toBe(25.5);
  });
});

describe("resolveTerminalExpectedAmount booking deposit", () => {
  it("asks the terminal for the unpaid deposit before the remaining balance", async () => {
    const supabase = {
      from: vi.fn(() => ({
        select: vi.fn(() => ({
          eq: vi.fn(() => ({
            eq: vi.fn(() => ({
              maybeSingle: vi.fn(async () => ({
                data: {
                  id: "booking-1",
                  currency: "ZAR",
                  total_amount: 1000,
                  total_paid: 0,
                  total_refunded: 0,
                  wallet_amount: 0,
                  gift_card_amount: 0,
                  payment_status: "pending",
                  deposit_required: true,
                  deposit_amount: 300,
                  payment_option: "deposit",
                },
                error: null,
              })),
            })),
          })),
        })),
      })),
    };

    await expect(
      resolveTerminalExpectedAmount(supabase as never, "provider-1", "booking", "booking-1"),
    ).resolves.toBe(300);
  });

  it("asks for the remaining balance after the deposit is covered", async () => {
    const supabase = {
      from: vi.fn(() => ({
        select: vi.fn(() => ({
          eq: vi.fn(() => ({
            eq: vi.fn(() => ({
              maybeSingle: vi.fn(async () => ({
                data: {
                  id: "booking-1",
                  currency: "ZAR",
                  total_amount: 1000,
                  total_paid: 300,
                  total_refunded: 0,
                  wallet_amount: 0,
                  gift_card_amount: 0,
                  payment_status: "partially_paid",
                  deposit_required: true,
                  deposit_amount: 300,
                  payment_option: "deposit",
                },
                error: null,
              })),
            })),
          })),
        })),
      })),
    };

    await expect(
      resolveTerminalExpectedAmount(supabase as never, "provider-1", "booking", "booking-1"),
    ).resolves.toBe(700);
  });
});
