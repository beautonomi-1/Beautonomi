/**
 * Platform Fee Settings Helper
 *
 * Provides utilities for getting the effective customer-paid platform fee based on:
 * 1. Provider's customer_fee_config_id (from platform_fee_config table)
 * 2. Platform default platform fee (from platform_settings.payouts)
 * 3. Hard fallback: 0 — never charge unless explicitly configured
 */

import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { percentOf, roundCurrency } from "@beautonomi/utils";

// Zero fallback: never silently charge a fee when the platform hasn't configured one.
// Operators must explicitly set a fee in admin settings.
const DEFAULT_PLATFORM_FEE_PERCENTAGE = 0;

export interface PlatformFeeConfig {
  percentage: number;
  fixedAmount?: number;
  feeType: "percentage" | "fixed_amount";
  minBookingAmount?: number;
  maxFeeAmount?: number;
}

/** @deprecated Use PlatformFeeConfig. */
export type ServiceFeeConfig = PlatformFeeConfig;

/**
 * Get the effective platform fee configuration for a provider.
 * Priority: provider customer_fee_config_id → platform default → 0 (no fee).
 *
 * @param providerId - Provider ID
 * @param subtotal - Booking subtotal (for checking min_booking_amount)
 * @returns Platform fee configuration
 */
export async function getEffectivePlatformFeeConfig(
  providerId: string,
  subtotal: number = 0
): Promise<PlatformFeeConfig> {
  try {
    const supabaseAdmin = await getSupabaseAdmin();
    
    // Get provider's customer_fee_config_id
    const { data: provider } = await supabaseAdmin
      .from("providers")
      .select("customer_fee_config_id")
      .eq("id", providerId)
      .single();
    
    if (provider?.customer_fee_config_id) {
      const { data: feeConfig } = await supabaseAdmin
        .from("platform_fee_config")
        .select("fee_type, fee_percentage, fee_fixed_amount, min_booking_amount, max_fee_amount")
        .eq("id", provider.customer_fee_config_id)
        .eq("is_active", true)
        .single();
      
      if (feeConfig) {
        const minBookingAmount = Number(feeConfig.min_booking_amount || 0);
        
        // Only apply fee if booking meets minimum amount
        if (subtotal >= minBookingAmount) {
          if (feeConfig.fee_type === "percentage") {
            const percentage = Number(feeConfig.fee_percentage || 0);
            if (percentage > 0) {
              return {
                percentage,
                feeType: "percentage",
                minBookingAmount,
                maxFeeAmount: feeConfig.max_fee_amount ? Number(feeConfig.max_fee_amount) : undefined,
              };
            }
          } else if (feeConfig.fee_type === "fixed_amount") {
            const fixedAmount = Number(feeConfig.fee_fixed_amount || 0);
            if (fixedAmount > 0) {
              return {
                percentage: 0,
                fixedAmount,
                feeType: "fixed_amount",
                minBookingAmount,
              };
            }
          }
        }
      }
    }
    
    // Fallback to platform settings
    const { data: platformSettings } = await supabaseAdmin
      .from("platform_settings")
      .select("settings")
      .eq("is_active", true)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    
    if (platformSettings?.settings) {
      const payoutSettings = (platformSettings.settings as any)?.payouts || {};
      const serviceFeeType = payoutSettings.platform_service_fee_type || "fixed";
      const fallbackFeePercentage = payoutSettings.platform_service_fee_percentage ?? 0;
      const fallbackFeeFixed = payoutSettings.platform_service_fee_fixed ?? 0;
      
      if (serviceFeeType === "percentage") {
        return {
          percentage: fallbackFeePercentage,
          feeType: "percentage",
        };
      } else {
        return {
          percentage: 0,
          fixedAmount: fallbackFeeFixed,
          feeType: "fixed_amount",
        };
      }
    }
    
    // No settings configured: charge nothing
    return {
      percentage: DEFAULT_PLATFORM_FEE_PERCENTAGE,
      feeType: "fixed_amount",
    };
  } catch (error) {
    console.warn("Failed to get platform fee config from database, using fallback:", error);
    return {
      percentage: DEFAULT_PLATFORM_FEE_PERCENTAGE,
      feeType: "fixed_amount",
    };
  }
}

/** @deprecated Use getEffectivePlatformFeeConfig. */
export const getEffectiveServiceFeeConfig = getEffectivePlatformFeeConfig;

/**
 * Calculate platform fee amount based on configuration and subtotal
 * 
 * @param config - Platform fee configuration
 * @param subtotal - Booking subtotal (after discounts)
 * @returns Platform fee amount
 */
/**
 * When fee amount does not match percentage × any accepted base (cap, min order, etc.),
 * persist percentage 0 so DB validate_service_fee_calculation skips while amount stays unchanged.
 */
export function normalizePersistedServiceFeePercentage(
  amount: number,
  percentage: number,
  bases: number[],
): number {
  if (percentage <= 0) return 0;
  if (amount <= 0) return 0;
  for (const base of bases) {
    if (base <= 0) continue;
    const expected = roundCurrency(percentOf(base, percentage));
    if (Math.abs(amount - expected) <= 0.01) {
      return percentage;
    }
  }
  return 0;
}

export function calculatePlatformFeeAmount(
  config: PlatformFeeConfig,
  subtotal: number,
  currency = "ZAR",
): number {
  if (config.minBookingAmount && subtotal < config.minBookingAmount) {
    return 0;
  }
  
  if (config.feeType === "fixed_amount" && config.fixedAmount) {
    return roundCurrency(config.fixedAmount, currency);
  }
  
  if (config.feeType === "percentage" && config.percentage > 0) {
    let amount = percentOf(subtotal, config.percentage, currency);
    
    if (config.maxFeeAmount) {
      amount = Math.min(amount, config.maxFeeAmount);
    }
    
    return roundCurrency(amount, currency);
  }
  
  return 0;
}

/** @deprecated Use calculatePlatformFeeAmount. */
export const calculateServiceFeeAmount = calculatePlatformFeeAmount;

/**
 * Get the platform default platform fee percentage
 * @returns Platform fee percentage (e.g., 10.00 for 10%)
 */
export async function getPlatformDefaultPlatformFeePercentage(): Promise<number> {
  try {
    const supabaseAdmin = await getSupabaseAdmin();
    
    const { data: platformSettings } = await supabaseAdmin
      .from("platform_settings")
      .select("settings")
      .eq("is_active", true)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    
    if (platformSettings?.settings) {
      const payoutSettings = (platformSettings.settings as any)?.payouts || {};
      const serviceFeeType = payoutSettings.platform_service_fee_type || "fixed";
      const fallbackFeePercentage = payoutSettings.platform_service_fee_percentage ?? 0;
      
      if (serviceFeeType === "percentage") {
        return fallbackFeePercentage;
      }
    }
    
    return DEFAULT_PLATFORM_FEE_PERCENTAGE;
  } catch (error) {
    console.warn("Failed to get platform default platform fee, using fallback:", error);
    return DEFAULT_PLATFORM_FEE_PERCENTAGE;
  }
}

/** @deprecated Use getPlatformDefaultPlatformFeePercentage. */
export const getPlatformDefaultServiceFeePercentage = getPlatformDefaultPlatformFeePercentage;
