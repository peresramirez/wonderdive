/**
 * Public environment configuration for Wonderdive web.
 *
 * SECURITY RULE (SECURITY.md):
 * Only three NEXT_PUBLIC_* variables may ever exist in browser code:
 *   1. NEXT_PUBLIC_API_BASE_URL
 *   2. NEXT_PUBLIC_SUPABASE_URL
 *   3. NEXT_PUBLIC_SUPABASE_ANON_KEY (safe only with RLS enabled on all tables)
 *
 * Never read or expose service-role keys or vendor API keys (F13, Gemini, Gradium, Tavily).
 */

export function getApiBaseUrl(): string | null {
  const raw = process.env.NEXT_PUBLIC_API_BASE_URL?.trim();
  if (!raw) return null;
  return raw.replace(/\/+$/, "");
}

export function isFixtureMode(): boolean {
  return getApiBaseUrl() === null;
}

export interface SupabasePublicConfig {
  url: string;
  anonKey: string;
}

export function getSupabasePublicConfig(): SupabasePublicConfig | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  if (!url || !anonKey) return null;
  return { url, anonKey };
}
