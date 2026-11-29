import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import lessonHeartJson from "@/fixtures/lesson-heart.json";
import { PlateHeader } from "@/components/shell/PlateHeader";
import { usePlayerStore } from "@/lib/player-store";
import type { LessonResponse, SegmentManifest } from "@/lib/types";
import { HowItWasMade } from "./HowItWasMade";
import {
  buildActivePlateProofSnapshot,
  PENDING_PROOF_CHIP_TEXT,
  parseSegmentAnimationProvenance,
  resetPlateProofStore,
  syncActivePlateProof,
  usePlateProofStore,
  VERIFIED_PROOF_CHIP_TEXT,
} from "./HowItWasMade.model";

const HEART_LESSON = lessonHeartJson as unknown as LessonResponse;
const BASE_SEGMENT = HEART_LESSON.segments[1]!;
const BASE_SCENE = HEART_LESSON.scenes[1]!;

describe("PlateHeader + HowItWasMade provenance proof (#107 Goal 2)", () => {
  beforeEach(() => {
    resetPlateProofStore();
    usePlayerStore.getState().reset("heart");
    usePlayerStore.getState().setProgress({ sceneIndex: 1, segmentIndex: 1 });
  });

  it("tolerates animation field being absent, null, legacy string, or fallback without rendering a chip", () => {
    // 1. Absent `animation` field
    const withoutField = { ...BASE_SEGMENT } as Record<string, unknown>;
    delete withoutField.animation;
    expect(
      parseSegmentAnimationProvenance(withoutField, BASE_SCENE).status
    ).toBe("none");

    const { rerender } = render(
      <PlateHeader
        lesson={HEART_LESSON}
        scenes={HEART_LESSON.scenes}
        segment={withoutField as unknown as SegmentManifest}
      />
    );
    expect(screen.queryByTestId("plate-proof-chip")).not.toBeInTheDocument();

    // 2. `animation: null`
    rerender(
      <PlateHeader
        lesson={HEART_LESSON}
        scenes={HEART_LESSON.scenes}
        segment={{ ...BASE_SEGMENT, animation: null }}
      />
    );
    expect(screen.queryByTestId("plate-proof-chip")).not.toBeInTheDocument();

    // 3. `animation: { status: "fallback" }` -> shows nothing
    const fallbackSeg = {
      ...BASE_SEGMENT,
      animation: {
        status: "fallback",
        reason: "sandbox timeout",
      },
    } as unknown as SegmentManifest;
    rerender(
      <PlateHeader
        lesson={HEART_LESSON}
        scenes={HEART_LESSON.scenes}
        segment={fallbackSeg}
      />
    );
    expect(screen.queryByTestId("plate-proof-chip")).not.toBeInTheDocument();
  });

  it("renders 'animating…' chip when animation.status == 'pending'", () => {
    const pendingSeg = {
      ...BASE_SEGMENT,
      animation: {
        status: "pending",
        model: "gemini-4-hydrogen",
      },
    } as unknown as SegmentManifest;

    render(
      <PlateHeader
        lesson={HEART_LESSON}
        scenes={HEART_LESSON.scenes}
        segment={pendingSeg}
      />
    );

    const chip = screen.getByTestId("plate-proof-chip");
    expect(chip).toHaveAttribute("data-proof-status", "pending");
    expect(chip).toHaveTextContent(PENDING_PROOF_CHIP_TEXT);
  });

  it("renders verified proof chip, opens HowItWasMade next to the stage with escaped read-only code & verdict, and closes on Escape", () => {
    const hostileCode = [
      "const lv = api.byName('left-ventricle')[0];",
      "// <script>window.__pwned = true</script><img src=x onerror=alert(1)>",
      "api.loop((t) => {",
      "  const pulse = 1 + 0.08 * api.wave(t, 1.2);",
      "  if (lv) api.set(lv, { scale: pulse });",
      "});",
    ].join("\n");

    const verifiedSeg = {
      ...BASE_SEGMENT,
      animation_code: hostileCode,
      animation: {
        status: "verified",
        model: "gemini-4-carbon",
        sandbox_ms: 142,
        checks_passed: 7,
      },
    } as unknown as SegmentManifest;

    const snapshot = buildActivePlateProofSnapshot({
      lessonId: "heart",
      lessonTitle: HEART_LESSON.title,
      segment: verifiedSeg,
      scene: BASE_SCENE,
    });
    act(() => {
      syncActivePlateProof(snapshot);
    });

    render(
      <div>
        <PlateHeader lesson={HEART_LESSON} scenes={HEART_LESSON.scenes} />
        <div data-testid="stage-row" style={{ display: "flex" }}>
          <div data-testid="mock-stage">Stage SVG</div>
          <HowItWasMade />
        </div>
      </div>
    );

    const plateHeader = screen.getByTestId("plate-header");
    expect(plateHeader).toHaveAttribute("data-proof-open", "false");

    const chip = screen.getByTestId("plate-proof-chip");
    expect(chip).toHaveAttribute("data-proof-status", "verified");
    expect(chip).toHaveTextContent(VERIFIED_PROOF_CHIP_TEXT);
    expect(chip).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("how-it-was-made")).not.toBeInTheDocument();

    // Click proof chip -> opens compact HowItWasMade panel next to the stage (not inside it)
    fireEvent.click(chip);
    expect(usePlateProofStore.getState().open).toBe(true);
    expect(chip).toHaveAttribute("aria-expanded", "true");
    expect(plateHeader).toHaveAttribute("data-proof-open", "true");

    const panel = screen.getByTestId("how-it-was-made");
    expect(panel).toBeInTheDocument();
    expect(screen.getByTestId("mock-stage").contains(panel)).toBe(false);

    // 4 pipeline stages: F13 vector -> Gemini code -> Sandbox verdict -> Gradium voice
    expect(screen.getByTestId("how-step-f13")).toHaveTextContent(
      /F13 vector \(plate\)/i
    );
    expect(screen.getByTestId("how-step-f13")).toHaveTextContent(
      /the human heart, labelled/i
    );

    expect(screen.getByTestId("how-step-gemini")).toHaveTextContent(
      /Gemini animation code/i
    );
    expect(screen.getByTestId("how-step-gemini")).toHaveTextContent(
      "gemini-4-carbon"
    );

    const codePre = screen.getByTestId("how-code-snippet");
    expect(codePre.tagName).toBe("PRE");
    expect(codePre).toHaveTextContent("api.loop((t) =>");
    // Hostile HTML inside animation_code is strictly escaped text (zero injected elements)
    expect(codePre.textContent).toContain("<script>window.__pwned = true</script>");
    expect(codePre.querySelector("script")).toBeNull();
    expect(codePre.querySelector("img")).toBeNull();

    expect(screen.getByTestId("how-sandbox-verdict")).toHaveTextContent(
      "7 checks passed · 142 ms"
    );
    expect(screen.getByTestId("how-step-gradium")).toHaveTextContent(
      /Gradium voice/i
    );

    // Pressing Escape closes the panel cleanly
    fireEvent.keyDown(window, { key: "Escape" });
    expect(usePlateProofStore.getState().open).toBe(false);
    expect(screen.queryByTestId("how-it-was-made")).not.toBeInTheDocument();
    expect(chip).toHaveAttribute("aria-expanded", "false");
  });
});
