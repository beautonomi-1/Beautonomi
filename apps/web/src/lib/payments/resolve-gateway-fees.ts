import type { SupabaseClient } from "@supabase/supabase-js";
import { convertFromSmallestUnit } from "@/lib/payments/paystack";
import { fromMinorUnits, roundCurrency, subtractMoney } from "@beautonomi/utils";

export type GatewayFeeSource =
  | "paystack"
  | "estimated"
  | "stripe"
  | "stripe_fee_missing"
  | "flutterwave";

export type ResolvedGatewayFees = {
  feesMajor: number;
  feeSource: GatewayFeeSource;
};

/** Paystack charge.success fee resolution (channel + currency aware). */
export async function resolvePaystackGatewayFees(
  supabase: SupabaseClient,
  params: {
    feesSmallestOrMajor: number;
    amountMajor: number;
    currency: string;
    channel?: string | null;
    alreadyMajor?: boolean;
  },
): Promise<ResolvedGatewayFees> {
  const currency = (params.currency || "ZAR").trim().toUpperCase();
  const channel = (params.channel ?? "*").trim().toLowerCase() || "*";
  const raw = Number(params.feesSmallestOrMajor ?? 0);
  let feesMajor = params.alreadyMajor
    ? roundCurrency(Math.abs(raw), currency)
    : fromMinorUnits(Math.abs(raw), currency);

  if (feesMajor > 0.0001) {
    return { feesMajor, feeSource: "paystack" };
  }

  if (params.amountMajor <= 0) {
    return { feesMajor: 0, feeSource: "paystack" };
  }

  const { data, error } = await supabase.rpc("calculate_expected_fee", {
    gateway_name_param: "paystack",
    transaction_amount: params.amountMajor,
    currency_param: currency,
    payment_method_param: channel,
    region_param: "local",
    fee_scope_param: "transaction",
  });
  if (error) {
    console.warn("[resolvePaystackGatewayFees] calculate_expected_fee failed:", error.message);
    return { feesMajor: 0, feeSource: "paystack" };
  }

  const estimated = roundCurrency(Number(data ?? 0));
  if (estimated <= 0) {
    return { feesMajor: 0, feeSource: "paystack" };
  }
  return { feesMajor: estimated, feeSource: "estimated" };
}

/** Stripe: use PSP fee in major units; never Paystack estimate. */
export function resolveFlutterwaveGatewayFees(params: {
  feeMinor: number;
  currency: string;
}): ResolvedGatewayFees {
  const feesMajor = roundCurrency(fromMinorUnits(Math.max(0, params.feeMinor), params.currency), params.currency);
  if (feesMajor > 0) {
    return { feesMajor, feeSource: "flutterwave" };
  }
  return { feesMajor: 0, feeSource: "flutterwave" };
}

export function resolveStripeGatewayFees(params: {
  feeMinor: number;
  currency: string;
}): ResolvedGatewayFees {
  const feesMajor = fromMinorUnits(Math.max(0, params.feeMinor), params.currency);
  if (feesMajor > 0) {
    return { feesMajor, feeSource: "stripe" };
  }
  return { feesMajor: 0, feeSource: "stripe_fee_missing" };
}

export async function resolveGatewayFeesForCharge(
  supabase: SupabaseClient,
  provider: "paystack" | "stripe" | "flutterwave",
  params: {
    amountMajor: number;
    feesSmallestOrMajor?: number;
    currency: string;
    channel?: string | null;
    stripeFeeMinor?: number;
    alreadyMajor?: boolean;
  },
): Promise<ResolvedGatewayFees> {
  if (provider === "stripe") {
    return resolveStripeGatewayFees({
      feeMinor: params.stripeFeeMinor ?? 0,
      currency: params.currency,
    });
  }
  if (provider === "flutterwave") {
    return resolveFlutterwaveGatewayFees({
      feeMinor: params.stripeFeeMinor ?? params.feesSmallestOrMajor ?? 0,
      currency: params.currency,
    });
  }
  return resolvePaystackGatewayFees(supabase, {
    feesSmallestOrMajor: params.feesSmallestOrMajor ?? 0,
    amountMajor: params.amountMajor,
    currency: params.currency,
    channel: params.channel,
    alreadyMajor: params.alreadyMajor,
  });
}

export async function resolveOnlineChargeFees(
  supabase: SupabaseClient,
  paymentProvider: "paystack" | "stripe" | "flutterwave",
  params: {
    amountSmallest?: number;
    feesSmallest?: number;
    currency: string;
    channel?: string | null;
  },
) {
  if (paymentProvider === "flutterwave") {
    const amountInCurrency = fromMinorUnits(params.amountSmallest || 0, params.currency);
    const feeMinor = Number(params.feesSmallest ?? 0);
    const resolved = resolveFlutterwaveGatewayFees({ feeMinor, currency: params.currency });
    return {
      amountInCurrency,
      feesInCurrency: resolved.feesMajor,
      feeSource: resolved.feeSource,
      netAmount: subtractMoney(amountInCurrency, resolved.feesMajor, params.currency),
    };
  }
  if (paymentProvider === "stripe") {
    const amountInCurrency = fromMinorUnits(params.amountSmallest || 0, params.currency);
    const feeMinor = Number(params.feesSmallest ?? 0);
    const resolved = resolveStripeGatewayFees({ feeMinor, currency: params.currency });
    return {
      amountInCurrency,
      feesInCurrency: resolved.feesMajor,
      feeSource: resolved.feeSource,
      netAmount: subtractMoney(amountInCurrency, resolved.feesMajor, params.currency),
    };
  }
  const amountInCurrency = convertFromSmallestUnit(params.amountSmallest || 0, params.currency);
  const feesInCurrencyRaw = convertFromSmallestUnit(params.feesSmallest || 0, params.currency);
  const resolved = await resolvePaystackGatewayFees(supabase, {
    feesSmallestOrMajor: feesInCurrencyRaw,
    amountMajor: amountInCurrency,
    currency: params.currency,
    channel: params.channel,
    alreadyMajor: true,
  });
  return {
    amountInCurrency,
    feesInCurrency: resolved.feesMajor,
    feeSource: resolved.feeSource,
    netAmount: subtractMoney(amountInCurrency, resolved.feesMajor, params.currency),
  };
}
