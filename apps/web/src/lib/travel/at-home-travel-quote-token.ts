import { createHmac, timingSafeEqual } from "crypto";
import type { AtHomeNormalizedAddress, AtHomeTravelQuoteResult } from "@/lib/travel/quote-at-home-travel";

const DEFAULT_TTL_SECONDS = 15 * 60;

export type TravelQuoteTokenPayload = {
  providerId: string;
  exp: number;
  lat: number;
  lng: number;
  travelFee: number;
  distanceKm: number;
  bufferMinutes: number;
  zoneId: string | null;
  originLocationId: string | null;
  addressFingerprint: string;
};

export function hasTravelQuoteSigningSecret(): boolean {
  return Boolean(
    process.env.TRAVEL_QUOTE_TOKEN_SECRET?.trim() ||
      process.env.RECEIPT_DOWNLOAD_TOKEN_SECRET?.trim() ||
      process.env.RETENTION_LINK_SECRET?.trim(),
  );
}

function getSecret(): string {
  const s =
    process.env.TRAVEL_QUOTE_TOKEN_SECRET?.trim() ||
    process.env.RECEIPT_DOWNLOAD_TOKEN_SECRET?.trim() ||
    process.env.RETENTION_LINK_SECRET?.trim();
  if (!s) throw new Error("TRAVEL_QUOTE_TOKEN_SECRET is not configured");
  return s;
}

function addressFingerprint(address: AtHomeNormalizedAddress): string {
  const norm = [
    address.line1,
    address.city,
    address.postalCode,
    address.coordinates.latitude.toFixed(6),
    address.coordinates.longitude.toFixed(6),
  ]
    .join("|")
    .toLowerCase()
    .trim();
  return createHmac("sha256", "travel-quote-fp").update(norm).digest("hex").slice(0, 32);
}

function signPayload(payload: TravelQuoteTokenPayload): string {
  const body = JSON.stringify(payload);
  const sig = createHmac("sha256", getSecret()).update(body).digest("base64url");
  return `${Buffer.from(body).toString("base64url")}.${sig}`;
}

export function mintAtHomeTravelQuoteToken(
  providerId: string,
  address: AtHomeNormalizedAddress,
  quote: Pick<
    AtHomeTravelQuoteResult,
    "travelFee" | "distanceKm" | "bufferMinutes" | "zoneId" | "origin"
  >,
  ttlSeconds = DEFAULT_TTL_SECONDS,
): { token: string; expiresAt: string; payload: TravelQuoteTokenPayload } {
  const payload: TravelQuoteTokenPayload = {
    providerId,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
    lat: address.coordinates.latitude,
    lng: address.coordinates.longitude,
    travelFee: quote.travelFee,
    distanceKm: quote.distanceKm,
    bufferMinutes: quote.bufferMinutes,
    zoneId: quote.zoneId,
    originLocationId: quote.origin?.locationId ?? null,
    addressFingerprint: addressFingerprint(address),
  };
  return {
    token: signPayload(payload),
    expiresAt: new Date(payload.exp * 1000).toISOString(),
    payload,
  };
}

export function verifyAtHomeTravelQuoteToken(
  token: string,
): { valid: true; payload: TravelQuoteTokenPayload } | { valid: false; reason: string } {
  const parts = token.split(".");
  if (parts.length !== 2) return { valid: false, reason: "malformed" };
  const [bodyB64, sig] = parts;
  let body: string;
  try {
    body = Buffer.from(bodyB64, "base64url").toString("utf8");
  } catch {
    return { valid: false, reason: "malformed" };
  }
  const expected = createHmac("sha256", getSecret()).update(body).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { valid: false, reason: "signature" };
  }
  let payload: TravelQuoteTokenPayload;
  try {
    payload = JSON.parse(body) as TravelQuoteTokenPayload;
  } catch {
    return { valid: false, reason: "payload" };
  }
  if (payload.exp < Math.floor(Date.now() / 1000)) {
    return { valid: false, reason: "expired" };
  }
  return { valid: true, payload };
}

export function addressMatchesQuoteToken(
  address: AtHomeNormalizedAddress,
  payload: TravelQuoteTokenPayload,
): boolean {
  return addressFingerprint(address) === payload.addressFingerprint;
}