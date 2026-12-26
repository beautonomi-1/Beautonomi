/**
 * Travel Fee Engine
 * 
 * Calculates travel fees and travel time for at-home service appointments.
 * Supports multiple pricing strategies:
 * - Flat fee by zone
 * - Distance-based pricing
 * - Tiered pricing by radius
 * 
 * @module lib/travel/travelFeeEngine
 */

import { haversineDistanceKm } from "@/lib/geo/distance";
import { addMoney, multiplyMoney, subtractMoney } from "@beautonomi/utils";

// ============================================================================
// TYPES
// ============================================================================

/**
 * Geographic coordinates
 */
export interface Coordinates {
  latitude: number;
  longitude: number;
}

/**
 * Address for at-home service
 */
export interface ServiceAddress {
  line1: string;
  line2?: string;
  city: string;
  state?: string;
  postalCode?: string;
  country?: string;
  coordinates?: Coordinates;
}

/**
 * Travel zone definition
 */
export interface TravelZone {
  id: string;
  name: string;
  /** Postcodes/zip codes in this zone */
  postalCodes: string[];
  /** Or cities in this zone */
  cities: string[];
  /** Fee for this zone */
  fee: number;
  /** Estimated travel time in minutes */
  travelTimeMinutes: number;
}

/**
 * Distance-based pricing tier
 */
export interface DistanceTier {
  /** Maximum distance in km for this tier */
  maxDistanceKm: number;
  /** Fee for this tier */
  fee: number;
  /** Estimated minutes per km for travel time */
  minutesPerKm: number;
}

/**
 * Travel fee rules configuration
 */
export interface TravelFeeRules {
  /** Pricing strategy */
  strategy: "flat" | "zone" | "distance" | "tiered";
  
  /** Flat fee (if strategy is "flat") */
  flatFee?: number;
  
  /** Zones (if strategy is "zone") */
  zones?: TravelZone[];
  
  /** Per-km rate (if strategy is "distance") */
  perKmRate?: number;
  
  /** Minimum fee (if strategy is "distance") */
  minimumFee?: number;
  
  /** Maximum fee cap */
  maximumFee?: number;
  
  /** Distance tiers (if strategy is "tiered") */
  tiers?: DistanceTier[];
  
  /** Maximum service radius in km */
  maxRadiusKm?: number;
  
  /** Free travel radius in km (no fee within this distance) */
  freeRadiusKm?: number;
  
  /** Base travel time in minutes (minimum time) */
  baseTravelTimeMinutes?: number;
  
  /** Minutes per km for travel time estimation */
  defaultMinutesPerKm?: number;
}

/**
 * Travel fee calculation result
 */
export interface TravelFeeResult {
  /** Calculated travel fee */
  fee: number;
  /** Estimated travel time in minutes (one way) */
  travelTimeMinutes: number;
  /** Total travel time including return (if applicable) */
  totalTravelTimeMinutes: number;
  /** Whether the address is within service area */
  withinServiceArea: boolean;
  /** Reason if outside service area */
  outsideReason?: string;
  /** Distance in km (if calculated) */
  distanceKm?: number;
  /** Zone name (if zone-based) */
  zoneName?: string;
  /** Tier applied (if tiered) */
  tierIndex?: number;
  /** Breakdown for display */
  breakdown: {
    label: string;
    amount: number;
  }[];
}

// ============================================================================
// DEFAULT CONFIGURATION
// ============================================================================

/**
 * Default travel fee rules
 * Can be overridden by provider settings
 */
export const DEFAULT_TRAVEL_FEE_RULES: TravelFeeRules = {
  strategy: "tiered",
  maximumFee: 500, // R500 max
  maxRadiusKm: 50,
  freeRadiusKm: 5,
  baseTravelTimeMinutes: 15,
  defaultMinutesPerKm: 2,
  tiers: [
    { maxDistanceKm: 5, fee: 0, minutesPerKm: 2 },
    { maxDistanceKm: 10, fee: 50, minutesPerKm: 2 },
    { maxDistanceKm: 20, fee: 100, minutesPerKm: 2.5 },
    { maxDistanceKm: 30, fee: 150, minutesPerKm: 3 },
    { maxDistanceKm: 50, fee: 250, minutesPerKm: 3 },
  ],
};

/**
 * Example zone-based rules for South African cities
 */
