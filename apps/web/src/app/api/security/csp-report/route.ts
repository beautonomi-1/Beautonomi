import { NextRequest, NextResponse } from "next/server";
import { getClientIp } from "@/lib/rate-limit/otp-send";
import * as Sentry from "@sentry/nextjs";

const MAX_BODY_BYTES = 32_768;
const windowMs = 60_000;
const maxPerWindow = 120;
const hits = new Map<string, { count: number; resetAt: number }>();

function rateLimited(ip: string): boolean {
  const now = Date.now();
  const row = hits.get(ip);
  if (!row || now > row.resetAt) {
    hits.set(ip, { count: 1, resetAt: now + windowMs });
    return false;
  }
  row.count += 1;
  return row.count > maxPerWindow;
}

type CspReportBody = {
  "csp-report"?: Record<string, unknown>;
  body?: { violations?: Array<Record<string, unknown>> };
};

function extractReports(json: CspReportBody): Array<Record<string, unknown>> {
  if (json.body?.violations?.length) return json.body.violations;
  if (json["csp-report"]) return [json["csp-report"]];
  return [];
}

/**
 * POST /api/security/csp-report
 * Browsers post CSP violations with no session. The URL is fixed in the
 * report-uri directive, so this stays unauthenticated and rate-limited.
 */
export async function POST(request: NextRequest) {
  const ip = getClientIp(request) || "unknown";
  if (rateLimited(ip)) {
    return new NextResponse(null, { status: 204 });
  }

  const raw = await request.arrayBuffer();
  if (raw.byteLength > MAX_BODY_BYTES) {
    return new NextResponse(null, { status: 413 });
  }

  let json: CspReportBody = {};
  try {
    json = JSON.parse(new TextDecoder().decode(raw)) as CspReportBody;
  } catch {
    return new NextResponse(null, { status: 400 });
  }

  for (const report of extractReports(json)) {
    const violated = String(report["violated-directive"] ?? report.effectiveDirective ?? "");
    const blocked = String(report["blocked-uri"] ?? report.blockedURL ?? "");
    const document = String(report["document-uri"] ?? report.documentURL ?? "");
    Sentry.captureMessage("csp_violation_report", {
      level: "info",
      tags: { surface: "csp-report-only" },
      extra: { violated, blocked, document, ip_hash: ip.slice(0, 8) },
    });
  }

  return new NextResponse(null, { status: 204 });
}