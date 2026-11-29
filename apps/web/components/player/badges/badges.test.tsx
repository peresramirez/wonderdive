import fs from "node:fs";
import path from "node:path";
import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import lessonHeartJson from "@/fixtures/lesson-heart.json";
import solarLessonJson from "@/fixtures/demo/solar-system/lesson.json";
import { usePlayerStore } from "@/lib/player-store";
import { parseSafeSvgElement } from "@/lib/svg-sanitize";
import type { LessonResponse, Scene } from "@/lib/types";
import {
  computeDiveBadgeLayout,
  DiveBadges,
  extractBadgeLabel,
  getActiveDiveBadges,
  rectsOverlap,
  resetActiveDiveBadges,
  resolveBadgeForPart,
  resolveBadgeTarget,
  type PixelRect,
} from "./index";

const HEART_LESSON = lessonHeartJson as unknown as LessonResponse;
const SOLAR_LESSON = solarLessonJson as unknown as LessonResponse;
const PUBLIC_DIR = path.resolve(__dirname, "../../../public");
const SOLAR_DEMO_DIR = path.resolve(
  __dirname,
  "../../../fixtures/demo/solar-system"
);

const SAMPLE_SVG = `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360">
  <g data-label="bottom-right">
    <circle cx="480" cy="240" r="3" fill="#000"/>
    <line x1="480" y1="240" x2="540" y2="240" stroke="#000"/>
    <text x="546" y="244" font-size="13">Bottom right</text>
  </g>
  <g data-label="top-right">
    <circle cx="460" cy="95" r="3" fill="#000"/>
    <line x1="460" y1="95" x2="540" y2="95" stroke="#000"/>
    <text x="546" y="99" font-size="13">Top right</text>
  </g>
  <g data-label="top-left">
    <circle cx="180" cy="90" r="3" fill="#000"/>
    <line x1="180" y1="90" x2="110" y2="90" stroke="#000"/>
    <text x="104" y="94" font-size="13" text-anchor="end">Top left</text>
  </g>
  <g data-label="mid-left">
    <circle cx="210" cy="175" r="3" fill="#000"/>
    <line x1="210" y1="175" x2="110" y2="175" stroke="#000"/>
    <text x="104" y="179" font-size="13" text-anchor="end">Mid left</text>
  </g>
</svg>`;

