const NESTED_RESULT_KEYS = ["providerOps", "reviewFraud", "dunning", "refunds"] as const;

/**
 * Failures on an agent cron payload. A `skipped` / `reason` result is not a failure.
 * Looks at `error`, `errors`, `counts.errors`, and the nested role results the
 * provider-ops cron returns beside the workforce sweep.
 */
export function collectAgentResultErrors(value: unknown, depth = 0): string[] {
  if (depth > 3 || value == null) return [];
  if (Array.isArray(value)) {
    return value.flatMap((item) => collectAgentResultErrors(item, depth + 1));
  }
  if (typeof value !== "object") return [];

  const row = value as Record<string, unknown>;
  const errors: string[] = [];
  if (typeof row.error === "string" && row.error) errors.push(row.error);
  pushStringList(errors, row.errors);
  if (row.counts && typeof row.counts === "object") {
    pushStringList(errors, (row.counts as { errors?: unknown }).errors);
  }
  for (const key of NESTED_RESULT_KEYS) {
    if (key in row) errors.push(...collectAgentResultErrors(row[key], depth + 1));
  }
  return errors;
}

/**
 * Flatten every failure the workforce cron actually returns.
 * Skipped agents (gated or inactive) are not failures.
 */
export function collectWorkforceSweepErrors(params: {
  results: Array<Record<string, unknown>>;
  triageBackstop: Record<string, unknown>;
  followUps: Record<string, unknown>;
  moderation: Record<string, unknown>;
}): string[] {
  return [
    ...collectAgentResultErrors(params.results),
    ...collectAgentResultErrors(params.triageBackstop),
    ...collectAgentResultErrors(params.followUps),
    ...collectAgentResultErrors(params.moderation),
  ];
}

function pushStringList(target: string[], value: unknown): void {
  if (!Array.isArray(value)) return;
  for (const item of value) {
    if (typeof item === "string" && item) target.push(item);
  }
}