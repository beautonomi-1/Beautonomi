import { NextResponse } from "next/server";
import { requirePublicTenant } from "@/lib/tenant/require-public-tenant";
import { isFeatureEnabledServer } from "@/lib/server/feature-flags";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const tenantRes = await requirePublicTenant(request);
  if (tenantRes instanceof NextResponse) return tenantRes;
  const enabled = await isFeatureEnabledServer("search.natural_language", tenantRes.tenantId);
  if (!enabled) {
    return NextResponse.json({ data: { samples: [] }, error: null });
  }
  const { searchParams } = new URL(request.url);
  const locale = searchParams.get("locale") ?? "en";
  return NextResponse.json({
    data: {
      samples: [
        { key: "sample1", template: true },
        { key: "sample2", template: true },
        { key: "sample3", template: true },
        locale,
      ],
    },
    error: null,
  });
}