"use client";

import Link from "next/link";
import type { Audience, VisualStyle } from "@/lib/types";
import {
  Composer,
  EXAMPLE_CHIPS,
  LANGUAGE_OPTIONS,
  normalizeLanguage,
  type ComposerCreatedLesson,
  type SupportedLanguage,
} from "./Composer";
import { LeafMark } from "./LeafMark";

export {
  Composer,
  EXAMPLE_CHIPS,
  LANGUAGE_OPTIONS,
  LeafMark,
  normalizeLanguage,
  type SupportedLanguage,
};

export type CreatePanelCreatedLesson = ComposerCreatedLesson;

export interface CreatePanelProps {
  className?: string;
  /**
   * `"dashboard"` renders the Field Guide inline Composer sheet for `/dashboard`
   * (where `DashboardView` owns the masthead, paper canvas, and My lessons).
   * `"standalone"` includes a compact Field Guide header and brand headline
   * when rendered outside the dashboard shell.
   */
  variant?: "standalone" | "dashboard";
  initialTopic?: string;
  initialAudience?: Audience;
  initialStyle?: VisualStyle;
  initialLanguage?: string;
  onLessonCreated?: (created: CreatePanelCreatedLesson) => void;
}

export function CreatePanel({
  className = "",
  variant = "standalone",
  initialTopic,
  initialAudience,
  initialStyle,
  initialLanguage,
  onLessonCreated,
}: CreatePanelProps) {
  const isStandalone = variant === "standalone";

  return (
    <section
      id="composer"
      data-stub="CreatePanel"
      data-variant={variant}
      aria-label="Create interactive lesson"
      className={
        isStandalone
          ? `field-guide mx-auto flex w-full max-w-fg-page flex-col gap-6 px-4 py-6 sm:px-6 sm:py-9 ${className}`
          : `w-full ${className}`
      }
    >
      {isStandalone && (
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-fg-line pb-4">
          <Link
            href="/"
            className="inline-flex items-center gap-2 font-heading text-2xl font-bold tracking-[-0.055em] text-fg-ink no-underline"
          >
            <LeafMark />
            <span>Wonderdive</span>
          </Link>
          <div className="space-y-1">
            <h1 className="font-heading text-2xl font-medium tracking-[-0.04em] text-fg-ink sm:text-3xl">
              Learning doesn&apos;t have to be{" "}
              <em className="not-italic text-fg-forest">
                <span className="rounded-[0.22rem] bg-fg-ochre px-1.5 py-0.5 text-fg-forest">
                  boring.
                </span>
              </em>
            </h1>
          </div>
        </header>
      )}

      <Composer
        variant="inline"
        initialTopic={initialTopic}
        initialAudience={initialAudience}
        initialStyle={initialStyle}
        initialLanguage={initialLanguage}
        onLessonCreated={onLessonCreated}
      />
    </section>
  );
}

export default CreatePanel;
