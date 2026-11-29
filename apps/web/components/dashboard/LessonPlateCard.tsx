"use client";

import Link from "next/link";
import { useState } from "react";
import { shareLesson } from "@/lib/api";
import { buildPlayShareUrl, type DashboardLessonItem } from "./my-lessons";
import styles from "./Dashboard.module.css";

const SAFE_ROUTE_SEGMENT_RE = /^[A-Za-z0-9_-]{1,120}$/;

export function buildSafeLessonHref(lessonId: string): string | null {
  const trimmed = lessonId.trim();
  if (!SAFE_ROUTE_SEGMENT_RE.test(trimmed)) {
    return null;
  }
  return `/lesson/${encodeURIComponent(trimmed)}`;
}

export function normalizeSafeShareSlug(
  raw: string | null | undefined
): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!SAFE_ROUTE_SEGMENT_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export function buildSafePlayHref(
  rawSlug: string | null | undefined
): string | null {
  const safeSlug = normalizeSafeShareSlug(rawSlug);
  if (!safeSlug) return null;
  return `/play/${encodeURIComponent(safeSlug)}`;
}

export interface LessonPlateCardProps {
  lesson: DashboardLessonItem;
  plateNumber: number;
  canShare: boolean;
  onShared?: (lessonId: string, shareSlug: string) => void;
}

const LANGUAGE_LABELS: Record<string, string> = {
  en: "EN",
  de: "DE",
  es: "ES",
  fr: "FR",
  pt: "PT",
};

const STYLE_LABELS: Record<string, string> = {
  cutout: "Vector cut-out",
  photo: "Photo reveal",
  clips: "Video clips",
};

function getStatusPresentation(status: DashboardLessonItem["status"]): {
  label: string;
  className: string;
} {
  switch (status) {
    case "ready":
      return { label: "Ready", className: styles.statusReady };
    case "queued":
      return { label: "Queued", className: styles.statusBuilding };
    case "building":
      return { label: "Building…", className: styles.statusBuilding };
    case "failed":
      return { label: "Needs retry", className: styles.statusFailed };
  }
}

export function LessonPlateCard({
  lesson,
  plateNumber,
  canShare,
  onShared,
}: LessonPlateCardProps) {
  const [generatedShareSlug, setGeneratedShareSlug] = useState<string | null>(
    null
  );
  const [sharing, setSharing] = useState<boolean>(false);
  const [copied, setCopied] = useState<boolean>(false);
  const [shareError, setShareError] = useState<string | null>(null);

  const statusMeta = getStatusPresentation(lesson.status);
  const plateCode = lesson.isExample
    ? "Cached example · Demo plate"
    : `Plate ${String(plateNumber).padStart(2, "0")}`;

  const chapterCount = lesson.chapters.length;
  const visibleChapters = lesson.chapters.slice(0, 3);
  const remainingChapters = Math.max(0, chapterCount - visibleChapters.length);

  const propSafeSlug = normalizeSafeShareSlug(lesson.shareSlug);
  const safeShareSlug = generatedShareSlug ?? propSafeSlug;
  const playHref = buildSafePlayHref(safeShareSlug);

  const isPlayableShare =
    Boolean(safeShareSlug && playHref) &&
    (lesson.isExample ||
      lesson.visibility === "unlisted" ||
      lesson.visibility === "public" ||
      generatedShareSlug !== null);

  async function copyShareUrl(slug: string) {
    const validSlug = normalizeSafeShareSlug(slug);
    if (!validSlug) return;
    const url = buildPlayShareUrl(validSlug);
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url);
        setCopied(true);
        window.setTimeout(() => setCopied(false), 2400);
        return;
      }
    } catch {
      // Fall through to inline status
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2400);
  }

  async function handleGenerateShare() {
    if (sharing) return;
    setShareError(null);
    setSharing(true);
    try {
      const res = await shareLesson(lesson.id, { visibility: "unlisted" });
      const validSlug = normalizeSafeShareSlug(res.slug);
      if (!validSlug) {
        setShareError("Could not create a share link yet.");
        return;
      }
      setGeneratedShareSlug(validSlug);
      onShared?.(lesson.id, validSlug);
      await copyShareUrl(validSlug);
    } catch {
      setShareError("Could not create a share link yet.");
    } finally {
      setSharing(false);
    }
  }

  const openHref = buildSafeLessonHref(lesson.id);
  const openLabel =
    lesson.status === "building" || lesson.status === "queued"
      ? "Watch progress →"
      : "Open lesson →";

  return (
    <article
      data-testid={lesson.isExample ? "example-lesson-plate" : "lesson-plate"}
      data-lesson-status={lesson.status}
      className={styles.plateCard}
    >
      <div className="flex flex-col gap-3">
        <div className={styles.plateTop}>
          <span className={styles.plateLabel}>{plateCode}</span>
          <span className={`${styles.statusBadge} ${statusMeta.className}`}>
            <span className={styles.statusDot} aria-hidden="true" />
            <span>{statusMeta.label}</span>
          </span>
        </div>

        <h3 className={styles.plateTitle}>{lesson.title}</h3>

        <div className={styles.plateMeta}>
          <span>
            {chapterCount > 0
              ? `${chapterCount} ${chapterCount === 1 ? "chapter" : "chapters"}`
              : lesson.status === "building" || lesson.status === "queued"
                ? "Planning chapters…"
                : "Interactive lesson"}
          </span>
          <span aria-hidden="true">·</span>
          <span className={styles.plateMetaPill}>{lesson.audience}</span>
          <span className={styles.plateMetaPill}>
            {LANGUAGE_LABELS[lesson.language] ?? lesson.language.toUpperCase()}
          </span>
          <span>{STYLE_LABELS[lesson.style] ?? lesson.style}</span>
        </div>

        {visibleChapters.length > 0 && (
          <ol className={styles.chapterList} aria-label="Lesson chapters">
            {visibleChapters.map((chapter, idx) => (
              <li key={`${chapter.idx}-${idx}`} className={styles.chapterItem}>
                <span className={styles.chapterNum}>
                  {String(idx + 1).padStart(2, "0")}
                </span>
                <span>{chapter.title}</span>
              </li>
            ))}
            {remainingChapters > 0 && (
              <li className={styles.chapterMore}>
                +{remainingChapters} more{" "}
                {remainingChapters === 1 ? "chapter" : "chapters"}
              </li>
            )}
          </ol>
        )}
      </div>

      <div className="flex flex-col gap-2">
        {shareError && (
          <p role="alert" className="m-0 text-xs font-medium text-fg-russet">
            {shareError}
          </p>
        )}

        <div className={styles.plateFooter}>
          {openHref ? (
            <Link href={openHref} className={styles.plateOpen}>
              {openLabel}
            </Link>
          ) : (
            <span className={styles.plateOpen} aria-disabled="true">
              {openLabel}
            </span>
          )}

          <div className={styles.shareControls}>
            {isPlayableShare && safeShareSlug && playHref ? (
              <>
                <Link href={playHref} className={styles.shareLink}>
                  {`/play/${safeShareSlug}`}
                </Link>
                <button
                  type="button"
                  className={styles.shareBtn}
                  onClick={() => void copyShareUrl(safeShareSlug)}
                  aria-label={`Copy share link for ${lesson.title}`}
                >
                  {copied ? "Copied ✓" : "Copy link"}
                </button>
              </>
            ) : canShare && lesson.status === "ready" && !lesson.isExample ? (
              <button
                type="button"
                disabled={sharing}
                className={styles.shareBtn}
                onClick={() => void handleGenerateShare()}
              >
                {sharing ? "Creating link…" : "Share link"}
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </article>
  );
}
