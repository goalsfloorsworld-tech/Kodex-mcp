import { env } from "@/lib/config/env";

export type DbMode = "embedded_pglite" | "staging_postgres";

export function resolveMode(): DbMode {
  return env.STAGING_DB_URL ? "staging_postgres" : "embedded_pglite";
}

/**
 * Refuse to run DDL against something that looks like production.
 * Returns a human-readable reason, or null when the URL looks safe.
 */
export function productionSuspicion(url: string | undefined): string | null {
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  const db = parsed.pathname.replace(/^\//, "").toLowerCase();

  if (/(^|[-_.])prod(uction)?([-_.]|$)/.test(db)) {
    return `the database name "${db}" contains "prod"`;
  }
  if (/(^|[-_.])prod(uction)?([-_.]|$)/.test(host)) {
    return `the host "${host}" contains "prod"`;
  }

  // If the repo's own public Supabase URL is visible in this server's env,
  // refuse a staging URL that points at the same project ref.
  const publicUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (publicUrl) {
    const ref = /https?:\/\/([a-z0-9]+)\.supabase\./i.exec(publicUrl)?.[1];
    if (ref && host.includes(ref)) {
      return `it points at the same Supabase project (${ref}) as NEXT_PUBLIC_SUPABASE_URL`;
    }
  }
  return null;
}
