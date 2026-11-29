import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  askLesson,
  createLesson,
  createVoiceToken,
  getHealth,
  getLeaderboard,
  getLesson,
  joinSharedLesson,
  shareLesson,
  submitQuizAnswer,
} from "@/lib/api";
import { ALL_FLAGS_ON, fetchFlags, resetFlagsCache } from "@/lib/flags";
import { subscribe } from "@/lib/realtime";

function walkCodeFiles(dir: string, out: string[] = []): string[] {
  const skip = new Set([
    "node_modules",
    ".next",
    "playwright-report",
    "test-results",
    "tests",
    "e2e",
    "fixtures",
  ]);
  for (const entry of readdirSync(dir)) {
    if (skip.has(entry)) continue;
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkCodeFiles(full, out);
    } else if (/\.(ts|tsx|js|mjs)$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

describe("API, Realtime, Flags & Public Env Policy", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetFlagsCache();
  });

  it("uses real fixtures cleanly when NEXT_PUBLIC_API_BASE_URL is unset (incl. render_offer)", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "");

    const created = await createLesson({
      prompt: "How does the heart pump blood?",
      upload_ids: [],
      audience: "teen",
      style: "cutout",
    });
    expect(created.lesson_id).toBe("heart");

    const lesson = await getLesson("heart");
    expect(lesson.id).toBe("heart");
    expect(lesson.scenes.length).toBe(6);
    expect(lesson.segments.length).toBe(7);

    const ask = await askLesson("heart", {
      question: "Why is this wall so thick?",
      scene_idx: 1,
      t: 9.2,
      part_key: "left-ventricle",
    });
    expect(ask.kind).toBe("answer");
    expect(ask.text.toLowerCase()).toContain("left ventricle");

    const bonusOffer = await askLesson("heart", {
      question: "What's inside a red blood cell?",
      scene_idx: 3,
      t: 25.0,
      part_key: "red-blood-cell",
    });
    expect(bonusOffer.kind).toBe("render_offer");
    expect(bonusOffer.job_id).toBe("job-exp-rbc");

    const token = await createVoiceToken();
    expect(token.token).toBeTruthy();

    const right = await submitQuizAnswer("quiz-heart-1", {
      answer: "Left atrium",
      ms: 2100,
    });
    expect(right.correct).toBe(true);
    expect(right.points_delta).toBeGreaterThan(0);

    const wrong = await submitQuizAnswer("quiz-heart-1", {
      answer: "Superior vena cava",
      ms: 2100,
    });
    expect(wrong.correct).toBe(false);
    expect(wrong.replay?.scene_idx).toBe(1);

    const shared = await shareLesson("heart");
    expect(shared.slug).toBe("heart-demo");

    const joined = await joinSharedLesson("heart-demo", {
      display_name: "<script>Ada</script>",
    });
    expect(joined.player.display_name).not.toContain("<");

    const lb = await getLeaderboard("heart");
    expect(lb.players.length).toBeGreaterThan(0);
  });

  it("switches to live HTTP mode when NEXT_PUBLIC_API_BASE_URL is set", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "https://api.example.test");
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              version: "1.0.0",
              versions: { api: "1.0.0" },
              flags: { FLAG_OMNI_CLIPS: true },
              configured: {
                f13: true,
                gemini: true,
                gradium: true,
                tavily: true,
                supabase: true,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
        )
      );

    const health = await getHealth();
    expect(health.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.example.test/v1/health",
      expect.objectContaining({ method: "GET" })
    );

    const flags = await fetchFlags();
    expect(flags.FLAG_OMNI_CLIPS).toBe(true);
  });

  it("returns all flags on in fixture mode", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "");
    const flags = await fetchFlags();
    expect(flags).toEqual(ALL_FLAGS_ON);
  });

  it("replays events-heart.json including explainer.ready and cleans up timers on unsubscribe", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "");
    const receivedTypes: string[] = [];

    await new Promise<void>((resolve) => {
      const unsub = subscribe(
        "heart",
        (ev) => {
          receivedTypes.push(ev.type);
          if (ev.type === "explainer.ready") {
            unsub();
            resolve();
          }
        },
        { speedMultiplier: 0.0005 }
      );
    });

    expect(receivedTypes).toContain("segment.ready");
    expect(receivedTypes).toContain("lesson.ready");
    expect(receivedTypes).toContain("explainer.ready");
  });

  it("enforces that ONLY the 3 allowed NEXT_PUBLIC_* variables exist in apps/web source", () => {
    const allowed = new Set([
      "NEXT_PUBLIC_API_BASE_URL",
      "NEXT_PUBLIC_SUPABASE_URL",
      "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    ]);
    const forbiddenSecrets = [
      "SUPABASE_SERVICE_ROLE_KEY",
      "ESPRESSO_API_KEY",
      "GEMINI_API_KEY",
      "GRADIUM_API_KEY",
      "TAVILY_API_KEY",
    ];

    const webRoot = path.resolve(__dirname, "..");
    const files = walkCodeFiles(webRoot);
    expect(files.length).toBeGreaterThan(5);

    for (const file of files) {
      const src = readFileSync(file, "utf8");
      const matches = src.match(/\bNEXT_PUBLIC_[A-Z0-9_]+\b/g) ?? [];
      for (const variableName of matches) {
        expect(
          allowed.has(variableName),
          `Disallowed NEXT_PUBLIC variable ${variableName} in ${file}`
        ).toBe(true);
      }
      for (const secretName of forbiddenSecrets) {
        expect(
          src.includes(`process.env.${secretName}`),
          `Forbidden server secret ${secretName} referenced in ${file}`
        ).toBe(false);
      }
    }
  });
});
