"use client";

import { useEffect, useState } from "react";
import { getHealth } from "./api";
import { isFixtureMode } from "./env";

export type FeatureFlagName =
  | "FLAG_PROGRESSIVE_PLAYBACK"
  | "FLAG_UPLOADS"
  | "FLAG_UPLOAD_AUDIO"
  | "FLAG_VOICE_AGENT"
  | "FLAG_HOVER_LISTEN"
  | "FLAG_PART_EXPLAINER"
  | "FLAG_REMOTE_SANDBOX"
  | "FLAG_QUIZ"
  | "FLAG_POINTS"
  | "FLAG_SHARE"
  | "FLAG_LEADERBOARD"
  | "FLAG_OMNI_CLIPS"
  | "FLAG_PHOTO_REVEAL"
  | "FLAG_GAME_HUD"
  | "FLAG_RESEARCH";

export type FeatureFlags = Record<FeatureFlagName, boolean>;

/**
 * Default fixture-mode flags: all enabled per issue #3 specification
 * ("public flags from /v1/health (fixture mode: all on)").
 *
 * Note: Flags come exclusively from /v1/health so the browser strictly uses
 * only NEXT_PUBLIC_API_BASE_URL, NEXT_PUBLIC_SUPABASE_URL, and
 * NEXT_PUBLIC_SUPABASE_ANON_KEY.
 */
export const ALL_FLAGS_ON: Readonly<FeatureFlags> = Object.freeze({
  FLAG_PROGRESSIVE_PLAYBACK: true,
  FLAG_UPLOADS: true,
  FLAG_UPLOAD_AUDIO: true,
  FLAG_VOICE_AGENT: true,
  FLAG_HOVER_LISTEN: true,
  FLAG_PART_EXPLAINER: true,
  FLAG_REMOTE_SANDBOX: true,
  FLAG_QUIZ: true,
  FLAG_POINTS: true,
  FLAG_SHARE: true,
  FLAG_LEADERBOARD: true,
  FLAG_OMNI_CLIPS: true,
  FLAG_PHOTO_REVEAL: true,
  FLAG_GAME_HUD: true,
  FLAG_RESEARCH: true,
});

const LIVE_DEFAULT_FLAGS: Readonly<FeatureFlags> = Object.freeze({
  ...ALL_FLAGS_ON,
  FLAG_OMNI_CLIPS: false,
});

let cachedLiveFlags: FeatureFlags | null = null;

export function resetFlagsCache(): void {
  cachedLiveFlags = null;
}

export async function fetchFlags(): Promise<FeatureFlags> {
  if (isFixtureMode()) {
    return { ...ALL_FLAGS_ON };
  }

  if (cachedLiveFlags) {
    return { ...cachedLiveFlags };
  }

  try {
    const health = await getHealth();
    const resolved: FeatureFlags = {
      ...LIVE_DEFAULT_FLAGS,
    };
    if (health.flags) {
      for (const key of Object.keys(ALL_FLAGS_ON) as FeatureFlagName[]) {
        if (typeof health.flags[key] === "boolean") {
          resolved[key] = health.flags[key];
        }
      }
    }
    cachedLiveFlags = resolved;
    return { ...resolved };
  } catch {
    return { ...LIVE_DEFAULT_FLAGS };
  }
}

export function isFlagEnabled(
  flags: Partial<FeatureFlags> | null | undefined,
  flag: FeatureFlagName
): boolean {
  if (!flags) return ALL_FLAGS_ON[flag];
  return flags[flag] ?? ALL_FLAGS_ON[flag];
}

export function useFlags(): { flags: FeatureFlags; ready: boolean } {
  const [flags, setFlags] = useState<FeatureFlags>(() =>
    isFixtureMode() ? { ...ALL_FLAGS_ON } : { ...LIVE_DEFAULT_FLAGS }
  );
  const [ready, setReady] = useState<boolean>(() => isFixtureMode());

  useEffect(() => {
    let active = true;
    void fetchFlags().then((next) => {
      if (!active) return;
      setFlags(next);
      setReady(true);
    });
    return () => {
      active = false;
    };
  }, []);

  return { flags, ready };
}
