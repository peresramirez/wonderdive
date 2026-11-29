"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  CreatePanel,
  type CreatePanelCreatedLesson,
} from "@/components/create/CreatePanel";
import { usePaperRubbing } from "@/components/landing/motion";
import { isFixtureMode } from "@/lib/env";
import { useFlags } from "@/lib/flags";
import type { Audience, PointsResponse, VisualStyle } from "@/lib/types";
import { DashboardFooter } from "./DashboardFooter";
import { DashboardHeader } from "./DashboardHeader";
import {
  loadMyLessons,
  recordFixtureLesson,
  type DashboardLessonItem,
} from "./my-lessons";
import { MyLessonsSection } from "./MyLessonsSection";
import styles from "./Dashboard.module.css";

export interface DashboardViewProps {
  initialTopic?: string;
  initialAudience?: Audience;
  initialStyle?: VisualStyle;
  initialLanguage?: string;
  demoPlates?: boolean;
}

export function DashboardView({
  initialTopic,
  initialAudience,
  initialStyle,
  initialLanguage,
  demoPlates = false,
}: DashboardViewProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  usePaperRubbing(rootRef, styles.rubbing);

  const { flags } = useFlags();
  const [lessons, setLessons] = useState<DashboardLessonItem[]>([]);
  const [points, setPoints] = useState<PointsResponse | null>(null);
  const [source, setSource] = useState<"live" | "fixture">(() =>
    isFixtureMode() ? "fixture" : "live"
  );
  const [loading, setLoading] = useState<boolean>(() => !isFixtureMode());
  const [error, setError] = useState<string | null>(null);

  const fetchLessons = useCallback(async () => {
    setLoading(true);
    setError(null);
    const result = await loadMyLessons({ demoPlates });
    setSource(result.source);
    setLessons(result.lessons);
    setPoints(result.points);
    setError(result.error);
    setLoading(false);
  }, [demoPlates]);

  useEffect(() => {
    void fetchLessons();
  }, [fetchLessons]);

  function handleLessonCreated(created: CreatePanelCreatedLesson) {
    if (isFixtureMode()) {
      const updated = recordFixtureLesson({
        id: created.lessonId,
        prompt: created.prompt,
        audience: created.audience,
        style: created.style,
        language: created.language,
      });
      setLessons(updated);
    }
  }

  function handleLessonShared(lessonId: string, shareSlug: string) {
    setLessons((prev) =>
      prev.map((item) =>
        item.id === lessonId
          ? { ...item, shareSlug, visibility: "unlisted" }
          : item
      )
    );
  }

  function handleFocusComposer() {
    const textarea = rootRef.current?.querySelector<HTMLTextAreaElement>(
      'textarea[name="prompt"]'
    );
    if (textarea) {
      textarea.scrollIntoView({ behavior: "smooth", block: "center" });
      textarea.focus();
    }
  }

  const showStats =
    Boolean(points) && ((points?.total ?? 0) > 0 || (points?.streak ?? 0) > 0);

  return (
    <div
      ref={rootRef}
      data-testid="field-guide-dashboard"
      className={`field-guide ${styles.page}`}
    >
      <a className={styles.skip} href="#composer">
        Skip to composer
      </a>

      <DashboardHeader />

      <main className={styles.pageMain}>
        <section
          data-rub-surface=""
          className={`${styles.composerBand} ${styles.wrap}`}
        >
          <div className={styles.introRow}>
            <div className={styles.introCopy}>
              <p className="fg-eyebrow">Field Guide · Lesson Studio</p>
              <h1 className={styles.pageHeading}>
                Sketch your next <em>field note.</em>
              </h1>
              <p className={styles.pageLead}>
                Type any question or attach a photo, PDF, or voice note. Pick an
                audience, visual style, and language—then open your narrated
                interactive lesson.
              </p>
            </div>

            {showStats && points && (
              <div
                aria-label="Your Field Guide progress"
                className={styles.notebookStats}
              >
                <span className={`${styles.statChip} ${styles.statChipAccent}`}>
                  {points.total} XP
                </span>
                {points.streak > 0 && (
                  <span className={styles.statChip}>
                    {points.streak} streak
                  </span>
                )}
              </div>
            )}
          </div>

          <CreatePanel
            variant="dashboard"
            initialTopic={initialTopic}
            initialAudience={initialAudience}
            initialStyle={initialStyle}
            initialLanguage={initialLanguage}
            onLessonCreated={handleLessonCreated}
          />
        </section>

        <MyLessonsSection
          lessons={lessons}
          loading={loading}
          error={error}
          source={source}
          canShare={flags.FLAG_SHARE}
          onRefresh={() => void fetchLessons()}
          onFocusComposer={handleFocusComposer}
          onLessonShared={handleLessonShared}
        />
      </main>

      <DashboardFooter />
    </div>
  );
}

export default DashboardView;
