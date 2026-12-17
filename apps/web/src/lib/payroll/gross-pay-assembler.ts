import { addMoney, roundCurrency } from "@beautonomi/utils";
import type { NetPayResult } from "./net-pay";
import { computeNetPay } from "./net-pay";

export type GrossPayParts = {
  commissionAmount: number;
  hourlyAmount: number;
  salaryAmount: number;
  tipsAmount: number;
  bonusAmount?: number;
  currency?: string;
};

export function assembleGrossPay(parts: GrossPayParts): number {
  const currency = parts.currency ?? "ZAR";
  let total = 0;
  total = addMoney(total, parts.commissionAmount, currency);
  total = addMoney(total, parts.hourlyAmount, currency);
  total = addMoney(total, parts.salaryAmount, currency);
  total = addMoney(total, parts.tipsAmount, currency);
  total = addMoney(total, parts.bonusAmount ?? 0, currency);
  return total;
}

export type PayRunItemDraft = {
  staffId: string;
  staffName: string;
  grossPay: number;
  commissionAmount: number;
  hourlyAmount: number;
  salaryAmount: number;
  tipsAmount: number;
  manualDeductions: number;
  taxDeduction: number;
  uifContribution: number;
  netPay: number;
  carryForwardOut?: number;
};

export function buildPayRunItem(
  staffId: string,
  staffName: string,
  parts: GrossPayParts,
  deductions: {
    manualDeductions?: number;
    taxDeduction?: number;
    uifContribution?: number;
    carryForwardBalance?: number;
  } = {},
): PayRunItemDraft {
  const currency = parts.currency ?? "ZAR";
  const grossPay = assembleGrossPay(parts);
  const net: NetPayResult = computeNetPay({
    grossPay,
    manualDeductions: deductions.manualDeductions,
    taxDeduction: deductions.taxDeduction,
    uifContribution: deductions.uifContribution,
    carryForwardBalance: deductions.carryForwardBalance,
    currency,
  });

  return {
    staffId,
    staffName,
    grossPay: roundCurrency(grossPay, currency),
    commissionAmount: roundCurrency(parts.commissionAmount, currency),
    hourlyAmount: roundCurrency(parts.hourlyAmount, currency),
    salaryAmount: roundCurrency(parts.salaryAmount, currency),
    tipsAmount: roundCurrency(parts.tipsAmount, currency),
    manualDeductions: roundCurrency(deductions.manualDeductions ?? 0, currency),
    taxDeduction: roundCurrency(deductions.taxDeduction ?? 0, currency),
    uifContribution: roundCurrency(deductions.uifContribution ?? 0, currency),
    netPay: net.netPay,
    carryForwardOut:
      net.nextCarryForward !== 0 ? Math.abs(net.nextCarryForward) : undefined,
  };
}

