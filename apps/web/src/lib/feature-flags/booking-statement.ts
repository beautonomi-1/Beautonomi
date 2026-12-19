/** Kill-switch for canonical booking money statement on APIs and PDFs (legacy fields remain). */
export function isBookingStatementV1Enabled(): boolean {
  const raw = process.env.BOOKING_STATEMENT_V1 ?? process.env.NEXT_PUBLIC_BOOKING_STATEMENT_V1 ?? "true";
  return String(raw).toLowerCase() !== "false" && String(raw) !== "0";
}