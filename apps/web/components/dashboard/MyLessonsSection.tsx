"use client";

import Link from "next/link";
import { LessonPlateCard } from "./LessonPlateCard";
import {
  CACHED_DEMO_CARDS,
  type DashboardLessonItem,
} from "./my-lessons";
import styles from "./Dashboard.module.css";

export interface MyLessonsSectionProps {
  lessons: DashboardLessonItem[];
  loading: boolean;
  error: string | null;
  source: "live" | "fixture";
  canShare: boolean;
  onRefresh: () => void;
  onFocusComposer: () => void;
  onLessonShared: (lessonId: string, shareSlug: string) => void;
}

export function MyLessonsSection({
  lessons,
  loading,
  error,
  source,
  canShare,
  onRefresh,
  onFocusComposer,
  onLessonShared,
}: MyLessonsSectionProps) {
  return (
    <section
      aria-labelledby="my-lessons-heading"
      data-testid="my-lessons-section"
      className={styles.lessonsBand}
    >
      <div className={styles.wrap}>
        <div className={styles.sectionHead}>
          <div>
            <p className="fg-eyebrow">
              {source === "live"
                ? "Field Notebook · Your session"
                : "Field Notebook · Local demo"}
            </p>
            <h2 id="my-lessons-heading" className={styles.sectionHeading}>
              My <em>lessons</em>
            </h2>
            <p className={styles.sectionSub}>
              {lessons.length > 0
                ? "Reopen any field guide plate in the lesson theatre or share a match link with friends."
                : "Every lesson you build lands here as a Field Guide plate—complete with chapters, build status, and a match share link."}
            </p>
          </div>

          <div className={styles.sectionActions}>
            {lessons.length > 0 && (
              <span className={styles.statChip}>
                {lessons.length} {lessons.length === 1 ? "plate" : "plates"}
              </span>
            )}
            {source === "live" && (
              <button
                type="button"
                onClick={onRefresh}
                disabled={loading}
                className={styles.shareBtn}
              >
                {loading ? "Refreshing…" : "Refresh"}
              </button>
            )}
          </div>
        </div>

        {error && (
          <div
            role="alert"
            className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-[10px] border border-fg-russet bg-fg-russet/10 px-4 py-3 text-sm font-medium text-fg-ink"
          >
            <span>{error}</span>
            <button
              type="button"
              onClick={onRefresh}
              className="fg-btn-secondary min-h-[44px] px-3 py-1.5 text-xs"
            >
              Try again
            </button>
          </div>
        )}

        {loading && lessons.length === 0 ? (
          <div
            aria-label="Loading your lessons"
            className={styles.plateGrid}
          >
            <div className={styles.skeletonCard} />
            <div className={styles.skeletonCard} />
          </div>
        ) : lessons.length > 0 ? (
          <div className={styles.plateGrid}>
            {lessons.map((lesson, index) => (
              <LessonPlateCard
                key={`${lesson.id}-${lesson.createdAt ?? index}`}
                lesson={lesson}
                plateNumber={index + 1}
                canShare={canShare}
                onShared={onLessonShared}
              />
            ))}
          </div>
        ) : (
          <div
            data-testid="my-lessons-empty"
            className={styles.emptyState}
          >
            <div className={styles.emptyCopy}>
              <span className="fg-eyebrow">Plate 01 · Waiting</span>
              <h3 className={styles.emptyTitle}>
                Your field notebook is <em>empty.</em>
              </h3>
              <p className={styles.emptyText}>
                Ask any question above or drop in a photo, PDF worksheet, or
                voice note. Your finished lessons and in-progress builds will
                appear here as Field Guide plates.
              </p>
              <div className={styles.emptyActions}>
                <button
                  type="button"
                  onClick={onFocusComposer}
                  className="fg-btn-primary"
                >
                  Write your first question ↑
                </button>
                <Link
                  href="/lesson/demo-heart"
                  className="fg-btn-secondary"
                >
                  Try cached heart demo →
                </Link>
              </div>
            </div>

            <figure className={styles.emptyArt}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src="/landing/explorer-cutout.webp"
                alt="An explorer sketching a stone bridge, guitar, and ringed planet in a field notebook."
                width={1184}
                height={880}
              />
            </figure>
          </div>
        )}

        {/* Clearly labeled cached demo Field Guide cards (never passed off as user-generated) */}
        <div
          data-testid="dashboard-demo-shelf"
          className={styles.exampleShelf}
        >
          <div className={styles.exampleShelfHead}>
            <h3 className={styles.exampleShelfTitle}>
              Cached demos · Try a complete lesson
            </h3>
            <p className={styles.exampleShelfHint}>
              Three 2+ minute F13 vector lessons with prepared dive-ins and live
              “ask a new dive-in” generation.
            </p>
          </div>

          <div className={styles.demoCardsGrid}>
            {CACHED_DEMO_CARDS.map((card) => (
              <article
                key={card.demo}
                data-testid={`demo-card-${card.demo}`}
                className={styles.demoMiniCard}
              >
                <div className={styles.demoMiniBody}>
                  <span className={styles.demoMiniEyebrow}>{card.eyebrow}</span>
                  <h4 className={styles.demoMiniTitle}>{card.title}</h4>
                  <div className={styles.demoMiniMeta}>
                    <span>{card.lengthLabel}</span>
                    <span aria-hidden="true">·</span>
                    <span className={styles.demoMiniDivePill}>
                      {card.divesLabel}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>{card.chaptersCount} chapters</span>
                  </div>
                </div>

                <div className={styles.demoMiniFooter}>
                  <Link href={card.href} className={styles.demoMiniOpen}>
                    Open demo →
                  </Link>
                  <Link href={card.playHref} className={styles.shareLink}>
                    {card.playHref}
                  </Link>
                </div>
              </article>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
