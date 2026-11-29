"use client";

import { useRouter } from "next/navigation";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  Composer,
  EXAMPLE_CHIPS,
  type ComposerCreatedLesson,
  type ComposerDraft,
  type SupportedLanguage,
} from "@/components/create/Composer";
import { readInitialLanguage } from "@/components/create/language-utils";
import { recordFixtureLesson } from "@/components/dashboard/my-lessons";
import { ApiClientError, createLesson } from "@/lib/api";
import { isFixtureMode } from "@/lib/env";
import type { Audience, VisualStyle } from "@/lib/types";
import { LandingDemoCards } from "./DemoCards";
import { ExplorerHeroArt } from "./ExplorerHeroArt";
import styles from "./LandingPage.module.css";

const AUDIENCE_CHOICES: ReadonlyArray<{ value: Audience; label: string }> = [
  { value: "kid", label: "Kid" },
  { value: "teen", label: "Teen" },
  { value: "adult", label: "Adult" },
];

const STYLE_CHOICES: ReadonlyArray<{
  value: VisualStyle;
  label: string;
  slower?: boolean;
}> = [
  { value: "cutout", label: "Vector cut-out" },
  { value: "photo", label: "Photo reveal", slower: true },
  { value: "clips", label: "Video clips", slower: true },
];

export function buildDashboardHref(
  rawTopic: string,
  audience: Audience = "teen",
  style: VisualStyle = "cutout"
): string {
  const cleaned = rawTopic
    .replace(/\p{Cc}/gu, (c) => (c === "\n" ? "\n" : ""))
    .trim();
  const queryParts: string[] = [];
  if (cleaned) {
    queryParts.push(`topic=${encodeURIComponent(cleaned)}`);
  }
  if (audience !== "teen") {
    queryParts.push(`audience=${encodeURIComponent(audience)}`);
  }
  if (style !== "cutout") {
    queryParts.push(`style=${encodeURIComponent(style)}`);
  }
  return queryParts.length > 0 ? `/dashboard?${queryParts.join("&")}` : "/dashboard";
}

