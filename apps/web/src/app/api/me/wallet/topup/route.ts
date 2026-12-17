import { NextRequest } from "next/server";
import { z } from "zod";
import { getSupabaseServer } from "@/lib/supabase/server";
import { requireRoleInApi, successResponse, handleApiError } from "@/lib/supabase/api-helpers";
import { resolveTenantIdWithZaFallback } from "@/lib/tenant/resolve-tenant-from-db";
import { convertToSmallestUnit } from "@/lib/payments/paystack";
import { initializeOnlinePayment } from "@/lib/payments/online-payment";
import { resolveHostedCheckoutCallbacks } from "@/lib/payments/resolve-paystack-hosted-callback";
import { getTenantRegionConfig } from "@/lib/regions/config";
import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { assertTransactionalMarketAllowedForTenantId } from "@/lib/tenant/market-availability";

const schema = z.object({
  amount: z.coerce.number().min(1, "Minimum top up amount is 1"),
  callback_url: z.string().optional(),
});

export async function POST(request: NextRequest) {
  try {
    const { user } = await requireRoleInApi(["customer", "provider_owner", "provider_staff", "superadmin"], request);
    const supabase = await getSupabaseServer(request);

    const body = schema.parse(await request.json());

    const { data: userRow } = await supabase
      .from("users")
      .select("email")
      .eq("id", user.id)
      .single();

    const email = (userRow as any)?.email;
    if (!email) throw new Error("User email is required");

    const tenantId = await resolveTenantIdWithZaFallback(request);
    const marketGuard = await assertTransactionalMarketAllowedForTenantId(
      request,
      getSupabaseAdmin(),
      tenantId,
    );
    if (marketGuard) return marketGuard;

    const tenantRegion = tenantId ? await getTenantRegionConfig(tenantId) : null;
    // The amount the customer typed is in the market currency shown on the wallet.
    // preferred_currency is a browse display preference and must not change the charge.
    const currency = tenantRegion?.defaultCurrency || LAST_RESORT_CURRENCY;

    // Create pending topup row first (we'll update with reference + payment_url)
    const { data: topup, error: topupError } = await (supabase.from("wallet_topups") as any)
      .insert({
        user_id: user.id,
        amount: Number(body.amount),
        currency,
        status: "pending",
        tenant_id: tenantId,
      })
      .select()
      .single();
    if (topupError) throw topupError;

    const reference = `wallet_topup_${(topup as any).id}`;
    const appUrl = (process.env.NEXT_PUBLIC_APP_URL || "https://beautonomi.com").replace(/\/$/, "");
    const callbackFromClient = body.callback_url?.trim();
    const hosted = resolveHostedCheckoutCallbacks({
      baseUrl: appUrl,
      clientCallbackUrl: callbackFromClient,
      defaultSuccessPath: "/checkout/success",
      defaultCancelPath: "/account-settings/wallet",
      query: { payment_type: "wallet_topup" },
    });
    const callbackUrl = hosted.successUrl;
    const cancelAction = `${hosted.cancelUrl}${hosted.cancelUrl.includes("?") ? "&" : "?"}topup_cancelled=1`;

    const onlineInit = await initializeOnlinePayment({
      tenantId,
      email,
      amountInSmallestUnit: convertToSmallestUnit(Number(body.amount), currency),
      currency,
      reference,
      callbackUrl,
      lineItemName: "Wallet top-up",
      metadata: {
        wallet_topup_id: (topup as any).id,
        user_id: user.id,
        amount: Number(body.amount),
        currency,
        tenant_id: tenantId,
        cancel_action: cancelAction,
      },
    });

    const paymentUrl = onlineInit.authorizationUrl || null;

    await (supabase.from("wallet_topups") as any)
      .update({
        paystack_reference: reference,
        payment_url: paymentUrl,
      })
      .eq("id", (topup as any).id);

    return successResponse({
      topup_id: (topup as any).id,
      payment_url: paymentUrl,
      /** Client can call GET /api/paystack/verify?reference=… with Bearer (system browser has no session). */
      paystack_reference: reference,
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return handleApiError(error, "Invalid request data", "VALIDATION_ERROR", 400);
    }
    return handleApiError(error, "Failed to initialize wallet topup");
  }
}

