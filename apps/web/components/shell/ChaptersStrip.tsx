"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { usePlayerChapters } from "@/components/player";
import {
  useLessonNotifications,
  useNotificationRenderingJobs,
} from "@/components/voice/BonusNotifications";
import { usePlayerStore } from "@/lib/player-store";
import type {
  Checkpoint,
  ExplainerReadyEvent,
  Scene,
  SegmentManifest,
} from "@/lib/types";
import styles from "./LessonShell.module.css";

export const BONUS_READY_HIGHLIGHT_MS = 1600;
export const BONUS_FAILED_DISPLAY_MS = 3000;
export const DIVE_TRIGGER_FLIGHT_MS = 600;
export const DIVE_ROW_BUMP_MS = 380;
export const DIVE_REDUCED_HIGHLIGHT_MS = 900;

interface FlyingDiveTokenState {
  key: string;
  jobId: string;
  fromX: number;
  fromY: number;
  dx: number;
  dy: number;
}

export interface RenderingBonusItem {
  jobId: string;
  label: string;
  etaSeconds?: number | null;
  partKey?: string | null;
  sceneIdx?: number | null;
}

export interface FailedBonusItem {
  jobId: string;
  label?: string | null;
  partKey?: string | null;
  sceneIdx?: number | null;
}

export interface ChaptersStripProps {
  lessonId?: string;
  scenes: Scene[];
  segments: SegmentManifest[];
  checkpoints: Checkpoint[];
  clearedQuizIds: string[];
  insertedBonuses: ExplainerReadyEvent[];
  renderingBonuses: RenderingBonusItem[];
  failedBonuses?: FailedBonusItem[];
  onJumpToChapter: (scene: Scene) => void;
  onTriggerCheckpoint: (quizId: string) => void;
  onStartBonus: (partKeyOrJobId: string) => void;
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return Boolean(window.matchMedia("(prefers-reduced-motion: reduce)")?.matches);
}

function usePrefersReducedMotion(): boolean {
  const [, setTick] = useState(0);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mql = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (!mql) return;
    const onChange = () => setTick((n) => n + 1);
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", onChange);
      return () => mql.removeEventListener("change", onChange);
    }
    if (typeof mql.addListener === "function") {
      mql.addListener(onChange);
      return () => mql.removeListener(onChange);
    }
    return undefined;
  }, []);

  return prefersReducedMotion();
}

/**
 * Resolves the scene index where an in-progress or failed dive-in belongs:
 * 1. Explicit `job.sceneIdx` if present in `scenes`.
 * 2. The scene owning the target part (matched by `partKey`, `job-exp-*` id, or `label`),
 *    preferring `createdSceneIdx` when a part appears across multiple chapters (e.g. "Aorta").
 * 3. Fallback: `createdSceneIdx` (the chapter playing when the dive-in was created) — never at the end by default.
 */
export function resolveJobSceneIndex(
  job: {
    jobId: string;
    label?: string | null;
    partKey?: string | null;
    sceneIdx?: number | null;
  },
  scenes: readonly Scene[],
  createdSceneIdx: number
): number | null {
  if (scenes.length === 0) return null;
  const validSceneSet = new Set(scenes.map((s) => s.idx));

  if (typeof job.sceneIdx === "number" && validSceneSet.has(job.sceneIdx)) {
    return job.sceneIdx;
  }

  const inferredPartKey =
    job.partKey?.trim().toLowerCase() ||
    (job.jobId === "job-exp-rbc"
      ? "red-blood-cell"
      : job.jobId.startsWith("job-exp-")
        ? job.jobId.slice("job-exp-".length).trim().toLowerCase()
        : "");

  const normalizedLabel = (job.label ?? "").trim().toLowerCase();
  const slugifiedLabel = normalizedLabel
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

  const sceneMatchesPart = (scene: Scene): boolean => {
    if (!scene.parts || scene.parts.length === 0) return false;
    return scene.parts.some((p) => {
      const pk = p.part_key.toLowerCase();
      const pn = p.name.trim().toLowerCase();
      if (inferredPartKey && pk === inferredPartKey) return true;
      if (
        normalizedLabel &&
        normalizedLabel !== "selected area" &&
        (pn === normalizedLabel ||
          pk === normalizedLabel ||
          (slugifiedLabel.length > 0 && pk === slugifiedLabel))
      ) {
        return true;
      }
      return false;
    });
  };

  const createdScene = scenes.find((s) => s.idx === createdSceneIdx);
  if (createdScene && sceneMatchesPart(createdScene)) {
    return createdScene.idx;
  }

  const matchingScene = scenes.find(sceneMatchesPart);
  if (matchingScene) {
    return matchingScene.idx;
  }

  if (validSceneSet.has(createdSceneIdx)) {
    return createdSceneIdx;
  }

  return scenes[0]?.idx ?? null;
}

function scrollStripItemIntoView(
  scroller: HTMLDivElement,
  itemEl: HTMLElement,
  behavior: ScrollBehavior
): number {
  if (scroller.clientWidth > 0) {
    const scrollerRect = scroller.getBoundingClientRect();
    const itemRect = itemEl.getBoundingClientRect();
    const itemWidth =
      itemRect.width > 0 ? itemRect.width : itemEl.offsetWidth;
    const itemLeft =
      itemRect.width > 0 && scrollerRect.width > 0
        ? scroller.scrollLeft + (itemRect.left - scrollerRect.left)
        : itemEl.offsetLeft;

    if (itemWidth > 0) {
      const prevLeft = scroller.scrollLeft;
      const itemRight = itemLeft + itemWidth;
      const viewLeft = prevLeft;
      const viewRight = viewLeft + scroller.clientWidth;
      const padding = 24;

      if (itemLeft < viewLeft + padding || itemRight > viewRight - padding) {
        const centeredLeft = Math.max(
          0,
          Math.min(
            scroller.scrollWidth - scroller.clientWidth,
            itemLeft - (scroller.clientWidth - itemWidth) / 2
          )
        );
        if (typeof scroller.scrollTo === "function") {
          scroller.scrollTo({ left: centeredLeft, behavior });
        } else {
          scroller.scrollLeft = centeredLeft;
        }
        return centeredLeft - prevLeft;
      }
      return 0;
    }
  }

  if (typeof itemEl.scrollIntoView === "function") {
    itemEl.scrollIntoView({
      behavior,
      inline: "center",
      block: "nearest",
    });
  }
  return 0;
}

