import "server-only";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Dev-only override when a parent process injects a stale SUPABASE_SERVICE_ROLE_KEY. */
export function readServiceRoleFromEnvLocalFile(): string | null {
  try {
    const envPath = join(process.cwd(), ".env.local");
    const text = readFileSync(envPath, "utf8");
    const match = text.match(/^SUPABASE_SERVICE_ROLE_KEY=(.+)$/m);
    return match?.[1]?.trim() ?? null;
  } catch {
    return null;
  }
}