export const SOUTH_AFRICA_ZONE_RULES: TravelFeeRules = {
  strategy: "zone",
  maximumFee: 500,
  maxRadiusKm: 100,
  zones: [
    {
      id: "zone-1",
      name: "Inner City",
      postalCodes: ["2001", "2017", "2107"],
      cities: ["Johannesburg CBD", "Braamfontein", "Hillbrow"],
      fee: 0,
      travelTimeMinutes: 15,
    },
    {
      id: "zone-2",
      name: "Northern Suburbs",
      postalCodes: ["2196", "2191", "2055"],
      cities: ["Sandton", "Rosebank", "Hyde Park"],
      fee: 50,
      travelTimeMinutes: 25,
    },
    {
      id: "zone-3",
      name: "Eastern Suburbs",
      postalCodes: ["2198", "2092"],
      cities: ["Bedfordview", "Edenvale"],
      fee: 75,
      travelTimeMinutes: 30,
    },
    {
      id: "zone-4",
      name: "Western Suburbs",
      postalCodes: ["1709", "1724"],
      cities: ["Roodepoort", "Randburg"],
      fee: 75,
      travelTimeMinutes: 35,
    },
    {
      id: "zone-5",
      name: "Pretoria",
      postalCodes: ["0001", "0002", "0181"],
      cities: ["Pretoria", "Centurion"],
      fee: 150,
      travelTimeMinutes: 45,
    },
  ],
};

// ============================================================================
// CALCULATION FUNCTIONS
// ============================================================================

/**
 * Calculate distance between two coordinates (Haversine).
 * Uses shared geo util so distance matches provider cards, location validate, and Mapbox service.
 */
export function calculateDistance(
  from: Coordinates,
  to: Coordinates
): number {
  return haversineDistanceKm(from, to);
}

/**
 * Find zone for an address
 */
export function findZone(
  address: ServiceAddress,
  zones: TravelZone[]
): TravelZone | null {
  // Try to match by postal code first
  if (address.postalCode) {
    const normalizedPostal = address.postalCode.replace(/\s/g, "");
    for (const zone of zones) {
      if (zone.postalCodes.some(pc => pc.replace(/\s/g, "") === normalizedPostal)) {
        return zone;
      }
    }
  }
  
  // Try to match by city
  if (address.city) {
    const normalizedCity = address.city.toLowerCase().trim();
    for (const zone of zones) {
      if (zone.cities.some(c => c.toLowerCase().trim() === normalizedCity)) {
        return zone;
      }
    }
  }
  
  return null;
}

/**
 * Find tier for a distance
 */
export function findTier(
  distanceKm: number,
  tiers: DistanceTier[]
): { tier: DistanceTier; index: number } | null {
  // Sort tiers by max distance ascending
  const sortedTiers = [...tiers].sort((a, b) => a.maxDistanceKm - b.maxDistanceKm);
  
  for (let i = 0; i < sortedTiers.length; i++) {
    if (distanceKm <= sortedTiers[i].maxDistanceKm) {
      return { tier: sortedTiers[i], index: i };
    }
  }
  
  return null;
}

/**
 * Options for computeTravelFee (e.g. override distance when using Mapbox driving distance).
 */
export interface ComputeTravelFeeOptions {
  /** When set, use this distance (km) instead of haversine between baseLocation and client coordinates. */
  overrideDistanceKm?: number;
  /** Provider book-anyway: compute fee beyond max radius / tier using last tier rules. */
  ignoreServiceArea?: boolean;
}

/**
 * Calculate travel fee based on rules
 */
