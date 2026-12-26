import { parseLegalDobIso, validateLegalDobParts } from "@beautonomi/utils";

/** Provider onboarding and Didit legal details both require 18+. */
export const PROVIDER_ONBOARDING_MIN_AGE = 18;

export function providerOnboardingDobError(
  iso: string | null | undefined,
  minAge: number = PROVIDER_ONBOARDING_MIN_AGE,
): string | null {
  if (!iso?.trim()) return "Date of birth is required";
  return validateLegalDobParts(parseLegalDobIso(iso.trim()), { minAge });
}

/** True only when a stored YYYY-MM-DD date of birth is parseable and under minAge. */
export function isKnownUnderMinAge(
  iso: string | null | undefined,
  minAge: number = PROVIDER_ONBOARDING_MIN_AGE,
): boolean {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
  const error = validateLegalDobParts(parseLegalDobIso(iso), { minAge });
  return typeof error === "string" && error.includes("at least");
}

export function maxIsoDateForMinAge(minAge: number = PROVIDER_ONBOARDING_MIN_AGE, now = new Date()): string {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  d.setFullYear(d.getFullYear() - minAge);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}
