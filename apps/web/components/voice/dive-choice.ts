import type {
  ExplainerPlacement,
  ExplainerReadyEvent,
  LessonResponse,
  RealtimeEvent,
  Scene,
  ScenePart,
  SegmentManifest,
} from "@/lib/types";
import { formatPartLabel } from "./safe-url";

export type PartDiveMode = "dive_in" | "create_dive_in";

export interface PartDiveChoiceInput {
  partKey: string | null | undefined;
  scene?: Pick<Scene, "dive_into"> | null;
  scenePart?: Pick<ScenePart, "part_key" | "has_explainer"> | null;
  readyExplainerParts?: ReadonlySet<string> | string[];
}

export interface PartDiveChoice {
  mode: PartDiveMode;
  hasPreparedDive: boolean;
  isSceneDiveDoor: boolean;
  label: string;
}

function hasPartInCollection(
  collection: ReadonlySet<string> | string[] | undefined,
  partKey: string
): boolean {
  if (!collection) return false;
  if (Array.isArray(collection)) {
    return collection.includes(partKey);
  }
  return collection.has(partKey);
}

/**
 * Determines whether a selected part already has a dive level (`Dive in ↓`)
 * or offers on-demand generation (`✨ Create dive-in`).
 *
 * Per Issue #53 Deliver #3 & Goal #3:
 * - `Dive in` when the current scene has `dive_into` for that part (or `has_explainer`
 *   / an `explainer.ready` level has already been built for it).
 * - Otherwise `✨ Create dive-in`.
 */
export function resolvePartDiveAction(
  input: PartDiveChoiceInput
): PartDiveChoice | null {
  const partKey = input.partKey?.trim();
  if (!partKey) return null;

  const isSceneDiveDoor = Boolean(
    input.scene?.dive_into && input.scene.dive_into === partKey
  );
  const hasExplainer =
    Boolean(input.scenePart?.has_explainer) ||
    hasPartInCollection(input.readyExplainerParts, partKey);
  const hasPreparedDive = isSceneDiveDoor || hasExplainer;

  if (hasPreparedDive) {
    return {
      mode: "dive_in",
      hasPreparedDive: true,
      isSceneDiveDoor,
      label: "Dive in ↓",
    };
  }

  return {
    mode: "create_dive_in",
    hasPreparedDive: false,
    isSceneDiveDoor: false,
    label: "✨ Create dive-in",
  };
}

/**
 * Computes a clean scene-boundary `ExplainerPlacement` for fixture mode,
 * slotting after the current/upcoming scene's final segment (or at the end
 * when already on the final scene).
 */
export function computeFixturePlacement(
  lesson: LessonResponse | null,
  currentSceneIdx: number,
  targetTitle: string
): ExplainerPlacement {
  const segments = lesson?.segments ?? [];
  if (segments.length === 0) {
    return {
      after_segment_id: "seg-2",
      at_end: false,
      reason: `Placed right after this scene to explore ${targetTitle} in context.`,
    };
  }

  // Find the last segment belonging to `currentSceneIdx` (or the nearest scene >= currentSceneIdx)
  const sceneSegments = segments.filter((s) => s.scene === currentSceneIdx);
  const boundarySeg =
    sceneSegments[sceneSegments.length - 1] ??
    segments.find((s) => s.scene >= currentSceneIdx) ??
    segments[segments.length - 1];

  const maxScene = Math.max(...segments.map((s) => s.scene));
  const isFinalScene = currentSceneIdx >= maxScene;

  if (isFinalScene || !boundarySeg?.id) {
    return {
      after_segment_id: null,
      at_end: true,
      reason: `Queued as a bonus dive into ${targetTitle} at the end of the lesson.`,
    };
  }

  return {
    after_segment_id: boundarySeg.id,
    at_end: false,
    reason: `Placed at the scene boundary right after Level ${currentSceneIdx + 1} so ${targetTitle} connects naturally to the story.`,
  };
}

/**
 * Builds a complete offline fixture `ExplainerReadyEvent` backed by the bundled
 * `/fixtures/heart/bonus-rbc*` assets so `Player` can immediately mount, draw,
 * and play the newly created bonus dive in fixture mode.
 */