export function computeTravelFee(
  baseLocation: Coordinates | null,
  clientAddress: ServiceAddress,
  rules: TravelFeeRules = DEFAULT_TRAVEL_FEE_RULES,
  options?: ComputeTravelFeeOptions
): TravelFeeResult {
  const breakdown: { label: string; amount: number }[] = [];
  
  // Strategy: Flat fee
  if (rules.strategy === "flat") {
    const fee = rules.flatFee || 0;
    breakdown.push({ label: "Flat travel fee", amount: fee });
    
    return {
      fee: Math.min(fee, rules.maximumFee || Infinity),
      travelTimeMinutes: rules.baseTravelTimeMinutes || 30,
      totalTravelTimeMinutes: (rules.baseTravelTimeMinutes || 30) * 2,
      withinServiceArea: true,
      breakdown,
    };
  }
  
  // Strategy: Zone-based
  if (rules.strategy === "zone" && rules.zones) {
    const zone = findZone(clientAddress, rules.zones);

    if (!zone) {
      if (options?.ignoreServiceArea) {
        const fallbackFee = rules.minimumFee || rules.flatFee || 50;
        breakdown.push({ label: "Estimated travel fee (outside zones)", amount: fallbackFee });
        const travelTime = rules.baseTravelTimeMinutes || 30;
        return {
          fee: Math.min(fallbackFee, rules.maximumFee || Infinity),
          travelTimeMinutes: Math.round(travelTime),
          totalTravelTimeMinutes: Math.round(travelTime * 2),
          withinServiceArea: true,
          breakdown,
        };
      }
      return {
        fee: 0,
        travelTimeMinutes: 0,
        totalTravelTimeMinutes: 0,
        withinServiceArea: false,
        outsideReason: "Address not within any service zone",
        breakdown: [],
      };
    }
    
    breakdown.push({ label: `${zone.name} zone fee`, amount: zone.fee });
    
    return {
      fee: Math.min(zone.fee, rules.maximumFee || Infinity),
      travelTimeMinutes: zone.travelTimeMinutes,
      totalTravelTimeMinutes: zone.travelTimeMinutes * 2,
      withinServiceArea: true,
      zoneName: zone.name,
      breakdown,
    };
  }
  
  // For distance-based and tiered, we need coordinates
  if (!baseLocation || !clientAddress.coordinates) {
    // Fall back to flat fee or minimum if no coordinates
    const fallbackFee = rules.minimumFee || rules.flatFee || 50;
    breakdown.push({ label: "Estimated travel fee (no coordinates)", amount: fallbackFee });
    
    return {
      fee: Math.min(fallbackFee, rules.maximumFee || Infinity),
      travelTimeMinutes: rules.baseTravelTimeMinutes || 30,
      totalTravelTimeMinutes: (rules.baseTravelTimeMinutes || 30) * 2,
      withinServiceArea: true,
      breakdown,
    };
  }
  
  // Calculate distance (use override when provided, e.g. Mapbox driving distance)
  const distanceKm =
    options?.overrideDistanceKm != null && Number.isFinite(options.overrideDistanceKm)
      ? options.overrideDistanceKm
      : calculateDistance(baseLocation, clientAddress.coordinates);
  
  // Check if within max radius
  if (!options?.ignoreServiceArea && rules.maxRadiusKm && distanceKm > rules.maxRadiusKm) {
    return {
      fee: 0,
      travelTimeMinutes: 0,
      totalTravelTimeMinutes: 0,
      withinServiceArea: false,
      outsideReason: `Address is ${distanceKm.toFixed(1)}km away, max service radius is ${rules.maxRadiusKm}km`,
      distanceKm,
      breakdown: [],
    };
  }
  
  // Check if within free radius
  if (rules.freeRadiusKm && distanceKm <= rules.freeRadiusKm) {
    breakdown.push({ label: `Within free ${rules.freeRadiusKm}km radius`, amount: 0 });
    
    const travelTime = Math.max(
      rules.baseTravelTimeMinutes || 15,
      distanceKm * (rules.defaultMinutesPerKm || 2)
    );
    
    return {
      fee: 0,
      travelTimeMinutes: Math.round(travelTime),
      totalTravelTimeMinutes: Math.round(travelTime * 2),
      withinServiceArea: true,
      distanceKm,
      breakdown,
    };
  }
  
  // Strategy: Distance-based
  if (rules.strategy === "distance") {
    const baseFee = rules.minimumFee || 0;
    const perKmRate = rules.perKmRate || 5;

    // §Release-audit 2026-04: the breakdown lines must sum to the same
    // charged amount that's returned in `fee` — the customer booking UI
    // renders these rows under the travel-fee total and any mismatch is
    // immediately visible (and wrong on receipts). Previously we pushed
    // the gross `distanceKm * perKmRate` even when `freeRadiusKm` capped
    // the actual charge below it.
    const freeKm =
      typeof rules.freeRadiusKm === "number" && rules.freeRadiusKm > 0
        ? rules.freeRadiusKm
        : 0;
    const chargeableDistance = Math.max(0, distanceKm - freeKm);
    const distanceFee = multiplyMoney(perKmRate, chargeableDistance);
    const totalFee = addMoney(baseFee, distanceFee);

    if (baseFee > 0) {
      breakdown.push({ label: "Base fee", amount: baseFee });
    }
    if (freeKm > 0) {
      breakdown.push({
        label: `Free within ${freeKm}km of base location`,
        amount: 0,
      });
      if (chargeableDistance > 0) {
        breakdown.push({
          label: `Distance fee (${chargeableDistance.toFixed(1)}km @ ${perKmRate}/km)`,
          amount: distanceFee,
        });
      }
    } else {
      breakdown.push({
        label: `Distance fee (${distanceKm.toFixed(1)}km @ ${perKmRate}/km)`,
        amount: distanceFee,
      });
    }

    const cappedTotal = Math.min(
      totalFee,
      rules.maximumFee ?? Infinity,
    );
    if (rules.maximumFee != null && totalFee > rules.maximumFee) {
      breakdown.push({
        label: `Capped at maximum fee`,
        amount: subtractMoney(subtractMoney(cappedTotal, baseFee), distanceFee),
      });
    }

    const travelTime = Math.max(
      rules.baseTravelTimeMinutes || 15,
      distanceKm * (rules.defaultMinutesPerKm || 2)
    );

    return {
      fee: cappedTotal,
      travelTimeMinutes: Math.round(travelTime),
      totalTravelTimeMinutes: Math.round(travelTime * 2),
      withinServiceArea: true,
      distanceKm,
      breakdown,
    };
  }
  
  // Strategy: Tiered
  if (rules.strategy === "tiered" && rules.tiers) {
    const sortedTiers = [...rules.tiers].sort((a, b) => a.maxDistanceKm - b.maxDistanceKm);
    let tierResult = findTier(distanceKm, sortedTiers);
    if (
      !tierResult &&
      options?.ignoreServiceArea &&
      sortedTiers.length > 0
    ) {
      tierResult = { tier: sortedTiers[sortedTiers.length - 1], index: sortedTiers.length - 1 };
    }

    if (!tierResult) {
      return {
        fee: 0,
        travelTimeMinutes: 0,
        totalTravelTimeMinutes: 0,
        withinServiceArea: false,
        outsideReason: `Address is ${distanceKm.toFixed(1)}km away, beyond max service tier`,
        distanceKm,
        breakdown: [],
      };
    }
    
    const { tier, index } = tierResult;
    
    breakdown.push({ label: `Tier ${index + 1} fee (up to ${tier.maxDistanceKm}km)`, amount: tier.fee });
    
    const travelTime = Math.max(
      rules.baseTravelTimeMinutes || 15,
      distanceKm * tier.minutesPerKm
    );
    
    return {
      fee: Math.min(tier.fee, rules.maximumFee || Infinity),
      travelTimeMinutes: Math.round(travelTime),
      totalTravelTimeMinutes: Math.round(travelTime * 2),
      withinServiceArea: true,
      distanceKm,
      tierIndex: index,
      breakdown,
    };
  }
  
  // Fallback
  return {
    fee: rules.minimumFee || 0,
    travelTimeMinutes: rules.baseTravelTimeMinutes || 30,
    totalTravelTimeMinutes: (rules.baseTravelTimeMinutes || 30) * 2,
    withinServiceArea: true,
    breakdown: [{ label: "Default fee", amount: rules.minimumFee || 0 }],
  };
}

