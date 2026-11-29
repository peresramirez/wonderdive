import { synthesizeSpeech } from "@/lib/api";
import { isFixtureMode } from "@/lib/env";
import type { Audience, TtsRequest } from "@/lib/types";
import { formatPartLabel } from "./safe-url";

export interface CachedGreetingEntry {
  text: string;
  audioWav: ArrayBuffer;
}

export interface ResolvedGreeting {
  cacheKey: string;
  text: string;
  audioWav: ArrayBuffer | null;
  fromCache: boolean;
  textOnlyFallback: boolean;
}

/**
 * Formats a part display name for natural inline speech while keeping
 * uppercase scientific acronyms (`ATP`, `DNA`, `RNA`, `70S`) intact.
 */
export function formatInlinePartName(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed) return "this part";
  return trimmed
    .split(/\s+/)
    .map((word) => {
      // Keep short all-caps / alphanumeric scientific tokens like ATP, DNA, 70S
      if (/^[A-Z0-9-]{2,5}$/.test(word) && /[A-Z]/.test(word)) {
        return word;
      }
      return word.toLowerCase();
    })
    .join(" ");
}

/**
 * Builds an audience-aware greeting line when the learner clicks or hover-selects a part.
 * Matches Issue #53 Goal #1:
 *   e.g. "Hmm, curious about the coronary vein? Ask me anything about it."
 */
export function buildPartGreeting(
  partNameOrKey: string,
  audience: Audience
): string {
  const label = formatInlinePartName(
    partNameOrKey.includes(" ") ? partNameOrKey : formatPartLabel(partNameOrKey)
  );
  switch (audience) {
    case "kid":
      return `Ooh, curious about the ${label}? Just ask me anything about it!`;
    case "adult":
      return `Curious about the ${label}? Ask me anything about how it works, or dive deeper.`;
    case "teen":
    default:
      return `Hmm, curious about the ${label}? Ask me anything about it.`;
  }
}

/**
 * Builds an audience-aware greeting when the learner drags a selection box over an area.
 */
export function buildAreaGreeting(audience: Audience): string {
  switch (audience) {
    case "kid":
      return "Ooh, cool spot! Create a dive-in for this area or ask me what's happening here!";
    case "adult":
      return "Region selected — ask about what happens in this area or create a dedicated dive-in.";
    case "teen":
    default:
      return "Hmm, curious about this area? Ask me anything or create a dive-in for it.";
  }
}

/**
 * Builds the spoken & banner render-offer line when creating an on-demand dive-in.
 * Matches Issue #53 Goal #5:
 *   "Great pick! I'm drawing a dive into the coronary vein. Let's keep watching meanwhile."
 */
export function buildCreateDiveOfferLine(
  partNameOrKey?: string | null,
  isArea = false
): string {
  if (isArea || !partNameOrKey) {
    return "Great pick! I'm drawing a dive into this area. Let's keep watching meanwhile.";
  }
  const label = formatInlinePartName(
    partNameOrKey.includes(" ") ? partNameOrKey : formatPartLabel(partNameOrKey)
  );
  return `Great pick! I'm drawing a dive into the ${label}. Let's keep watching meanwhile.`;
}

/**
 * Stable greeting cache key per `part + audience`.
 */
export function getGreetingCacheKey(
  partKey: string,
  audience: Audience
): string {
  return `${partKey.trim().toLowerCase()}::${audience}`;
}

/**
 * Generates a compact, valid 24 kHz 16-bit mono PCM WAV (~56 ms quiet soft counter
 * tick, no bell chime) for offline fixture mode so shared `<audio>.play()` succeeds
 * cleanly without network requests and fires `onended` naturally.
 */
export function createCannedGreetingWav(seedKey = "part"): ArrayBuffer {
  const sampleRate = 24000;
  const durationSec = 0.056;
  const numSamples = Math.floor(sampleRate * durationSec);
  const dataBytes = numSamples * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i += 1) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  // RIFF/WAVE PCM header
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // format = 1 (PCM)
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(36, "data");
  view.setUint32(40, dataBytes, true);

  let hash = 0;
  for (let i = 0; i < seedKey.length; i += 1) {
    hash = (hash * 31 + seedKey.charCodeAt(i)) | 0;
  }
  const startFreq = 275 + (Math.abs(hash) % 4) * 12;
  const endFreq = 112;
  let phase = 0;

  for (let i = 0; i < numSamples; i += 1) {
    const progress = i / numSamples;
    const t = i / sampleRate;
    const instFreq = startFreq * Math.pow(endFreq / startFreq, progress);
    phase += (2 * Math.PI * instFreq) / sampleRate;
    const attack = Math.min(1, t / 0.003);
    const decay = Math.exp(-progress * 5.2);
    const sample = Math.sin(phase) * 0.022 * attack * decay;
    view.setInt16(44 + i * 2, Math.round(sample * 32767), true);
  }

  return buffer;
}

