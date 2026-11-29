import fs from "node:fs";
import path from "node:path";
import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import solarExplainersJson from "@/fixtures/demo/solar-system/explainers.json";
import solarLessonJson from "@/fixtures/demo/solar-system/lesson.json";
import {
  DiveBadges,
  resetActiveDiveBadges,
} from "@/components/player/badges";
import {
  clearPendingConfirmCard,
  setVoicePillActive,
} from "@/components/shell/ConfirmCard";
import { ControlsPanel } from "@/components/shell/ControlsPanel";
import { resetFlagsCache } from "@/lib/flags";
import { usePlayerStore } from "@/lib/player-store";
import { resetRealtimeTrackingForTests } from "@/lib/realtime";
import { useSessionStore } from "@/lib/session-store";
import { parseSafeSvgElement } from "@/lib/svg-sanitize";
import type { ExplainerReadyEvent, LessonResponse } from "@/lib/types";
import {
  ensureBonusReadyNotification,
  resetLessonNotifications,
} from "./BonusNotifications";
import { InfoCard, parseSourceDomain } from "./InfoCard";
import { VoiceLayer } from "./VoiceLayer";
import { resetVoiceAgentSession } from "./voice-control";

const SOLAR_LESSON = solarLessonJson as unknown as LessonResponse;
const SOLAR_EXPLAINERS = solarExplainersJson as unknown as ExplainerReadyEvent[];
const SEASONS_BONUS = SOLAR_EXPLAINERS.find(
  (exp) => exp.job_id === "job-demo-solar-earth-tilt"
)!;
const SEASONS_SVG_RAW = fs.readFileSync(
  path.resolve(
    __dirname,
    "../../fixtures/demo/solar-system/assets/bonus-2-scene.svg"
  ),
  "utf8"
);

function mountBonusStageDom(svgMarkup: string, bonusTitle: string) {
  const stageEl = document.createElement("div");
  stageEl.setAttribute("data-testid", "player-stage");
  stageEl.getBoundingClientRect = () =>
    ({
      left: 0,
      top: 0,
      right: 960,
      bottom: 540,
      width: 960,
      height: 540,
      x: 0,
      y: 0,
      toJSON: () => {},
    }) as DOMRect;

  const levelBadge = document.createElement("span");
  levelBadge.setAttribute("data-stage-level-badge", "bonus");
  levelBadge.textContent = `★ Bonus · ${bonusTitle}`;
  stageEl.appendChild(levelBadge);

  const layerA = document.createElement("div");
  layerA.setAttribute("data-testid", "stage-layer-a");
  const svg = parseSafeSvgElement(svgMarkup);
  svg.setAttribute("data-stage-svg", "true");
  layerA.appendChild(svg);
  stageEl.appendChild(layerA);
  document.body.appendChild(stageEl);

  return { stageEl, svg };
}

