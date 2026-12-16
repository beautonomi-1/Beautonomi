/** Toast copy for a bulk payout approve that skipped some rows. */
export function bulkApproveSkipMessage(result: {
  skipped_count: number;
  skipped?: Array<{ reason?: string | null }>;
}): string | null {
  if (result.skipped_count <= 0) return null;
  const noun = result.skipped_count === 1 ? "payout" : "payouts";
  const reasons = [
    ...new Set(
      (result.skipped ?? [])
        .map((row) => (row.reason ?? "").trim())
        .filter((reason) => reason.length > 0),
    ),
  ];
  const detail = reasons.slice(0, 2).join(" ");
  return detail
    ? `${result.skipped_count} ${noun} skipped. ${detail}`
    : `${result.skipped_count} ${noun} skipped.`;
}
