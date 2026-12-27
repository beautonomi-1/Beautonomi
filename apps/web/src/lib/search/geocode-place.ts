import "server-only";
import { getMapboxService } from "@/lib/mapbox/mapbox";
import { placeFieldsFromGeocodeFeature } from "@/lib/mapbox/place-fields-from-geocode";
import { shortenPlaceLabel } from "@beautonomi/utils";

export type GeocodedPlace = {
  label: string;
  lat: number;
  lng: number;
  placeType: string;
  radiusKm: number;
  relevance: number;
};

function radiusForType(placeType: string): number {
  if (placeType.includes("postcode")) return 5;
  if (placeType.includes("neighborhood") || placeType.includes("locality")) return 6;
  if (placeType.includes("place")) return 20;
  return 8;
}

export async function geocodePlaceText(args: {
  placeText: string;
  countryCode: string;
  language: string;
  proximity?: { lat: number; lng: number };
}): Promise<{ primary: GeocodedPlace | null; alternatives: GeocodedPlace[] }> {
  try {
    const mapbox = await getMapboxService();
    const features = await mapbox.geocode(args.placeText, {
      country: args.countryCode,
      language: args.language,
      types: ["neighborhood", "locality", "place", "postcode", "district"],
      limit: 3,
      proximity: args.proximity
        ? { latitude: args.proximity.lat, longitude: args.proximity.lng }
        : undefined,
    });
    const mapped: GeocodedPlace[] = features.map((f: any) => {
      const placeType = Array.isArray(f.place_type) ? f.place_type[0] : "locality";
      return {
        label: f.place_name ?? args.placeText,
        lat: f.center?.[1] ?? 0,
        lng: f.center?.[0] ?? 0,
        placeType,
        radiusKm: radiusForType(placeType),
        relevance: f.relevance ?? 1,
      };
    }).filter((p) => p.lat && p.lng);
    if (mapped.length === 0) return { primary: null, alternatives: [] };
    const primary = mapped[0]!;
    const alternatives =
      mapped.length > 1 &&
      mapped[1] &&
      primary.relevance - mapped[1].relevance <= 0.1 &&
      !mapped[1].label.split(",")[0]?.includes(primary.label.split(",")[0] ?? "")
        ? mapped.slice(1, 3)
        : [];
    return { primary, alternatives };
  } catch {
    return { primary: null, alternatives: [] };
  }
}

/** Neighborhood / locality / place label for NL search samples. */
export async function reverseGeocodeLocality(args: {
  lat: number;
  lng: number;
  language: string;
}): Promise<string | null> {
  try {
    const mapbox = await getMapboxService();
    const features = await mapbox.reverseGeocodeFeatures(
      { latitude: args.lat, longitude: args.lng },
      {
        language: args.language,
        types: ["neighborhood", "locality", "place", "district"],
        limit: 5,
      },
    );
    const preferred = ["neighborhood", "locality", "place", "district"];
    for (const type of preferred) {
      const hit = features.find((f) => (f.place_type ?? []).includes(type) || f.id?.startsWith(`${type}.`));
      const label = shortenPlaceLabel(hit?.text || hit?.place_name || "");
      if (label.length >= 2) return label;
    }
    const first = features[0];
    if (first) {
      const fields = placeFieldsFromGeocodeFeature(first);
      const label = shortenPlaceLabel(fields.neighborhood || fields.metro || first.text || first.place_name || "");
      if (label.length >= 2) return label;
    }
    return null;
  } catch {
    return null;
  }
}