/**
 * Estimate travel time only (without fee calculation)
 */
export function computeTravelTime(
  baseLocation: Coordinates | null,
  clientAddress: ServiceAddress,
  rules: Partial<TravelFeeRules> = {}
): number {
  const baseTravelTime = rules.baseTravelTimeMinutes || 30;
  const minutesPerKm = rules.defaultMinutesPerKm || 2;
  
  if (!baseLocation || !clientAddress.coordinates) {
    return baseTravelTime;
  }
  
  const distanceKm = calculateDistance(baseLocation, clientAddress.coordinates);
  return Math.max(baseTravelTime, Math.round(distanceKm * minutesPerKm));
}

// ============================================================================
// FORMATTING HELPERS
// ============================================================================

/**
 * Format travel fee for display
 */
export function formatTravelFee(fee: number, currency: string = "R"): string {
  if (fee === 0) {
    return "Free";
  }
  return `${currency}${fee.toFixed(0)}`;
}

/**
 * Format travel time for display
 */
export function formatTravelTime(minutes: number): string {
  if (minutes < 60) {
    return `${minutes} min`;
  }
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  if (mins === 0) {
    return `${hours}h`;
  }
  return `${hours}h ${mins}m`;
}

/**
 * Format distance for display
 */
export function formatDistance(km: number): string {
  if (km < 1) {
    return `${Math.round(km * 1000)}m`;
  }
  return `${km.toFixed(1)}km`;
}

// ============================================================================
// VALIDATION HELPERS
// ============================================================================

/**
 * Validate if an address is serviceable
 */
export function isAddressServiceable(
  baseLocation: Coordinates | null,
  clientAddress: ServiceAddress,
  rules: TravelFeeRules = DEFAULT_TRAVEL_FEE_RULES
): { serviceable: boolean; reason?: string } {
  const result = computeTravelFee(baseLocation, clientAddress, rules);
  
  return {
    serviceable: result.withinServiceArea,
    reason: result.outsideReason,
  };
}

/**
 * Get all available zones (for display in UI)
 */
export function getAvailableZones(rules: TravelFeeRules): TravelZone[] {
  return rules.zones || [];
}

/**
 * Get tier description for display
 */
export function getTierDescription(rules: TravelFeeRules): string[] {
  if (!rules.tiers) return [];
  
  return rules.tiers.map((tier, i) => {
    const prevMax = i === 0 ? 0 : rules.tiers![i - 1].maxDistanceKm;
    if (tier.fee === 0) {
      return `Free within ${tier.maxDistanceKm}km`;
    }
    return `R${tier.fee} for ${prevMax}-${tier.maxDistanceKm}km`;
  });
}
