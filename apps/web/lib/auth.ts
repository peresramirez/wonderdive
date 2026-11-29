import type { Session, SupabaseClient } from "@supabase/supabase-js";
import { isFixtureMode } from "./env";
import * as supabaseModule from "./supabase";

const EXPIRY_SKEW_MS = 30_000;

let inFlightSession: Promise<Session | null> | null = null;

function isSessionFresh(session: Session | null | undefined): boolean {
  if (!session || !session.access_token) return false;
  if (typeof session.expires_at === "number") {
    return session.expires_at * 1000 > Date.now() + EXPIRY_SKEW_MS;
  }
  return true;
}

function syncRealtimeToken(client: SupabaseClient, session: Session | null): void {
  const token = session?.access_token;
  if (!token) return;
  try {
    client.realtime?.setAuth?.(token);
  } catch {
    // Ignore when mocked Supabase clients omit `realtime`
  }
}

async function resolveOrSignInAnonymously(
  client: SupabaseClient
): Promise<Session | null> {
  try {
    const { data: current } = await client.auth.getSession();
    const existing = current?.session ?? null;
    if (existing && isSessionFresh(existing)) {
      syncRealtimeToken(client, existing);
      return existing;
    }

    if (
      existing?.refresh_token &&
      typeof client.auth.refreshSession === "function"
    ) {
      try {
        const { data: refreshed, error: refreshErr } =
          await client.auth.refreshSession();
        const refreshedSession = refreshed?.session ?? null;
        if (!refreshErr && refreshedSession && isSessionFresh(refreshedSession)) {
          syncRealtimeToken(client, refreshedSession);
          return refreshedSession;
        }
      } catch {
        // Fall through to fresh anonymous sign-in
      }
    }

    const { data: signedIn, error: signInErr } =
      await client.auth.signInAnonymously();
    if (signInErr) {
      return null;
    }
    if (signedIn?.session) {
      syncRealtimeToken(client, signedIn.session);
      return signedIn.session;
    }

    const { data: fallback } = await client.auth.getSession();
    const session = fallback?.session ?? null;
    syncRealtimeToken(client, session);
    return session;
  } catch {
    return null;
  }
}

/**
 * Ensures the browser holds a persisted (anonymous or signed-in) Supabase session in live mode.
 * Deduplicates concurrent calls so `signInAnonymously()` executes at most once per fresh browser.
 * Returns `null` in fixture mode or when public Supabase env vars are unset.
 */
export async function ensureSession(): Promise<Session | null> {
  if (isFixtureMode()) return null;

  const client = supabaseModule.getSupabaseBrowserClient();
  if (!client) return null;

  try {
    const { data } = await client.auth.getSession();
    const active = data?.session ?? null;
    if (active && isSessionFresh(active)) {
      syncRealtimeToken(client, active);
      return active;
    }
  } catch {
    // Proceed to single-flight sign-in recovery
  }

  if (!inFlightSession) {
    inFlightSession = resolveOrSignInAnonymously(client).finally(() => {
      inFlightSession = null;
    });
  }
  return inFlightSession;
}

export async function getAccessToken(): Promise<string | null> {
  const session = await ensureSession();
  return session?.access_token ?? null;
}

export function resetAuthSessionState(): void {
  inFlightSession = null;
}