/**
 * Per-(part + audience) in-memory greeting TTS cache with in-flight request deduplication.
 * Failed / busy TTS calls fall back to text-only without poisoning the cache.
 */
export class GreetingCache {
  private entries = new Map<string, CachedGreetingEntry>();
  private inflight = new Map<string, Promise<CachedGreetingEntry | null>>();

  get size(): number {
    return this.entries.size;
  }

  has(cacheKey: string): boolean {
    return this.entries.has(cacheKey);
  }

  get(cacheKey: string): CachedGreetingEntry | undefined {
    return this.entries.get(cacheKey);
  }

  clear(): void {
    this.entries.clear();
    this.inflight.clear();
  }

  async resolve(options: {
    partKey: string;
    partName?: string | null;
    audience: Audience;
    fixtureMode?: boolean;
    ttsFetcher?: (req: TtsRequest) => Promise<ArrayBuffer>;
  }): Promise<ResolvedGreeting> {
    const {
      partKey,
      partName,
      audience,
      fixtureMode = isFixtureMode(),
      ttsFetcher = synthesizeSpeech,
    } = options;

    const cacheKey = getGreetingCacheKey(partKey, audience);
    const text = buildPartGreeting(partName || partKey, audience);

    const existing = this.entries.get(cacheKey);
    if (existing) {
      return {
        cacheKey,
        text: existing.text,
        audioWav: existing.audioWav,
        fromCache: true,
        textOnlyFallback: false,
      };
    }

    const pending = this.inflight.get(cacheKey);
    if (pending) {
      const joined = await pending;
      if (joined) {
        return {
          cacheKey,
          text: joined.text,
          audioWav: joined.audioWav,
          fromCache: true,
          textOnlyFallback: false,
        };
      }
      return {
        cacheKey,
        text,
        audioWav: null,
        fromCache: false,
        textOnlyFallback: true,
      };
    }

    const fetchPromise: Promise<CachedGreetingEntry | null> = (async () => {
      if (fixtureMode) {
        // Call `ttsFetcher` if overridden in tests; fall back to canned fixture WAV when empty
        try {
          const maybeWav = await ttsFetcher({
            text: text.slice(0, 400),
            audience,
          });
          const wav =
            maybeWav && maybeWav.byteLength > 0
              ? maybeWav
              : createCannedGreetingWav(cacheKey);
          const stored: CachedGreetingEntry = { text, audioWav: wav };
          this.entries.set(cacheKey, stored);
          return stored;
        } catch {
          // Even in fixture mode with a throwing custom fetcher, fall back cleanly to text-only
          return null;
        }
      }

      try {
        const wavBytes = await ttsFetcher({
          text: text.slice(0, 400),
          audience,
        });
        if (!wavBytes || wavBytes.byteLength === 0) {
          return null;
        }
        const stored: CachedGreetingEntry = { text, audioWav: wavBytes };
        this.entries.set(cacheKey, stored);
        return stored;
      } catch {
        // Gradium TTS busy (2-session cap) or network failure -> text-only fallback
        return null;
      } finally {
        this.inflight.delete(cacheKey);
      }
    })();

    this.inflight.set(cacheKey, fetchPromise);
    const result = await fetchPromise;
    this.inflight.delete(cacheKey);

    if (!result) {
      return {
        cacheKey,
        text,
        audioWav: null,
        fromCache: false,
        textOnlyFallback: true,
      };
    }

    return {
      cacheKey,
      text: result.text,
      audioWav: result.audioWav,
      fromCache: false,
      textOnlyFallback: false,
    };
  }
}

export const defaultGreetingCache = new GreetingCache();

export function resetGreetingCache(): void {
  defaultGreetingCache.clear();
}

export async function resolvePartGreeting(options: {
  partKey: string;
  partName?: string | null;
  audience: Audience;
  fixtureMode?: boolean;
  ttsFetcher?: (req: TtsRequest) => Promise<ArrayBuffer>;
  cache?: GreetingCache;
}): Promise<ResolvedGreeting> {
  const cache = options.cache ?? defaultGreetingCache;
  return cache.resolve(options);
}