function resolveStageFlightOrigin(
  job: RenderingBonusItem,
  scenes: readonly Scene[],
  recentPartKey: string | null,
  recentAreaCenter: { x: number; y: number } | null
): { x: number; y: number; source: "part" | "area" | "stage" } {
  if (typeof document === "undefined") {
    return { x: 480, y: 360, source: "stage" };
  }

  const stageEl =
    document.querySelector<HTMLElement>('[data-testid="player-stage"]') ??
    document.querySelector<HTMLElement>('[data-testid="stage-plate"]');

  const normLabel = job.label.trim().toLowerCase();
  if (normLabel === "selected area" && recentAreaCenter) {
    return { ...recentAreaCenter, source: "area" };
  }

  // Resolve candidate part key from job metadata, job-exp-* id, label, or recent selection
  let candidatePartKey =
    job.partKey?.trim() ||
    (job.jobId === "job-exp-rbc"
      ? "red-blood-cell"
      : job.jobId.startsWith("job-exp-")
        ? job.jobId.slice("job-exp-".length).trim()
        : "");

  if (!candidatePartKey && normLabel && normLabel !== "selected area") {
    for (const sc of scenes) {
      const found = sc.parts?.find(
        (p) =>
          p.name.trim().toLowerCase() === normLabel ||
          p.part_key.toLowerCase() === normLabel
      );
      if (found) {
        candidatePartKey = found.part_key;
        break;
      }
    }
  }
  if (!candidatePartKey && recentPartKey) {
    candidatePartKey = recentPartKey;
  }

  if (candidatePartKey) {
    const scope: ParentNode = stageEl ?? document;
    const partEl =
      scope.querySelector<HTMLElement>(
        `button[data-part-key="${candidatePartKey}"]`
      ) ??
      scope.querySelector<HTMLElement>(
        `[data-label="${candidatePartKey}"], [data-part="${candidatePartKey}"]`
      );
    if (partEl) {
      const rect = partEl.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        return {
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2),
          source: "part",
        };
      }
      // Support unit tests where element exists in jsdom with inline left/top or zero rect
      const inlineX = parseFloat(partEl.style.left || "");
      const inlineY = parseFloat(partEl.style.top || "");
      if (Number.isFinite(inlineX) && Number.isFinite(inlineY)) {
        const stageRect = stageEl?.getBoundingClientRect();
        return {
          x: Math.round((stageRect?.left ?? 0) + inlineX),
          y: Math.round((stageRect?.top ?? 0) + inlineY),
          source: "part",
        };
      }
    }
  }

  if (stageEl) {
    const rect = stageEl.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      return {
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
        source: "stage",
      };
    }
  }

  const vw = typeof window !== "undefined" ? window.innerWidth || 960 : 960;
  const vh = typeof window !== "undefined" ? window.innerHeight || 640 : 640;
  return {
    x: Math.round(vw * 0.42),
    y: Math.round(vh * 0.5),
    source: "stage",
  };
}

/**
 * Compact horizontal chapters strip directly under the top bar.
 * Shows ~4 chapters at a time on desktop with ‹ › arrow buttons to page through
 * the rest (no visible scrollbar). The active chapter highlight follows playback
 * and smoothly auto-scrolls the current chapter, newly created dive-in building row,
 * or active bonus into view, respecting prefers-reduced-motion.
 */