export function HeroSection() {
  const router = useRouter();
  const prefsId = useId();

  const [topic, setTopic] = useState<string>("");
  const [audience, setAudience] = useState<Audience>("teen");
  const [style, setStyle] = useState<VisualStyle>("cutout");
  const [language, setLanguage] = useState<SupportedLanguage>("en");

  useEffect(() => {
    setLanguage(readInitialLanguage());
  }, []);
  const [prefsOpen, setPrefsOpen] = useState<boolean>(false);
  const [composerOpen, setComposerOpen] = useState<boolean>(false);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const gearRef = useRef<HTMLButtonElement | null>(null);
  const prefsRef = useRef<HTMLElement | null>(null);
  const heroInputRef = useRef<HTMLTextAreaElement | null>(null);
  const suppressFocusOpenRef = useRef<boolean>(false);
  const wasComposerOpenRef = useRef<boolean>(false);

  useEffect(() => {
    if (wasComposerOpenRef.current && !composerOpen) {
      const el = heroInputRef.current;
      if (el) {
        suppressFocusOpenRef.current = true;
        el.focus();
        const end = el.value.length;
        try {
          el.setSelectionRange(end, end);
        } catch {
          // Ignore selection errors in test environments
        }
      }
    }
    wasComposerOpenRef.current = composerOpen;
  }, [composerOpen]);

  useEffect(() => {
    if (!prefsOpen) return;

    const onDocumentClick = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        target &&
        !prefsRef.current?.contains(target) &&
        !gearRef.current?.contains(target)
      ) {
        setPrefsOpen(false);
      }
    };

    const onDocumentKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setPrefsOpen(false);
        gearRef.current?.focus();
      }
    };

    const onDocumentFocusIn = (e: FocusEvent) => {
      const target = e.target as Node | null;
      if (
        target &&
        !prefsRef.current?.contains(target) &&
        target !== gearRef.current
      ) {
        setPrefsOpen(false);
      }
    };

    document.addEventListener("click", onDocumentClick);
    document.addEventListener("keydown", onDocumentKeyDown);
    document.addEventListener("focusin", onDocumentFocusIn);

    return () => {
      document.removeEventListener("click", onDocumentClick);
      document.removeEventListener("keydown", onDocumentKeyDown);
      document.removeEventListener("focusin", onDocumentFocusIn);
    };
  }, [prefsOpen]);

  function togglePrefs() {
    setPrefsOpen((prev) => {
      const next = !prev;
      if (next) {
        requestAnimationFrame(() => {
          const checked =
            prefsRef.current?.querySelector<HTMLInputElement>("input:checked");
          checked?.focus();
        });
      }
      return next;
    });
  }

  function openComposerModal() {
    setPrefsOpen(false);
    setSubmitError(null);
    setComposerOpen(true);
  }

  const handleCloseComposer = useCallback(() => {
    suppressFocusOpenRef.current = true;
    setComposerOpen(false);
  }, []);

  const handleDraftChange = useCallback((draft: ComposerDraft) => {
    setTopic(draft.prompt);
    setAudience(draft.audience);
    setStyle(draft.style);
    setLanguage(draft.language);
  }, []);

  const handleLessonCreated = useCallback((created: ComposerCreatedLesson) => {
    if (isFixtureMode()) {
      recordFixtureLesson({
        id: created.lessonId,
        prompt: created.prompt,
        audience: created.audience,
        style: created.style,
        language: created.language,
      });
    }
  }, []);

  function handleHeroInputFocus() {
    if (suppressFocusOpenRef.current) {
      suppressFocusOpenRef.current = false;
      return;
    }
    openComposerModal();
  }

  function handleHeroInputClick() {
    suppressFocusOpenRef.current = false;
    openComposerModal();
  }

  async function submitDirectLesson() {
    if (submitting) return;
    setPrefsOpen(false);
    setSubmitError(null);

    const cleaned = topic
      .replace(/\p{Cc}/gu, (c) => (c === "\n" ? "\n" : ""))
      .trim();
    const resolvedPrompt = cleaned || EXAMPLE_CHIPS[0];

    setSubmitting(true);
    try {
      const res = await createLesson({
        prompt: resolvedPrompt,
        upload_ids: [],
        audience,
        style,
        language,
      });
      if (isFixtureMode()) {
        recordFixtureLesson({
          id: res.lesson_id,
          prompt: resolvedPrompt,
          audience,
          style,
          language,
        });
      }
      router.push(`/lesson/${encodeURIComponent(res.lesson_id)}`);
    } catch (err) {
      const message =
        err instanceof ApiClientError
          ? err.message
          : err instanceof Error
            ? err.message
            : "Could not start the lesson. Check your connection and try again.";
      setSubmitError(message);
    } finally {
      setSubmitting(false);
    }
  }

  function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    void submitDirectLesson();
  }

  function handleTextareaKeyDown(e: ReactKeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void submitDirectLesson();
    }
  }

  return (
    <section
      data-rub-surface=""
      data-prefs-open={prefsOpen ? "true" : "false"}
      className={`${styles.hero} ${styles.wrap}`}
    >
      <div>
        <h1 className={styles.heroHeading}>
          Learning doesn’t have to be <em>boring.</em>
        </h1>
        <p className={styles.bodycopy}>
          Bring any question, photo, PDF, or voice note. Wonderdive turns it
          into a narrated lesson that draws itself. Pause on a part and ask the
          voice guide why.
        </p>

        <form
          onSubmit={handleSubmit}
          aria-label="Start a lesson"
          className={styles.ask}
          noValidate
        >
          <div className={styles.composer}>
            <button
              ref={gearRef}
              type="button"
              className={styles.gear}
              aria-controls={prefsId}
              aria-expanded={prefsOpen}
              aria-label="Lesson settings"
              title="Lesson settings"
              onClick={togglePrefs}
            >
              ⚙︎
            </button>

            <section
              ref={prefsRef}
              id={prefsId}
              data-no-rub=""
              className={styles.settings}
              aria-label="Lesson settings"
              hidden={!prefsOpen}
            >
              <fieldset>
                <legend>Audience</legend>
                <div className={styles.choice}>
                  {AUDIENCE_CHOICES.map((item) => (
                    <label key={item.value}>
                      <input
                        type="radio"
                        name="landing-audience"
                        value={item.value}
                        checked={audience === item.value}
                        onChange={() => setAudience(item.value)}
                      />
                      <span>{item.label}</span>
                    </label>
                  ))}
                </div>
              </fieldset>

              <fieldset className={styles.stylesFieldset}>
                <legend>Visual style</legend>
                <div className={styles.styleList}>
                  {STYLE_CHOICES.map((item) => (
                    <label key={item.value}>
                      <input
                        type="radio"
                        name="landing-style"
                        value={item.value}
                        checked={style === item.value}
                        onChange={() => setStyle(item.value)}
                      />
                      <span>{item.label}</span>
                      {item.slower && <small>Slower</small>}
                    </label>
                  ))}
                </div>
              </fieldset>
            </section>

            <label className={styles.sr} htmlFor="question">
              What do you wonder about?
            </label>
            <textarea
              ref={heroInputRef}
              id="question"
              name="topic"
              rows={1}
              maxLength={2000}
              value={topic}
              aria-haspopup="dialog"
              aria-expanded={composerOpen}
              onFocus={handleHeroInputFocus}
              onClick={handleHeroInputClick}
              onChange={(e) => setTopic(e.target.value)}
              onKeyDown={handleTextareaKeyDown}
              placeholder="Ask about anything…"
            />
            <button type="submit" disabled={submitting} className={styles.go}>
              {submitting ? "Starting…" : "Start lesson"}
            </button>
          </div>

          {submitError && (
            <p role="alert" className={styles.error}>
              {submitError}
            </p>
          )}

          <LandingDemoCards />
        </form>
      </div>

      <ExplorerHeroArt />

      <Composer
        variant="modal"
        open={composerOpen}
        onClose={handleCloseComposer}
        onDraftChange={handleDraftChange}
        onLessonCreated={handleLessonCreated}
        initialTopic={topic}
        initialAudience={audience}
        initialStyle={style}
        initialLanguage={language}
      />
    </section>
  );
}