export function buildFixtureExplainerReadyEvent(options: {
  lessonId: string;
  jobId: string;
  partKey?: string | null;
  partName?: string | null;
  isArea?: boolean;
  lesson?: LessonResponse | null;
  sceneIndex?: number;
}): ExplainerReadyEvent {
  const {
    lessonId,
    jobId,
    partKey = null,
    partName = null,
    isArea = false,
    lesson = null,
    sceneIndex = 0,
  } = options;

  const subject = isArea
    ? "Selected Region"
    : partName || formatPartLabel(partKey) || "Bonus Dive";
  const title = isArea ? "Inside the Selected Region" : `Dive into ${subject}`;
  const placement = computeFixturePlacement(lesson, sceneIndex, subject);

  const segments: SegmentManifest[] = [
    {
      id: `${jobId}-seg-0`,
      idx: 0,
      scene: 0,
      start_ms: 0,
      duration_ms: 8622,
      status: "ready",
      narration: `Zooming closer into ${subject.toLowerCase()}, millions of flexible red blood cells carry fresh oxygen through microscopic vessels.`,
      svg: "/fixtures/heart/bonus-rbc.svg",
      audio: "/fixtures/heart/bonus-rbc-0.mp3",
      captions: [
        { w: "Zooming", t: 80, d: 380 },
        { w: "closer", t: 470, d: 360 },
        { w: "into", t: 840, d: 240 },
        { w: subject, t: 1090, d: 560 },
      ],
      camera: {
        hold: "full",
        push_to: "part:biconcave-disc",
        dive_at_end: false,
        zoom: 1.18,
      },
      animation: null,
      animation_code: null,
      highlights: [
        { part: "biconcave-disc", at: 1300, duration_ms: 1800 },
        { part: "plasma-membrane", at: 4600, duration_ms: 1800 },
      ],
    },
    {
      id: `${jobId}-seg-1`,
      idx: 1,
      scene: 0,
      start_ms: 8622,
      duration_ms: 8580,
      status: "ready",
      narration:
        "Inside every red blood cell, two hundred seventy million hemoglobin proteins use iron atoms to grab oxygen and power every beat.",
      svg: "/fixtures/heart/bonus-rbc.svg",
      audio: "/fixtures/heart/bonus-rbc-1.mp3",
      captions: [
        { w: "Inside", t: 80, d: 370 },
        { w: "every", t: 450, d: 308 },
        { w: "red", t: 758, d: 185 },
        { w: "blood", t: 942, d: 308 },
        { w: "cell,", t: 1251, d: 382 },
      ],
      camera: {
        hold: "part",
        push_to: "part:heme-iron",
        dive_at_end: false,
        zoom: 1.35,
      },
      animation: null,
      animation_code: null,
      highlights: [
        { part: "hemoglobin", at: 1400, duration_ms: 1800 },
        { part: "heme-iron", at: 4300, duration_ms: 1800 },
      ],
    },
  ];

  return {
    type: "explainer.ready",
    lesson_id: lessonId,
    job_id: jobId,
    source: "part",
    part_key: partKey,
    title,
    segments,
    placement,
    sources:
      lesson?.sources && lesson.sources.length > 0
        ? lesson.sources.slice(0, 2)
        : [
            {
              title: "How the Heart Works — NHLBI, NIH",
              url: "https://www.nhlbi.nih.gov/health/heart",
              domain: "nhlbi.nih.gov",
            },
          ],
  };
}

/**
 * Broadcasts a fixture realtime event across `wonderdive:fixture-events` so both
 * `Player` (queue slotting) and `VoiceLayer` (toast + rendering chip) receive it.
 */
export function broadcastFixtureRealtimeEvent(event: RealtimeEvent): boolean {
  if (typeof BroadcastChannel === "undefined") return false;
  try {
    const channel = new BroadcastChannel("wonderdive:fixture-events");
    channel.postMessage(event);
    channel.close();
    return true;
  } catch {
    return false;
  }
}
