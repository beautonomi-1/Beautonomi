import type { SupabaseClient } from "@supabase/supabase-js";
import { subtractMoney, multiplyMoney, addMoney, computeCatalogPackageServiceDiscount } from "@beautonomi/utils";
import { validateProviderCatalogPackageMatch } from "@/lib/bookings/validate-provider-package-booking";

export type GroupProductLike = Record<string, unknown>;

export function groupProductLineTotal(product: GroupProductLike): number {
  const qty = Math.max(1, Number(product.quantity ?? 1) || 1);
  return Math.max(
    0,
    Number(
      product.total_price ??
        product.totalPrice ??
        multiplyMoney(Number(product.unit_price ?? product.unitPrice ?? 0) || 0, qty),
    ) || 0,
  );
}

export function normalizeGroupProductRows(products: GroupProductLike[]) {
  return products
    .map((p) => ({
      product_id: String(p.product_id ?? p.productId ?? ""),
      product_variant_id: (p.product_variant_id ?? p.productVariantId ?? null) as string | null,
      quantity: Math.max(1, Math.floor(Number(p.quantity) || 1)),
    }))
    .filter((p) => p.product_id.length > 0);
}

export function groupParticipantServiceRows(
  participants: Array<Record<string, unknown>>,
  fallbackServiceId?: string | null,
) {
  return participants
    .map((p) => ({
      offering_id: String(p.service_id ?? p.serviceId ?? fallbackServiceId ?? ""),
    }))
    .filter((p) => p.offering_id.length > 0);
}

/**
 * Split a group package discount across participant service totals.
 * The last share absorbs rounding so the shares add up to the discount.
 * Products and travel are not discounted.
 */
export function allocateGroupPackageDiscount(
  serviceTotals: number[],
  packageDiscount: number,
): number[] {
  const discount = Math.max(0, Number(packageDiscount) || 0);
  const weights = serviceTotals.map((value) => Math.max(0, Number(value) || 0));
  const base = weights.reduce((sum, value) => addMoney(sum, value), 0);
  if (!(discount > 0) || !(base > 0) || weights.length === 0) {
    return weights.map(() => 0);
  }
  const capped = Math.min(discount, base);
  const shares = weights.map(() => 0);
  let allocated = 0;
  const lastIndex = weights.length - 1;
  for (let i = 0; i < lastIndex; i++) {
    const share = Math.min(
      weights[i],
      Math.round(((capped * weights[i]) / base) * 100) / 100,
    );
    shares[i] = share;
    allocated = addMoney(allocated, share);
  }
  shares[lastIndex] = Math.max(0, Math.min(weights[lastIndex], subtractMoney(capped, allocated)));
  return shares;
}

export function groupPackageTotal(params: {
  participantTotal: number;
  productTotal: number;
  travelFee: number;
  packageDiscount: number;
}) {
  return addMoney(
    Math.max(0, subtractMoney(params.participantTotal, params.packageDiscount)),
    addMoney(Math.max(0, params.productTotal), Math.max(0, params.travelFee)),
  );
}

export async function validateAndPriceGroupPackage(params: {
  supabaseAdmin: SupabaseClient;
  providerId: string;
  packageId: string | null | undefined;
  locationType: string;
  locationId: string | null | undefined;
  participantRows: Array<Record<string, unknown>>;
  fallbackServiceId?: string | null;
  productRows: GroupProductLike[];
  participantTotal: number;
  /** See {@link validateProviderCatalogPackageMatch} — used when creating a group shell before participants. */
  allowEmptyServices?: boolean;
}): Promise<
  | { ok: true; packageDiscount: number }
  | { ok: false; message: string; code: string }
> {
  if (!params.packageId) {
    return { ok: true, packageDiscount: 0 };
  }

  const validation = await validateProviderCatalogPackageMatch({
    supabaseAdmin: params.supabaseAdmin,
    providerId: params.providerId,
    packageId: params.packageId,
    locationType: params.locationType,
    locationId: params.locationId,
    services: groupParticipantServiceRows(params.participantRows, params.fallbackServiceId),
    products: normalizeGroupProductRows(params.productRows),
    allowEmptyServices: params.allowEmptyServices,
  });

  if (validation.ok === false) return validation;

  return {
    ok: true,
    packageDiscount: computeCatalogPackageServiceDiscount(
      validation.pkg,
      Math.max(0, params.participantTotal),
    ),
  };
}