export function ChaptersStrip({
  lessonId,
  scenes,
  segments,
  checkpoints,
  clearedQuizIds,
  insertedBonuses,
  renderingBonuses,
  failedBonuses = [],
  onJumpToChapter,
  onTriggerCheckpoint,
  onStartBonus,
}: ChaptersStripProps) {
  const { chapters: playerChapters } = usePlayerChapters(lessonId);
  const sharedRenderingJobs = useNotificationRenderingJobs();
  const { items: notificationItems } = useLessonNotifications();

  const sceneIndex = usePlayerStore((s) => s.sceneIndex);
  const status = usePlayerStore((s) => s.status);
  const buildProgress = usePlayerStore((s) => s.buildProgress);
  const activeBranchPart = usePlayerStore((s) => s.activeBranchPart);
  const selectedPart = usePlayerStore((s) => s.selectedPart);
  const selectedArea = usePlayerStore((s) => s.selectedArea);

  const reducedMotion = usePrefersReducedMotion();

  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const activeItemRef = useRef<HTMLButtonElement | null>(null);
  const newestBuildingRef = useRef<HTMLSpanElement | null>(null);
  const recentSelectedPartRef = useRef<string | null>(null);
  const recentAreaCenterRef = useRef<{ x: number; y: number } | null>(null);
  const flightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const bumpTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reducedArrivalTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );

  const jobCreatedSceneRef = useRef<Map<string, number>>(new Map());
  const jobResolvedSceneRef = useRef<Map<string, number>>(new Map());
  const seenBuildingIdsRef = useRef<Set<string>>(new Set());
  const skipChapterAutoScrollRef = useRef(false);

  const knownReadyIdsRef = useRef<Set<string> | null>(null);
  const everBuildingIdsRef = useRef<Set<string>>(new Set());
  const readyHighlightTimersRef = useRef<
    Map<string, ReturnType<typeof setTimeout>>
  >(new Map());
  const failedExpiryTimersRef = useRef<
    Map<string, ReturnType<typeof setTimeout>>
  >(new Map());

  const [canScrollPrev, setCanScrollPrev] = useState(false);
  const [canScrollNext, setCanScrollNext] = useState(false);
  const [highlightedBonusIds, setHighlightedBonusIds] = useState<Set<string>>(
    () => new Set()
  );
  const [expiredFailedIds, setExpiredFailedIds] = useState<Set<string>>(
    () => new Set()
  );
  const [timelineHost, setTimelineHost] = useState<HTMLElement | null>(null);
  const [flyingToken, setFlyingToken] = useState<FlyingDiveTokenState | null>(
    null
  );
  const [bumpedBuildingJobId, setBumpedBuildingJobId] = useState<string | null>(
    null
  );
  const [reducedHighlightJobId, setReducedHighlightJobId] = useState<
    string | null
  >(null);

  // Remember recent selectedPart / selectedArea screen coordinates before dive creation clears them
  if (selectedPart) {
    recentSelectedPartRef.current = selectedPart;
  }
  useEffect(() => {
    if (!selectedArea || typeof document === "undefined") return;
    const areaBox = document.querySelector<HTMLElement>(
      '[data-testid="area-selected-box"]'
    );
    if (areaBox) {
      const rect = areaBox.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        recentAreaCenterRef.current = {
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2),
        };
      }
    }
  }, [selectedArea]);

  // Clean up highlight, flight, bump & failure timers on unmount
  useEffect(() => {
    const readyTimers = readyHighlightTimersRef.current;
    const failedTimers = failedExpiryTimersRef.current;
    return () => {
      for (const timer of readyTimers.values()) clearTimeout(timer);
      for (const timer of failedTimers.values()) clearTimeout(timer);
      readyTimers.clear();
      failedTimers.clear();
      if (flightTimerRef.current) clearTimeout(flightTimerRef.current);
      if (bumpTimerRef.current) clearTimeout(bumpTimerRef.current);
      if (reducedArrivalTimerRef.current) {
        clearTimeout(reducedArrivalTimerRef.current);
      }
    };
  }, []);

  // Merge scene manifest with live PlayerChapter entries (supports both full lesson prop and usePlayerChapters)
  const displayScenes = useMemo<Scene[]>(() => {
    if (scenes.length > 0) return scenes;
    return playerChapters.map((ch) => ({
      idx: ch.sceneIdx,
      title: ch.title,
      f13_request: "",
      scale: ch.scale || null,
      parts: [],
    }));
  }, [playerChapters, scenes]);

  const readyJobIds = useMemo(
    () => new Set(insertedBonuses.map((b) => b.job_id)),
    [insertedBonuses]
  );

  // Collect failed jobs from both `failedBonuses` prop and shared `bonus_failed` notifications
  const rawFailedBonuses = useMemo<FailedBonusItem[]>(() => {
    const byId = new Map<string, FailedBonusItem>();
    for (const item of failedBonuses) {
      if (!item.jobId || readyJobIds.has(item.jobId)) continue;
      byId.set(item.jobId, item);
    }
    for (const notif of notificationItems) {
      if (notif.kind !== "bonus_failed") continue;
      const jobId = notif.failedEvent?.job_id || notif.id;
      if (!jobId || readyJobIds.has(jobId) || byId.has(jobId)) continue;
      byId.set(jobId, {
        jobId,
        label: notif.title ?? null,
      });
    }
    return [...byId.values()];
  }, [failedBonuses, notificationItems, readyJobIds]);

  // Auto-expire failed rows ~3 s after they enter the failed state
  useEffect(() => {
    const currentRawIds = new Set(rawFailedBonuses.map((f) => f.jobId));

    // Clean up timers & expired markers for failed IDs that were externally cleared
    for (const [jobId, timer] of failedExpiryTimersRef.current.entries()) {
      if (!currentRawIds.has(jobId)) {
        clearTimeout(timer);
        failedExpiryTimersRef.current.delete(jobId);
      }
    }
    setExpiredFailedIds((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (currentRawIds.has(id)) {
          next.add(id);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });

    for (const failed of rawFailedBonuses) {
      if (
        failedExpiryTimersRef.current.has(failed.jobId) ||
        expiredFailedIds.has(failed.jobId)
      ) {
        continue;
      }
      const timer = setTimeout(() => {
        failedExpiryTimersRef.current.delete(failed.jobId);
        setExpiredFailedIds((prev) => {
          if (prev.has(failed.jobId)) return prev;
          const next = new Set(prev);
          next.add(failed.jobId);
          return next;
        });
      }, BONUS_FAILED_DISPLAY_MS);
      failedExpiryTimersRef.current.set(failed.jobId, timer);
    }
  }, [expiredFailedIds, rawFailedBonuses]);

  const activeFailedBonuses = useMemo(
    () =>
      rawFailedBonuses.filter(
        (item) =>
          !expiredFailedIds.has(item.jobId) && !readyJobIds.has(item.jobId)
      ),
    [expiredFailedIds, rawFailedBonuses, readyJobIds]
  );

  const activeFailedIds = useMemo(
    () => new Set(activeFailedBonuses.map((f) => f.jobId)),
    [activeFailedBonuses]
  );

  // Merge `renderingBonuses` prop with shared `BonusNotifications` renderingJobs, deduped by jobId
  const mergedRenderingBonuses = useMemo<RenderingBonusItem[]>(() => {
    const byId = new Map<string, RenderingBonusItem>();

    const upsert = (item: {
      jobId: string;
      label?: string | null;
      etaSeconds?: number | null;
      partKey?: string | null;
      sceneIdx?: number | null;
    }) => {
      if (
        !item.jobId ||
        readyJobIds.has(item.jobId) ||
        activeFailedIds.has(item.jobId)
      ) {
        return;
      }
      const trimmedLabel = (item.label ?? "").trim();
      const existing = byId.get(item.jobId);
      if (existing) {
        byId.set(item.jobId, {
          jobId: existing.jobId,
          label:
            existing.label && existing.label !== "Dive-in"
              ? existing.label
              : trimmedLabel || existing.label,
          etaSeconds: existing.etaSeconds ?? item.etaSeconds ?? null,
          partKey: existing.partKey ?? item.partKey ?? null,
          sceneIdx:
            typeof existing.sceneIdx === "number"
              ? existing.sceneIdx
              : typeof item.sceneIdx === "number"
                ? item.sceneIdx
                : null,
        });
      } else {
        byId.set(item.jobId, {
          jobId: item.jobId,
          label: trimmedLabel || "Dive-in",
          etaSeconds: item.etaSeconds ?? null,
          partKey: item.partKey ?? null,
          sceneIdx: typeof item.sceneIdx === "number" ? item.sceneIdx : null,
        });
      }
    };

    for (const job of renderingBonuses) {
      upsert(job);
    }
    for (const job of sharedRenderingJobs) {
      upsert(job);
    }

    return [...byId.values()];
  }, [activeFailedIds, readyJobIds, renderingBonuses, sharedRenderingJobs]);

  // Record `createdSceneIdx` on first sight of each building job so its chapter anchor stays stable
  for (const job of mergedRenderingBonuses) {
    everBuildingIdsRef.current.add(job.jobId);
    if (!jobCreatedSceneRef.current.has(job.jobId)) {
      jobCreatedSceneRef.current.set(
        job.jobId,
        typeof job.sceneIdx === "number" ? job.sceneIdx : sceneIndex
      );
    }
  }

  // Highlight newly ready ✦ bonus chips for 1.6 s right where the building row sat
  useEffect(() => {
    if (knownReadyIdsRef.current === null) {
      const initial = new Set<string>();
      const newlyFromBuilding: string[] = [];
      for (const bonus of insertedBonuses) {
        initial.add(bonus.job_id);
        if (everBuildingIdsRef.current.has(bonus.job_id)) {
          newlyFromBuilding.push(bonus.job_id);
        }
      }
      knownReadyIdsRef.current = initial;
      if (newlyFromBuilding.length === 0) return;
      setHighlightedBonusIds((prev) => {
        const next = new Set(prev);
        for (const id of newlyFromBuilding) next.add(id);
        return next;
      });
      for (const id of newlyFromBuilding) {
        const prevTimer = readyHighlightTimersRef.current.get(id);
        if (prevTimer) clearTimeout(prevTimer);
        readyHighlightTimersRef.current.set(
          id,
          setTimeout(() => {
            readyHighlightTimersRef.current.delete(id);
            setHighlightedBonusIds((prev) => {
              if (!prev.has(id)) return prev;
              const next = new Set(prev);
              next.delete(id);
              return next;
            });
          }, BONUS_READY_HIGHLIGHT_MS)
        );
      }
      return;
    }

    const newlyReady: string[] = [];
    for (const bonus of insertedBonuses) {
      if (!knownReadyIdsRef.current.has(bonus.job_id)) {
        knownReadyIdsRef.current.add(bonus.job_id);
        newlyReady.push(bonus.job_id);
      }
    }
    if (newlyReady.length === 0) return;

    setHighlightedBonusIds((prev) => {
      const next = new Set(prev);
      for (const id of newlyReady) next.add(id);
      return next;
    });

    for (const id of newlyReady) {
      const prevTimer = readyHighlightTimersRef.current.get(id);
      if (prevTimer) clearTimeout(prevTimer);
      readyHighlightTimersRef.current.set(
        id,
        setTimeout(() => {
          readyHighlightTimersRef.current.delete(id);
          setHighlightedBonusIds((prev) => {
            if (!prev.has(id)) return prev;
            const next = new Set(prev);
            next.delete(id);
            return next;
          });
        }, BONUS_READY_HIGHLIGHT_MS)
      );
    }
  }, [insertedBonuses]);

  // Map segment ID -> scene index so slotted bonuses appear right after their chapter pill
  const segmentSceneMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const seg of segments) {
      if (seg.id) map.set(seg.id, seg.scene);
    }
    return map;
  }, [segments]);

  const { slottedByScene, endBonuses } = useMemo(() => {
    const byScene = new Map<number, ExplainerReadyEvent[]>();
    const atEnd: ExplainerReadyEvent[] = [];
    const lastSceneIdx =
      displayScenes.length > 0
        ? displayScenes[displayScenes.length - 1]!.idx
        : null;
    const allChaptersPresent =
      lastSceneIdx !== null && (buildProgress === 0 || buildProgress >= 100);

    for (const bonus of insertedBonuses) {
      if (bonus.placement?.at_end || !bonus.placement?.after_segment_id) {
        const priorScene = jobResolvedSceneRef.current.get(bonus.job_id);
        if (
          priorScene !== undefined &&
          displayScenes.some((s) => s.idx === priorScene)
        ) {
          const list = byScene.get(priorScene) ?? [];
          list.push(bonus);
          byScene.set(priorScene, list);
        } else if (allChaptersPresent && lastSceneIdx !== null) {
          const list = byScene.get(lastSceneIdx) ?? [];
          list.push(bonus);
          byScene.set(lastSceneIdx, list);
        } else {
          atEnd.push(bonus);
        }
        continue;
      }
      const targetScene = segmentSceneMap.get(bonus.placement.after_segment_id);
      if (targetScene === undefined) {
        atEnd.push(bonus);
      } else {
        const list = byScene.get(targetScene) ?? [];
        list.push(bonus);
        byScene.set(targetScene, list);
      }
    }
    return { slottedByScene: byScene, endBonuses: atEnd };
  }, [buildProgress, displayScenes, insertedBonuses, segmentSceneMap]);

  // Slot every building & failed dive-in right after the chapter it belongs to (never at the end by default)
  const { buildingByScene, failedByScene, unslottedBuilding, unslottedFailed } =
    useMemo(() => {
      const buildingMap = new Map<number, RenderingBonusItem[]>();
      const failedMap = new Map<number, FailedBonusItem[]>();
      const fallbackBuilding: RenderingBonusItem[] = [];
      const fallbackFailed: FailedBonusItem[] = [];

      for (const job of mergedRenderingBonuses) {
        const createdScene =
          jobCreatedSceneRef.current.get(job.jobId) ?? sceneIndex;
        const targetScene = resolveJobSceneIndex(
          job,
          displayScenes,
          createdScene
        );
        if (targetScene === null) {
          fallbackBuilding.push(job);
        } else {
          jobResolvedSceneRef.current.set(job.jobId, targetScene);
          const list = buildingMap.get(targetScene) ?? [];
          list.push(job);
          buildingMap.set(targetScene, list);
        }
      }

      for (const failed of activeFailedBonuses) {
        const priorResolved = jobResolvedSceneRef.current.get(failed.jobId);
        const createdScene =
          jobCreatedSceneRef.current.get(failed.jobId) ?? sceneIndex;
        const targetScene =
          priorResolved !== undefined &&
          displayScenes.some((s) => s.idx === priorResolved)
            ? priorResolved
            : resolveJobSceneIndex(failed, displayScenes, createdScene);

        if (targetScene === null) {
          fallbackFailed.push(failed);
        } else {
          const list = failedMap.get(targetScene) ?? [];
          list.push(failed);
          failedMap.set(targetScene, list);
        }
      }

      return {
        buildingByScene: buildingMap,
        failedByScene: failedMap,
        unslottedBuilding: fallbackBuilding,
        unslottedFailed: fallbackFailed,
      };
    }, [
      activeFailedBonuses,
      displayScenes,
      mergedRenderingBonuses,
      sceneIndex,
    ]);

  const newestBuildingJobId =
    mergedRenderingBonuses.length > 0
      ? mergedRenderingBonuses[mergedRenderingBonuses.length - 1]!.jobId
      : null;

  // Group checkpoints by their after_scene index, preserving Q1, Q2… numbering
  const checkpointsByScene = useMemo(() => {
    const map = new Map<number, Array<{ cp: Checkpoint; number: number }>>();
    checkpoints.forEach((cp, idx) => {
      const list = map.get(cp.after_scene) ?? [];
      list.push({ cp, number: idx + 1 });
      map.set(cp.after_scene, list);
    });
    return map;
  }, [checkpoints]);

  const updateScrollArrows = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
    setCanScrollPrev(el.scrollLeft > 4);
    setCanScrollNext(maxScroll > 4 && el.scrollLeft < maxScroll - 4);
  }, []);

  // Keep arrow disabled state synced on mount, resize, and chapter/bonus list changes
  useEffect(() => {
    updateScrollArrows();
    const el = scrollerRef.current;
    if (!el) return;

    const onResize = () => updateScrollArrows();
    window.addEventListener("resize", onResize);

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => updateScrollArrows());
      ro.observe(el);
    }
    return () => {
      window.removeEventListener("resize", onResize);
      ro?.disconnect();
    };
  }, [
    displayScenes.length,
    insertedBonuses.length,
    mergedRenderingBonuses.length,
    activeFailedBonuses.length,
    checkpoints.length,
    updateScrollArrows,
  ]);

  // Detect brand-new building rows before effects run so new-dive auto-scroll wins cleanly
  const hasNewBuildingRowThisRender = mergedRenderingBonuses.some(
    (job) => !seenBuildingIdsRef.current.has(job.jobId)
  );
  if (hasNewBuildingRowThisRender) {
    skipChapterAutoScrollRef.current = true;
  }

  // Auto-scroll the strip horizontally to keep the current chapter (or active bonus) centered/in view
  useEffect(() => {
    if (skipChapterAutoScrollRef.current) {
      skipChapterAutoScrollRef.current = false;
      return;
    }
    const scroller = scrollerRef.current;
    const activeEl = activeItemRef.current;
    if (!scroller || !activeEl) return;

    const behavior: ScrollBehavior = prefersReducedMotion() ? "auto" : "smooth";
    scrollStripItemIntoView(scroller, activeEl, behavior);
    updateScrollArrows();
  }, [
    sceneIndex,
    status,
    activeBranchPart,
    displayScenes.length,
    updateScrollArrows,
  ]);

  // Auto-scroll the strip horizontally AND launch the ~600 ms flying ✦ token when a new building row appears
  useEffect(() => {
    const currentIds = new Set(mergedRenderingBonuses.map((j) => j.jobId));
    let newlyAddedJob: RenderingBonusItem | null = null;
    for (const job of mergedRenderingBonuses) {
      if (!seenBuildingIdsRef.current.has(job.jobId)) {
        newlyAddedJob = job;
      }
    }
    seenBuildingIdsRef.current = currentIds;

    if (!newlyAddedJob) return;
    const scroller = scrollerRef.current;
    const buildingEl = newestBuildingRef.current;
    if (!scroller || !buildingEl) return;

    const isReduced = prefersReducedMotion();
    const behavior: ScrollBehavior = isReduced ? "auto" : "smooth";
    const scrollDeltaX = scrollStripItemIntoView(
      scroller,
      buildingEl,
      behavior
    );
    updateScrollArrows();

    const targetJobId = newlyAddedJob.jobId;

    if (isReduced) {
      // Reduced motion: no flight, only a static highlight on the row
      setFlyingToken(null);
      setReducedHighlightJobId(targetJobId);
      if (reducedArrivalTimerRef.current) {
        clearTimeout(reducedArrivalTimerRef.current);
      }
      reducedArrivalTimerRef.current = setTimeout(() => {
        reducedArrivalTimerRef.current = null;
        setReducedHighlightJobId((prev) => (prev === targetJobId ? null : prev));
      }, DIVE_REDUCED_HIGHLIGHT_MS);
      return;
    }

    const origin = resolveStageFlightOrigin(
      newlyAddedJob,
      displayScenes,
      selectedPart ?? recentSelectedPartRef.current,
      recentAreaCenterRef.current
    );

    const rowRect = buildingEl.getBoundingClientRect();
    const scrollerRect = scroller.getBoundingClientRect();
    const rawToX =
      rowRect.width > 0
        ? rowRect.left + rowRect.width / 2 - scrollDeltaX
        : origin.x;
    const clampedToX =
      scrollerRect.width > 0
        ? Math.max(
            scrollerRect.left + 20,
            Math.min(scrollerRect.right - 20, rawToX)
          )
        : rawToX;
    const toY =
      rowRect.height > 0
        ? rowRect.top + rowRect.height / 2
        : scrollerRect.height > 0
          ? scrollerRect.top + scrollerRect.height / 2
          : Math.max(24, origin.y - 180);

    setFlyingToken({
      key: `${targetJobId}-${Date.now()}`,
      jobId: targetJobId,
      fromX: origin.x,
      fromY: origin.y,
      dx: Math.round(clampedToX - origin.x),
      dy: Math.round(toY - origin.y),
    });

    if (flightTimerRef.current) clearTimeout(flightTimerRef.current);
    if (bumpTimerRef.current) clearTimeout(bumpTimerRef.current);

    flightTimerRef.current = setTimeout(() => {
      flightTimerRef.current = null;
      setFlyingToken(null);
      setBumpedBuildingJobId(targetJobId);
      bumpTimerRef.current = setTimeout(() => {
        bumpTimerRef.current = null;
        setBumpedBuildingJobId((prev) => (prev === targetJobId ? null : prev));
      }, DIVE_ROW_BUMP_MS);
    }, DIVE_TRIGGER_FLIGHT_MS);
  }, [
    mergedRenderingBonuses,
    displayScenes,
    selectedPart,
    updateScrollArrows,
  ]);

  // Locate Player's `[data-testid="block-timeline"]` so building dive-ins also blink in the segment bar
  useEffect(() => {
    if (typeof document === "undefined") return;
    if (mergedRenderingBonuses.length === 0) {
      setTimelineHost(null);
      return;
    }
    const found = document.querySelector<HTMLElement>(
      '[data-testid="block-timeline"]'
    );
    setTimelineHost(found);
  }, [mergedRenderingBonuses, status, sceneIndex, displayScenes.length]);

  const handlePageScroll = useCallback(
    (direction: -1 | 1) => {
      const scroller = scrollerRef.current;
      if (!scroller) return;
      const behavior: ScrollBehavior = prefersReducedMotion()
        ? "auto"
        : "smooth";
      const pageStep = Math.max(240, Math.round(scroller.clientWidth * 0.72));
      const maxScroll = Math.max(
        0,
        scroller.scrollWidth - scroller.clientWidth
      );
      const nextLeft = Math.max(
        0,
        Math.min(maxScroll, scroller.scrollLeft + direction * pageStep)
      );
      if (typeof scroller.scrollTo === "function") {
        scroller.scrollTo({ left: nextLeft, behavior });
      } else {
        scroller.scrollLeft = nextLeft;
      }
      updateScrollArrows();
    },
    [updateScrollArrows]
  );

  const renderBuildingRow = (job: RenderingBonusItem) => {
    const isNewest = job.jobId === newestBuildingJobId;
    const isBumped = bumpedBuildingJobId === job.jobId && !reducedMotion;
    const isReducedArrival =
      reducedHighlightJobId === job.jobId && reducedMotion;
    const hasEta =
      typeof job.etaSeconds === "number" &&
      Number.isFinite(job.etaSeconds) &&
      job.etaSeconds > 0;

    const motionClass = reducedMotion
      ? isReducedArrival
        ? styles.diveBuildingArrivalHighlightStatic
        : ""
      : isBumped
        ? styles.diveBuildingLandingBump
        : styles.diveBuildingBlink;

    return (
      <span
        key={job.jobId}
        ref={isNewest ? newestBuildingRef : undefined}
        role="status"
        aria-busy="true"
        data-state="building"
        data-bumped={isBumped ? "true" : "false"}
        data-arrival-highlight={isReducedArrival ? "true" : "false"}
        data-testid={`chapter-rendering-${job.jobId}`}
        data-tour="chapter-dive"
        title="Under construction: it appears here when ready"
        className={`inline-flex h-7 shrink-0 cursor-default select-none items-center gap-1.5 rounded-md border border-fg-ochre bg-fg-sheet px-2 font-label text-[11px] font-semibold text-fg-forest sm:px-2.5 ${styles.diveBuildingChip} ${motionClass}`}
      >
        {!reducedMotion && (
          <span
            aria-hidden="true"
            data-testid={`chapter-rendering-spinner-${job.jobId}`}
            className={`${styles.diveBuildingSpinner} ${styles.diveBuildingSpinnerSpin}`}
          />
        )}
        <span className="max-w-[144px] truncate sm:max-w-[184px]">
          {reducedMotion ? `Building… ${job.label}` : `Building: ${job.label}`}
        </span>
        {hasEta && (
          <span className="shrink-0 tabular-nums text-fg-forest/85">
            ~{Math.round(job.etaSeconds!)}s
          </span>
        )}
      </span>
    );
  };

  const renderFailedRow = (failed: FailedBonusItem) => (
    <span
      key={`failed-${failed.jobId}`}
      role="status"
      aria-busy="false"
      data-state="failed"
      data-testid={`chapter-rendering-${failed.jobId}`}
      title="Couldn't build this dive-in right now"
      className="inline-flex h-7 shrink-0 cursor-default select-none items-center gap-1 rounded-md border border-fg-russet/50 bg-fg-sheet px-2.5 font-label text-[11px] font-semibold text-fg-russet"
    >
      <span aria-hidden="true">⚠</span>
      <span>Couldn&apos;t build</span>
    </span>
  );

  const renderBonusChip = (bonus: ExplainerReadyEvent) => {
    const targetKey = bonus.part_key || bonus.job_id;
    const isActiveBonus =
      status === "branch" &&
      (activeBranchPart === targetKey || activeBranchPart === bonus.job_id);
    const isHighlighted = highlightedBonusIds.has(bonus.job_id);
    const highlightClass = isHighlighted
      ? reducedMotion
        ? styles.bonusReadyHighlightStatic
        : styles.bonusReadyHighlight
      : "";

    return (
      <button
        key={bonus.job_id}
        ref={isActiveBonus ? activeItemRef : undefined}
        type="button"
        data-testid={`chapter-bonus-${bonus.job_id}`}
        data-tour="chapter-dive"
        data-active={isActiveBonus ? "true" : "false"}
        data-highlighted={isHighlighted ? "true" : "false"}
        onClick={() => onStartBonus(targetKey)}
        title={`Bonus dive-in: ${bonus.title}`}
        className={`inline-flex min-h-[44px] shrink-0 items-center gap-1 rounded-md border px-2.5 text-[11px] font-semibold transition lg:h-7 lg:min-h-0 ${
          isActiveBonus
            ? "border-fg-forest bg-fg-forest text-fg-sheet"
            : "border-fg-forest/35 bg-[#e6f0e5] text-fg-forest hover:border-fg-forest hover:bg-[#d8e8d7]"
        } ${highlightClass}`}
      >
        <span aria-hidden="true">✦</span>
        <span className="max-w-[160px] truncate">{bonus.title}</span>
      </button>
    );
  };

  return (
    <nav
      data-testid="chapters-strip"
      aria-label="Lesson chapters"
      className="relative z-20 flex min-h-[52px] w-full shrink-0 items-center gap-1.5 border-b border-fg-line bg-[#faf6e8]/95 px-2 py-1 backdrop-blur-sm sm:px-3 lg:h-11 lg:min-h-0 lg:py-0"
    >
      {/* Left ‹ pager arrow */}
      <button
        type="button"
        data-testid="chapters-strip-prev"
        aria-label="Previous chapters"
        title="Previous chapters"
        disabled={!canScrollPrev}
        onClick={() => handlePageScroll(-1)}
        className="hidden h-11 w-11 shrink-0 place-items-center rounded-lg border border-[#b7baaa] bg-fg-sheet text-sm font-bold text-fg-forest transition hover:border-fg-forest hover:bg-fg-ochre/25 disabled:cursor-default disabled:opacity-35 sm:grid lg:h-7 lg:w-7"
      >
        <span aria-hidden="true">‹</span>
      </button>

      {/* Scrollable horizontal notebook tabs (~4 chapters visible at a time, scrollbar hidden) */}
      <div
        ref={scrollerRef}
        data-testid="chapters-strip-track"
        onScroll={updateScrollArrows}
        className={`relative flex h-full min-w-0 flex-1 touch-pan-x items-center gap-2 overflow-x-auto overflow-y-hidden whitespace-nowrap px-1 lg:items-end lg:pb-1 lg:pt-1 ${styles.stripScroll}`}
      >
        {displayScenes.length === 0 ? (
          <>
            <span className="self-center font-label text-[11px] text-fg-muted">
              Loading chapters…
            </span>
            {unslottedBuilding.map(renderBuildingRow)}
            {unslottedFailed.map(renderFailedRow)}
          </>
        ) : (
          displayScenes.map((scene) => {
            const isCurrent = scene.idx === sceneIndex && status !== "branch";
            const isPassed = scene.idx < sceneIndex;
            const chapterCheckpoints = checkpointsByScene.get(scene.idx) ?? [];
            const slottedHere = slottedByScene.get(scene.idx) ?? [];
            const buildingHere = buildingByScene.get(scene.idx) ?? [];
            const failedHere = failedByScene.get(scene.idx) ?? [];

            return (
              <div
                key={scene.idx}
                data-testid={`chapter-slot-${scene.idx}`}
                className="inline-flex shrink-0 items-center gap-2"
              >
                <button
                  ref={isCurrent ? activeItemRef : undefined}
                  type="button"
                  data-testid={`chapter-pill-${scene.idx}`}
                  data-active={isCurrent ? "true" : "false"}
                  aria-current={isCurrent ? "step" : undefined}
                  title={`${scene.idx + 1}. ${scene.title}${scene.scale ? ` (${scene.scale})` : ""}`}
                  onClick={() => onJumpToChapter(scene)}
                  className={`inline-flex min-h-[44px] max-w-[216px] shrink-0 items-center gap-2 rounded-t-lg rounded-b-[4px] border px-3 text-xs transition-colors sm:min-w-[220px] sm:max-w-none lg:h-8 lg:min-h-0 lg:min-w-[272px] ${
                    isCurrent
                      ? "border-fg-forest bg-fg-sheet text-fg-ink shadow-[0_2px_0_rgba(36,86,66,0.16)]"
                      : isPassed
                        ? "border-[#c6c9b8] bg-fg-sheet/85 text-fg-ink/90 hover:border-fg-forest/70 hover:bg-fg-sheet"
                        : "border-[#d5d7c6] bg-fg-paper/80 text-fg-muted hover:border-[#8c9a8b] hover:bg-fg-sheet hover:text-fg-ink"
                  }`}
                >
                  <span
                    className={`grid h-5 w-5 shrink-0 place-items-center rounded-md font-label text-[10px] font-bold tabular-nums ${
                      isCurrent
                        ? "bg-fg-ochre text-fg-forest"
                        : isPassed
                          ? "bg-[#dde9dc] text-fg-forest"
                          : "bg-[#ebe5d1] text-fg-muted"
                    }`}
                  >
                    {scene.idx + 1}
                  </span>

                  <span
                    className={`min-w-0 flex-1 truncate text-left ${
                      isCurrent
                        ? "font-semibold text-fg-ink"
                        : "font-medium"
                    }`}
                  >
                    {scene.title}
                  </span>

                  {scene.scale && (
                    <span
                      className={`shrink-0 font-label text-[10px] font-semibold tabular-nums ${
                        isCurrent ? "text-fg-forest" : "text-fg-muted"
                      }`}
                    >
                      {scene.scale}
                    </span>
                  )}
                </button>

                {/* Inline checkpoint markers styled as ochre tape labels (⚡ Q1 +10) */}
                {chapterCheckpoints.map(({ cp, number }) => {
                  const cleared = clearedQuizIds.includes(cp.quiz_id);
                  return (
                    <button
                      key={cp.quiz_id}
                      type="button"
                      data-testid={`chapter-checkpoint-${cp.quiz_id}`}
                      data-tour="checkpoint"
                      data-cleared={cleared ? "true" : "false"}
                      onClick={() => onTriggerCheckpoint(cp.quiz_id)}
                      title={
                        cleared
                          ? `Checkpoint Q${number} cleared (+${cp.points} XP)`
                          : `Jump to checkpoint Q${number} (+${cp.points} XP)`
                      }
                      className={`inline-flex min-h-[44px] shrink-0 items-center gap-1 rounded-[4px] border px-2.5 font-label text-[10px] font-bold tabular-nums transition lg:h-7 lg:min-h-0 ${
                        cleared
                          ? "border-[#b8ceb6] bg-[#dde9dc] text-[#1c4635]"
                          : "border-fg-forest/25 bg-[#f2cf83]/90 text-fg-forest shadow-[0_1px_0_rgba(36,86,66,0.12)] hover:border-fg-forest hover:bg-fg-ochre"
                      }`}
                    >
                      <span aria-hidden="true">{cleared ? "✓" : "⚡"}</span>
                      <span>
                        Q{number} +{cp.points}
                      </span>
                    </button>
                  );
                })}

                {/* Inserted bonus dive-in markers (✦) slotted after this chapter */}
                {slottedHere.map(renderBonusChip)}

                {/* Under-construction & failed dive-in rows right where the ✦ chip will go */}
                {buildingHere.map(renderBuildingRow)}
                {failedHere.map(renderFailedRow)}
              </div>
            );
          })
        )}

        {/* End-of-lesson bonus dive-ins while chapters are still streaming */}
        {endBonuses.map(renderBonusChip)}

        {/* Progressive build indicator when still streaming */}
        {buildProgress > 0 && buildProgress < 100 && (
          <span
            data-testid="chapters-build-progress"
            className="inline-flex h-6 shrink-0 items-center self-center rounded-md border border-[#dfb964] bg-[#f6e2b3]/85 px-2 font-label text-[10px] font-semibold tabular-nums text-fg-forest"
          >
            {Math.round(buildProgress)}%
          </span>
        )}
      </div>

      {/* Right › pager arrow */}
      <button
        type="button"
        data-testid="chapters-strip-next"
        aria-label="Next chapters"
        title="Next chapters"
        disabled={!canScrollNext}
        onClick={() => handlePageScroll(1)}
        className="hidden h-11 w-11 shrink-0 place-items-center rounded-lg border border-[#b7baaa] bg-fg-sheet text-sm font-bold text-fg-forest transition hover:border-fg-forest hover:bg-fg-ochre/25 disabled:cursor-default disabled:opacity-35 sm:grid lg:h-7 lg:w-7"
      >
        <span aria-hidden="true">›</span>
      </button>

      {/* Portal matching building dive-in pills into the segment bar under the plate (#130) */}
      {timelineHost &&
        mergedRenderingBonuses.length > 0 &&
        createPortal(
          (() => {
            const buttons = Array.from(
              timelineHost.querySelectorAll<HTMLElement>("button[data-block-id]")
            );
            const nodes: React.ReactNode[] = [];
            const allEntries: Array<{
              sceneIdx: number | null;
              jobs: RenderingBonusItem[];
            }> = [
              ...[...buildingByScene.entries()].map(([scIdx, jobs]) => ({
                sceneIdx: scIdx,
                jobs,
              })),
              ...(unslottedBuilding.length > 0
                ? [{ sceneIdx: null, jobs: unslottedBuilding }]
                : []),
            ];

            for (const entry of allEntries) {
              let anchorIdx = -1;
              if (entry.sceneIdx !== null) {
                buttons.forEach((btn, i) => {
                  if (btn.getAttribute("data-block-bonus") === "true") return;
                  const sc = Number(btn.getAttribute("data-block-scene"));
                  if (sc === entry.sceneIdx) {
                    anchorIdx = i;
                  } else if (
                    anchorIdx === -1 &&
                    Number.isFinite(sc) &&
                    sc < entry.sceneIdx!
                  ) {
                    anchorIdx = i;
                  }
                });
              }
              if (anchorIdx === -1 && buttons.length > 0) {
                anchorIdx = buttons.length - 1;
              }
              while (
                anchorIdx + 1 < buttons.length &&
                buttons[anchorIdx + 1]?.getAttribute("data-block-bonus") ===
                  "true"
              ) {
                anchorIdx += 1;
              }
              const baseOrder = Math.max(0, anchorIdx + 1) * 10;

              entry.jobs.forEach((job, jobOffset) => {
                const segLabel = `Building your dive-in: ${job.label}`;
                nodes.push(
                  <span
                    key={`seg-dive-building-${job.jobId}`}
                    role="status"
                    aria-busy="true"
                    data-testid={`segment-dive-building-${job.jobId}`}
                    data-block-bonus="building"
                    data-block-on-demand="true"
                    data-block-status="building"
                    style={{ order: baseOrder + Math.min(9, jobOffset + 1) }}
                    title={segLabel}
                    aria-label={segLabel}
                    className={`${styles.segmentBarBuildingPill} ${
                      reducedMotion ? "" : styles.diveBuildingBlink
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={styles.segmentBarBuildingStar}
                    >
                      ✦
                    </span>
                  </span>
                );
              });
            }

            return nodes;
          })(),
          timelineHost
        )}

      {/* ~600 ms flying ✦ token in soft ochre glow from stage part/centre -> new blinking row */}
      {typeof document !== "undefined" &&
        flyingToken &&
        !reducedMotion &&
        createPortal(
          <span
            key={flyingToken.key}
            aria-hidden="true"
            data-testid="dive-trigger-flight-token"
            data-job-id={flyingToken.jobId}
            style={
              {
                left: `${flyingToken.fromX}px`,
                top: `${flyingToken.fromY}px`,
                "--flight-dx": `${flyingToken.dx}px`,
                "--flight-dy": `${flyingToken.dy}px`,
              } as React.CSSProperties
            }
            className={styles.diveFlightToken}
          >
            ✦
          </span>,
          document.body
        )}
    </nav>
  );
}

export default ChaptersStrip;
