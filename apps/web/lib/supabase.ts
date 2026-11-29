import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { getSupabasePublicConfig } from "./env";

let browserClient: SupabaseClient | null = null;
let cachedKey: string | null = null;

/**
 * Browser Supabase client using ONLY NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY.
 * Safe because row-level security (RLS) is enabled on every Postgres table.
 * Returns null when public Supabase env vars are unset (fixture mode).
 */
export function getSupabaseBrowserClient(): SupabaseClient | null {
  const cfg = getSupabasePublicConfig();
  if (!cfg) return null;

  const cacheSignature = `${cfg.url}::${cfg.anonKey}`;
  if (!browserClient || cachedKey !== cacheSignature) {
    browserClient = createClient(cfg.url, cfg.anonKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: false,
      },
    });
    cachedKey = cacheSignature;
  }
  return browserClient;
}

export function resetSupabaseBrowserClient(): void {
  browserClient = null;
  cachedKey = null;
}
