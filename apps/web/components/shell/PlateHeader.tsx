"use client";

import { useEffect, useMemo, useRef } from "react";
import {
  buildActivePlateProofSnapshot,
  PENDING_PROOF_CHIP_TEXT,
  syncActivePlateProof,
  toggleHowItWasMade,
  usePlateProofStore,
  VERIFIED_PROOF_CHIP_TEXT,
} from "@/components/player/HowItWasMade.model";
import { usePlayerStore } from "@/lib/player-store";
import type { LessonResponse, Scene, SegmentManifest } from "@/lib/types";
import styles from "./PlateHeader.module.css";

export interface PlateHeaderProps {
  lesson?: LessonResponse | null;
  scenes?: Scene[];
  scene?: Scene | null;
  plateNumberLabel?: string;
  /** Optional explicit segment override (useful in isolated component tests). */
  segment?: SegmentManifest | null;
}

/**
 * Field Guide stage plate header (#107):
 * - Left: Plate number (`Plate 01`) + active chapter title
 * - Right: Animation proof chip (`Animated by Gemini · checked in Google DeepMind sandbox ✓`
 *   when `animation.status === "verified"`, `animating…` when `"pending"`, nothing on
 *   `"fallback"` or when absent) + scale & F13 vector tag.
 * - Clicking the verified chip toggles the compact `HowItWasMade` panel next to the stage.
 */
const EMPTY_SCENES: Scene[] = [];

export function PlateHeader({
  lesson = null,
  scenes = EMPTY_SCENES,
  scene: sceneProp,
  plateNumberLabel: plateNumberLabelProp,
  segment: segmentProp,
}: PlateHeaderProps) {
  const sceneIndex = usePlayerStore((s) => s.sceneIndex);
  const segmentIndex = usePlayerStore((s) => s.segmentIndex);

  const storeSnapshot = usePlateProofStore((s) => s.snapshot);
  const proofOpen = usePlateProofStore((s) => s.open);

  const chipBtnRef = useRef<HTMLButtonElement | null>(null);
  const wasOpenRef = useRef(proofOpen);

  // Restore focus to the proof chip button when the panel closes (e.g. via Esc)
  useEffect(() => {
    if (wasOpenRef.current && !proofOpen) {
      chipBtnRef.current?.focus({ preventScroll: true });
    }
    wasOpenRef.current = proofOpen;
  }, [proofOpen]);

  const currentSceneMeta = useMemo(
    () =>
      sceneProp !== undefined
        ? sceneProp
        : scenes.find((sc) => sc.idx === sceneIndex) ?? scenes[sceneIndex] ?? null,
    [sceneIndex, sceneProp, scenes]
  );

  const fallbackSegment = useMemo(() => {
    if (segmentProp !== undefined) return segmentProp;
    if (!lesson?.segments || lesson.segments.length === 0) return null;
    return (
      lesson.segments.find((s) => s.idx === segmentIndex) ??
      lesson.segments[segmentIndex] ??
      lesson.segments.find((s) => s.scene === sceneIndex) ??
      lesson.segments[0] ??
      null
    );
  }, [lesson?.segments, sceneIndex, segmentIndex, segmentProp]);

  const explicitSnapshot = useMemo(() => {
    if (segmentProp === undefined) return null;
    return buildActivePlateProofSnapshot({
      lessonId: lesson?.id ?? null,
      lessonTitle: lesson?.title ?? null,
      segment: segmentProp,
      scene: currentSceneMeta,
      fallbackSceneIdx: sceneIndex,
    });
  }, [currentSceneMeta, lesson?.id, lesson?.title, sceneIndex, segmentProp]);

  const effectiveSnapshot = useMemo(() => {
    if (segmentProp !== undefined) {
      return explicitSnapshot;
    }
    if (
      storeSnapshot &&
      (!lesson?.id || !storeSnapshot.lessonId || storeSnapshot.lessonId === lesson.id)
    ) {
      return storeSnapshot;
    }
    if (fallbackSegment) {
      return buildActivePlateProofSnapshot({
        lessonId: lesson?.id ?? null,
        lessonTitle: lesson?.title ?? null,
        segment: fallbackSegment,
        scene: currentSceneMeta,
        fallbackSceneIdx: sceneIndex,
      });
    }
    return null;
  }, [
    currentSceneMeta,
    explicitSnapshot,
    fallbackSegment,
    lesson?.id,
    lesson?.title,
    sceneIndex,
    segmentProp,
    storeSnapshot,
  ]);

  // Seed store snapshot when rendered with an explicit segment/lesson without Player mounted
  useEffect(() => {
    if (segmentProp !== undefined && explicitSnapshot) {
      syncActivePlateProof(explicitSnapshot);
    }
  }, [explicitSnapshot, segmentProp]);

  const plateNumberLabel =
    plateNumberLabelProp ??
    `Plate ${String(Math.max(1, sceneIndex + 1)).padStart(2, "0")}`;
  const plateTitle =
    currentSceneMeta?.title ??
    effectiveSnapshot?.plateTitle ??
    lesson?.title ??
    "Interactive Lesson";
  const proofStatus = effectiveSnapshot?.provenance.status ?? "none";

  const handleProofClick = () => {
    if (effectiveSnapshot && !storeSnapshot) {
      syncActivePlateProof(effectiveSnapshot);
    }
    toggleHowItWasMade();
  };

  const isVerifiedProofOpen = proofOpen && proofStatus === "verified";

  return (
    <div
      data-testid="plate-header"
      data-proof-open={isVerifiedProofOpen ? "true" : "false"}
      className={styles.plateHeader}
    >
      <div className={styles.plateHeaderLeft}>
        <span className={styles.plateNumber}>{plateNumberLabel}</span>
        <span aria-hidden="true">·</span>
        <span className={styles.plateTitle}>{plateTitle}</span>
      </div>

      <div className={styles.plateHeaderRight}>
        {proofStatus === "verified" && (
          <button
            ref={chipBtnRef}
            type="button"
            data-testid="plate-proof-chip"
            data-proof-status="verified"
            aria-expanded={proofOpen}
            aria-controls="how-it-was-made-panel"
            onClick={handleProofClick}
            className={styles.proofChipVerified}
          >
            {VERIFIED_PROOF_CHIP_TEXT}
          </button>
        )}

        {proofStatus === "pending" && (
          <span
            data-testid="plate-proof-chip"
            data-proof-status="pending"
            role="status"
            aria-live="polite"
            className={styles.proofChipPending}
          >
            {PENDING_PROOF_CHIP_TEXT}
          </span>
        )}

        <span className={styles.plateMeta}>
          {currentSceneMeta?.scale
            ? `${currentSceneMeta.scale} · F13 vector`
            : "F13 vector plate"}
        </span>
      </div>
    </div>
  );
}

export default PlateHeader;