describe("Issue #160 · Bonus plate badge sync & Learn-more link domains", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    resetFlagsCache();
    resetActiveDiveBadges();
    resetLessonNotifications();
    resetVoiceAgentSession();
    resetRealtimeTrackingForTests();
    clearPendingConfirmCard();
    setVoicePillActive(false);
    usePlayerStore.getState().reset("demo-solar-system");
    useSessionStore.getState().resetSession();
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() =>
      Promise.resolve()
    );
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  });

  afterEach(() => {
    clearPendingConfirmCard();
    setVoicePillActive(false);
    resetActiveDiveBadges();
    resetLessonNotifications();
    resetVoiceAgentSession();
    resetRealtimeTrackingForTests();
    document
      .querySelectorAll('[data-testid="player-stage"]')
      .forEach((el) => el.remove());
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("demo-solar-system seasons bonus plate: every D1..D6 badge matches its card, D5 opens 'D5 Sun' with seasons sources, and no 'None' domain is rendered", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "https://api.wonderdive.test");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/v1/health")) {
        return new Response(
          JSON.stringify({
            ok: true,
            version: "1.0.0",
            flags: {
              FLAG_VOICE_AGENT: true,
              FLAG_PART_EXPLAINER: true,
              FLAG_RESEARCH: true,
              FLAG_ADK_AGENT: true,
            },
            configured: {
              f13: true,
              gemini: true,
              gradium: true,
              tavily: true,
              supabase: false,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.endsWith("/v1/lessons/demo-solar-system")) {
        return new Response(JSON.stringify(SOLAR_LESSON), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/v1/tts")) {
        return new Response(new Uint8Array([82, 73, 70, 70]), {
          status: 200,
          headers: { "Content-Type": "audio/wav" },
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const { stageEl, svg } = mountBonusStageDom(
      SEASONS_SVG_RAW,
      SEASONS_BONUS.title
    );

    act(() => {
      useSessionStore.getState().setAudioUnlocked(true);
      useSessionStore.getState().setMicPermission("denied");
      // Learner entered the seasons bonus after scene 3 (`seg-7`), so `sceneIndex` in store is 3!
      usePlayerStore.getState().setProgress({
        lessonId: "demo-solar-system",
        sceneIndex: 3,
        segmentIndex: 7,
        currentTime: 64,
      });
      usePlayerStore.getState().startBranch("earth");
      ensureBonusReadyNotification(SEASONS_BONUS);
    });

    render(
      <div data-testid="lesson-shell">
        <DiveBadges
          stageRef={{ current: stageEl }}
          scene={null}
          sceneIndex={0}
          allParts={SOLAR_LESSON.parts}
          svgUrl="/v1/demo/solar-system/assets/bonus-2-scene.svg"
          settled={true}
          visible={true}
          selectedPart={null}
        />
        <VoiceLayer lessonId="demo-solar-system" />
      </div>
    );

    // Wait for lesson metadata to hydrate so a mismatch with main-lesson parts would surface if broken
    await waitFor(() => {
      expect(screen.getByTestId("dive-badge-D5")).toHaveAttribute(
        "data-part-key",
        "sun"
      );
    });

    const expectedPlateBadges: Array<[string, string, string]> = [
      ["D1", "march-equinox", "March equinox Northern spring"],
      ["D2", "june-solstice", "June solstice Northern summer"],
      ["D3", "december-solstice", "December solstice Northern winter"],
      ["D4", "earths-axis", "Earth's axis"],
      ["D5", "sun", "Sun"],
      ["D6", "september-equinox", "September equinox Northern autumn"],
    ];

    // 1. Clicking the SVG `Sun` part directly (badged D5 on the drawing) opens card titled "D5 Sun" (never "D1 Sun")
    const sunShape = svg.querySelector('[data-part="sun"]')!;
    fireEvent.click(sunShape, { clientX: 480, clientY: 270 });

    const card = await screen.findByTestId("info-card");
    expect(within(card).getByTestId("info-card-badge")).toHaveTextContent("D5");
    expect(card).toHaveAttribute("aria-label", "Explanation: Sun");

    // 2. Learn-more links show the seasons dive-in's own sources with parsed domains (never "None" or parent exoplanets)
    const sourcesSection = within(card).getByTestId("info-sources");
    expect(sourcesSection).not.toHaveTextContent(/None/i);
    expect(sourcesSection).not.toHaveTextContent(/exoplanets/i);
    expect(sourcesSection).toHaveTextContent(/How Do Seasons Change/i);

    const domainChips = within(sourcesSection)
      .getAllByTestId("info-source-domain")
      .map((el) => el.textContent);
    expect(domainChips).toEqual([
      "geographyworlds.com ↗",
      "sciencetimes.com ↗",
      "app.wizer.me ↗",
    ]);

    // 3. Every single badge D1..D6 on the seasons bonus plate matches its card chip and part title 1-for-1
    for (const [badgeCode, expectedPartKey, expectedTitle] of expectedPlateBadges) {
      const badgeBtn = screen.getByTestId(`dive-badge-${badgeCode}`);
      expect(badgeBtn).toHaveAttribute("data-part-key", expectedPartKey);
      fireEvent.click(badgeBtn, { clientX: 300, clientY: 200 });

      await waitFor(() => {
        const openCard = screen.getByTestId("info-card");
        expect(
          within(openCard).getByTestId("info-card-badge")
        ).toHaveTextContent(badgeCode);
        expect(openCard).toHaveAttribute(
          "aria-label",
          `Explanation: ${expectedTitle}`
        );
      });
    }
  });

  it("sends the bonus block's badge map in POST /v1/lessons/{id}/agent and resolves voice badge commands ('dive into D5') against the bonus plate", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "https://api.wonderdive.test");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");

    const agentPayloads: Array<Record<string, unknown>> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/v1/health")) {
        return new Response(
          JSON.stringify({
            ok: true,
            version: "1.0.0",
            flags: {
              FLAG_VOICE_AGENT: true,
              FLAG_PART_EXPLAINER: true,
              FLAG_RESEARCH: true,
              FLAG_ADK_AGENT: true,
            },
            configured: {
              f13: true,
              gemini: true,
              gradium: true,
              tavily: true,
              supabase: false,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.endsWith("/v1/lessons/demo-solar-system")) {
        return new Response(JSON.stringify(SOLAR_LESSON), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/v1/lessons/demo-solar-system/agent")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        agentPayloads.push(body);
        return new Response(
          JSON.stringify({
            kind: "navigate",
            text: "Sure, let me show you around!",
            audio_url: null,
            part_key: null,
            action: "dive",
            target_label: "D5",
            navigate: { action: "dive", target: null, label: "D5" },
            offer_explainer: false,
            sources: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const { stageEl } = mountBonusStageDom(
      SEASONS_SVG_RAW,
      SEASONS_BONUS.title
    );

    act(() => {
      useSessionStore.getState().setAudioUnlocked(true);
      useSessionStore.getState().setMicPermission("denied");
      usePlayerStore.getState().setProgress({
        lessonId: "demo-solar-system",
        sceneIndex: 3,
        segmentIndex: 7,
        currentTime: 66,
      });
      usePlayerStore.getState().startBranch("earth");
      ensureBonusReadyNotification(SEASONS_BONUS);
    });

    render(
      <div data-testid="lesson-shell">
        <DiveBadges
          stageRef={{ current: stageEl }}
          scene={null}
          sceneIndex={0}
          allParts={SOLAR_LESSON.parts}
          svgUrl="/v1/demo/solar-system/assets/bonus-2-scene.svg"
          settled={true}
          visible={true}
          selectedPart={null}
        />
        <ControlsPanel
          scenes={SOLAR_LESSON.scenes}
          allParts={SOLAR_LESSON.parts}
          insertedBonuses={[SEASONS_BONUS]}
          mobileSheetOpen={false}
          onMobileSheetOpenChange={vi.fn()}
        />
        <VoiceLayer lessonId="demo-solar-system" />
      </div>
    );

    await waitFor(() => {
      expect(screen.getByTestId("dive-badge-D5")).toBeInTheDocument();
    });

    // Trigger Talk to AI and submit "dive into D5"
    fireEvent.click(screen.getByTestId("controls-talk-to-ai"));
    const input = await screen.findByTestId("voice-command-input");
    fireEvent.change(input, { target: { value: "dive into D5" } });
    fireEvent.submit(screen.getByTestId("voice-command-form"));

    await waitFor(() => {
      expect(agentPayloads).toHaveLength(1);
      expect(screen.getByTestId("confirm-card")).toHaveTextContent(
        /Dive into D5 · Sun\?/i
      );
    });

    // The `/agent` request carries the bonus block's badge map (D1..D6, with D5 = sun)
    expect(agentPayloads[0]).toMatchObject({
      question: "dive into D5",
      scene_idx: 3,
      badges: {
        D1: "march-equinox",
        D2: "june-solstice",
        D3: "december-solstice",
        D4: "earths-axis",
        D5: "sun",
        D6: "september-equinox",
      },
    });
  });

  it("falls back to lesson sources only when a bonus plate has none, and hides domain chips when a domain cannot be parsed", () => {
    expect(
      parseSourceDomain("https://www.nasa.gov/solar-system/")
    ).toBe("nasa.gov");
    expect(parseSourceDomain("https://none/some-page")).toBeNull();
    expect(parseSourceDomain("https://intranet/local-doc")).toBeNull();
    expect(parseSourceDomain("not-a-valid-url")).toBeNull();
    expect(parseSourceDomain("")).toBeNull();

    // Bonus plate with empty `bonusSources` falls back to `lessonSources`, hiding unparseable host chips
    const { unmount } = render(
      <InfoCard
        position={{ left: 20, top: 20 }}
        selectedPart="sun"
        partBadgeLabel="D5"
        bonusSources={[]}
        lessonSources={[
          {
            title: "Studying our solar system",
            url: "https://science.nasa.gov/planetary-science/focus-areas",
            domain: "None",
          },
          {
            title: "Internal handout without public TLD",
            url: "https://intranet/solar-notes",
            domain: "None",
          },
        ]}
        audience="teen"
        partExplainerEnabled={true}
        researchEnabled={true}
        onDiveIn={vi.fn()}
        onCreateDiveIn={vi.fn()}
        onClose={vi.fn()}
      />
    );

    const sourcesBox = screen.getByTestId("info-sources");
    expect(sourcesBox).toHaveTextContent("Studying our solar system");
    expect(sourcesBox).toHaveTextContent("Internal handout without public TLD");
    expect(sourcesBox).not.toHaveTextContent(/None/i);

    // First link renders parsed `science.nasa.gov ↗`; second link hides its domain chip completely
    const chips = within(sourcesBox).getAllByTestId("info-source-domain");
    expect(chips).toHaveLength(1);
    expect(chips[0]).toHaveTextContent("science.nasa.gov ↗");

    unmount();
  });
});