describe("components/player/badges (Issue #62)", () => {
  afterEach(() => {
    resetActiveDiveBadges();
    vi.restoreAllMocks();
  });

  it("assigns D1/D2/D3/D4 in stable top-to-bottom, left-to-right reading order", () => {
    const svg = parseSafeSvgElement(SAMPLE_SVG);
    const scene: Scene = {
      idx: 0,
      title: "Sample",
      f13_request: "sample",
      dive_into: "top-right",
      parts: [
        { part_key: "top-left", scene_idx: 0, name: "Top left", note: "" },
        { part_key: "top-right", scene_idx: 0, name: "Top right", note: "" },
        { part_key: "mid-left", scene_idx: 0, name: "Mid left", note: "" },
        { part_key: "bottom-right", scene_idx: 0, name: "Bottom right", note: "" },
      ],
    };

    const layoutSmall = computeDiveBadgeLayout({
      svg,
      stageRect: { left: 0, top: 0, width: 640, height: 360 },
      scene,
    });
    const layoutLarge = computeDiveBadgeLayout({
      svg,
      stageRect: { left: 0, top: 0, width: 1280, height: 720 },
      scene,
    });

    expect(layoutSmall.map((b) => [b.label, b.partKey])).toEqual([
      ["D1", "top-left"],
      ["D2", "top-right"],
      ["D3", "mid-left"],
      ["D4", "bottom-right"],
    ]);
    // Order is identical across viewport sizes (stable per scene)
    expect(layoutLarge.map((b) => [b.label, b.partKey])).toEqual(
      layoutSmall.map((b) => [b.label, b.partKey])
    );

    // Only the dive-ready part (`top-right`) has `hasDive: true`
    expect(layoutSmall.find((b) => b.partKey === "top-right")?.hasDive).toBe(true);
    expect(layoutSmall.find((b) => b.partKey === "top-left")?.hasDive).toBe(false);
    expect(layoutSmall.find((b) => b.partKey === "mid-left")?.hasDive).toBe(false);
    expect(layoutSmall.find((b) => b.partKey === "bottom-right")?.hasDive).toBe(false);
  });

  it("places badges with zero overlap against label text and other badges across all 6 heart scenes", () => {
    const parser = new DOMParser();
    for (const scene of HEART_LESSON.scenes) {
      expect(scene.svg_url).toBeTruthy();
      const svgPath = path.join(PUBLIC_DIR, scene.svg_url!.replace(/^\//, ""));
      const rawSvg = fs.readFileSync(svgPath, "utf8");
      const doc = parser.parseFromString(rawSvg, "image/svg+xml");
      const svg = doc.documentElement as unknown as SVGSVGElement;

      const layout = computeDiveBadgeLayout({
        svg,
        stageRect: { left: 0, top: 0, width: 960, height: 540 },
        scene,
        allParts: HEART_LESSON.parts,
      });

      expect(layout.length).toBe(scene.parts.length);
      expect(layout.map((b) => b.label)).toEqual(
        scene.parts.map((_, idx) => `D${idx + 1}`)
      );

      // No two badges overlap each other
      for (let i = 0; i < layout.length; i++) {
        for (let j = i + 1; j < layout.length; j++) {
          const a: PixelRect = {
            x: layout[i].x,
            y: layout[i].y,
            width: layout[i].width,
            height: layout[i].height,
          };
          const b: PixelRect = {
            x: layout[j].x,
            y: layout[j].y,
            width: layout[j].width,
            height: layout[j].height,
          };
          expect(
            rectsOverlap(a, b, 0),
            `Scene ${scene.idx}: ${layout[i].label} overlapped ${layout[j].label}`
          ).toBe(false);
        }
      }

      // Dive wave flags match dive_into / has_explainer strictly
      const diveReadyKeys = layout.filter((b) => b.hasDive).map((b) => b.partKey);
      if (scene.dive_into) {
        expect(diveReadyKeys).toContain(scene.dive_into);
      } else {
        expect(diveReadyKeys).toEqual([]);
      }
    }
  });

  it("hides badges while drawing-on (settled=false), shows pulsing wave ONLY on dive-able parts once settled, and handles clicks", () => {
    const stageEl = document.createElement("div");
    stageEl.setAttribute("data-testid", "player-stage");
    stageEl.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 0,
        right: 800,
        bottom: 450,
        width: 800,
        height: 450,
        x: 0,
        y: 0,
        toJSON: () => {},
      }) as DOMRect;

    const layerA = document.createElement("div");
    layerA.setAttribute("data-testid", "stage-layer-a");
    const svg = parseSafeSvgElement(SAMPLE_SVG);
    svg.setAttribute("data-stage-svg", "true");
    layerA.appendChild(svg);
    stageEl.appendChild(layerA);
    document.body.appendChild(stageEl);

    const stageRef = { current: stageEl };
    const scene: Scene = {
      idx: 1,
      title: "Sample",
      f13_request: "sample",
      dive_into: "top-right",
      parts: [
        { part_key: "top-left", scene_idx: 1, name: "Top left", note: "" },
        { part_key: "top-right", scene_idx: 1, name: "Top right", note: "" },
        { part_key: "mid-left", scene_idx: 1, name: "Mid left", note: "" },
        { part_key: "bottom-right", scene_idx: 1, name: "Bottom right", note: "" },
      ],
    };
    const onBadgeClick = vi.fn();

    const { rerender } = render(
      <DiveBadges
        stageRef={stageRef}
        scene={scene}
        sceneIndex={1}
        svgUrl="/fixtures/heart/b2-heart.svg"
        settled={false}
        visible={true}
        selectedPart={null}
        onBadgeClick={onBadgeClick}
      />
    );

    // Hidden while drawing-on
    expect(screen.queryByTestId("dive-badges-layer")).not.toBeInTheDocument();

    // Shown once settled
    rerender(
      <DiveBadges
        stageRef={stageRef}
        scene={scene}
        sceneIndex={1}
        svgUrl="/fixtures/heart/b2-heart.svg"
        settled={true}
        visible={true}
        selectedPart={null}
        onBadgeClick={onBadgeClick}
      />
    );

    expect(screen.getByTestId("dive-badges-layer")).toBeInTheDocument();
    expect(screen.getByTestId("dive-badge-D1")).toHaveAttribute(
      "data-has-dive",
      "false"
    );
    expect(screen.getByTestId("dive-badge-D2")).toHaveAttribute(
      "data-has-dive",
      "true"
    );
    // Soft pulsing wave ONLY on dive-ready D2
    expect(screen.getByTestId("dive-badge-wave-D2")).toBeInTheDocument();
    expect(screen.queryByTestId("dive-badge-wave-D1")).not.toBeInTheDocument();
    expect(screen.queryByTestId("dive-badge-wave-D3")).not.toBeInTheDocument();

    // Synced into badge-store
    expect(getActiveDiveBadges().badges.map((b) => b.label)).toEqual([
      "D1",
      "D2",
      "D3",
      "D4",
    ]);

    // Click badge D2
    fireEvent.click(screen.getByTestId("dive-badge-D2"));
    expect(onBadgeClick).toHaveBeenCalledWith(
      "top-right",
      "D2",
      expect.objectContaining({ clientX: expect.any(Number) })
    );

    stageEl.remove();
  });

  it("extracts and resolves spoken badge labels ('D two', 'the second one') and part names", () => {
    expect(extractBadgeLabel("please dive into D2")).toBe("D2");
    expect(extractBadgeLabel("dive into D two")).toBe("D2");
    expect(extractBadgeLabel("dive into the second one")).toBe("D2");
    expect(extractBadgeLabel("open D four")).toBe("D4");
    expect(extractBadgeLabel("show me the third part")).toBe("D3");

    const badges = [
      { label: "D1", index: 1, partKey: "right-atrium", name: "Right atrium", hasDive: false, isSceneDiveDoor: false },
      { label: "D2", index: 2, partKey: "tricuspid-valve", name: "Tricuspid valve", hasDive: true, isSceneDiveDoor: false },
      { label: "D3", index: 3, partKey: "left-ventricle", name: "Left ventricle", hasDive: true, isSceneDiveDoor: true },
    ];
    expect(resolveBadgeTarget("D two", badges)?.partKey).toBe("tricuspid-valve");
    expect(resolveBadgeTarget("the second one", badges)?.partKey).toBe("tricuspid-valve");
    expect(resolveBadgeTarget("dive into the tricuspid valve", badges)?.label).toBe("D2");
  });

  it("uses bonus-plate SVG parts and syncs active store sceneIndex on demo-solar-system seasons bonus plate (D5 = Sun)", () => {
    usePlayerStore.getState().reset("demo-solar-system");
    usePlayerStore.getState().setProgress({ sceneIndex: 3 });

    const seasonsSvgRaw = fs.readFileSync(
      path.join(SOLAR_DEMO_DIR, "assets/bonus-2-scene.svg"),
      "utf8"
    );
    const svg = parseSafeSvgElement(seasonsSvgRaw);
    svg.setAttribute("data-stage-svg", "true");

    const layout = computeDiveBadgeLayout({
      svg,
      stageRect: { left: 0, top: 0, width: 960, height: 540 },
      scene: null,
      allParts: SOLAR_LESSON.parts,
      readyExplainerParts: new Set(["saturn", "corona", "earth"]),
    });

    expect(layout.map((b) => [b.label, b.partKey])).toEqual([
      ["D1", "march-equinox"],
      ["D2", "june-solstice"],
      ["D3", "december-solstice"],
      ["D4", "earths-axis"],
      ["D5", "sun"],
      ["D6", "september-equinox"],
    ]);
    expect(resolveBadgeForPart("sun", layout)?.label).toBe("D5");
    expect(layout.every((b) => b.hasDive === false)).toBe(true);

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
    const layerA = document.createElement("div");
    layerA.setAttribute("data-testid", "stage-layer-a");
    layerA.appendChild(svg);
    stageEl.appendChild(layerA);
    document.body.appendChild(stageEl);

    render(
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
    );

    const snap = getActiveDiveBadges();
    expect(snap.sceneIndex).toBe(3);
    expect(snap.isBonus).toBe(true);
    expect(snap.svgUrl).toBe("/v1/demo/solar-system/assets/bonus-2-scene.svg");
    expect(resolveBadgeForPart("sun")?.label).toBe("D5");

    stageEl.remove();
  });
});
