"use client";

import { type FormEvent, useEffect, useRef, useState } from "react";
import {
  playCorrectSound,
  playSelectSound,
  playStrikeSound,
} from "@/components/hud/sfx";
import { LeaderboardPanel } from "@/components/leaderboard/LeaderboardPanel";
import {
  createAttemptId,
  gradeCheckpointAnswer,
  MAX_QUIZ_ANSWER_CHARS,
  reviewMissedQuizzes,
  sanitizeQuizAnswer,
} from "@/components/quiz/quiz-api";
import { getLesson, shareLesson } from "@/lib/api";
import { useFlags } from "@/lib/flags";
import {
  clearLessonMistakes,
  TIME_UP_ANSWER,
  useLessonMistakes,
  type LessonMistake,
} from "@/lib/mistakes-store";
import { usePlayerStore } from "@/lib/player-store";
import type { Checkpoint, PlayerInfo } from "@/lib/types";
import styles from "./LessonShell.module.css";

export interface EndScreenProps {
  lessonId: string;
  title: string;
  outro?: string | null;
  player?: PlayerInfo | null;
  playerBadge?: string | null;
  onReplay: () => void;
}

interface PracticeOutcome {
  correct: boolean;
  chosenAnswer: string;
  awardedPoints: number;
  feedback: string;
}

/**
 * End-of-lesson overlay shown when `status === "ended"`.
 * Reveals the leaderboard (hidden during the lesson by default), final score,
 * streak, mistakes recap ("Your mistakes (N)" with Rewatch + "Practice them again",
 * or "Perfect run" when zero mistakes), share link, and replay action.
 */
export function EndScreen({
  lessonId,
  title,
  outro = null,
  player = null,
  playerBadge = null,
  onReplay,
}: EndScreenProps) {
  const { flags } = useFlags();
  const points = usePlayerStore((s) => s.points);
  const streak = usePlayerStore((s) => s.streak);
  const seek = usePlayerStore((s) => s.seek);
  const play = usePlayerStore((s) => s.play);
  const setProgress = usePlayerStore((s) => s.setProgress);
  const awardPoints = usePlayerStore((s) => s.awardPoints);

  const { mistakes, strikes } = useLessonMistakes(lessonId);

  const [checkpointsById, setCheckpointsById] = useState<
    Record<string, Checkpoint>
  >({});
  const [aiExplanationsByQuizId, setAiExplanationsByQuizId] = useState<
    Record<string, string>
  >({});
  const [sharing, setSharing] = useState(false);
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [shareError, setShareError] = useState<string | null>(null);

  // "Practice them again" state (re-asks only the missed questions)
  const [practiceQueue, setPracticeQueue] = useState<LessonMistake[] | null>(
    null
  );
  const [practiceIdx, setPracticeIdx] = useState(0);
  const [practiceShortInput, setPracticeShortInput] = useState("");
  const [practiceSubmitting, setPracticeSubmitting] = useState(false);
  const [practiceOutcome, setPracticeOutcome] =
    useState<PracticeOutcome | null>(null);
  const [practiceCorrectCount, setPracticeCorrectCount] = useState(0);
  const [practiceFinished, setPracticeFinished] = useState(false);

  const awardedPracticeIdsRef = useRef<Set<string>>(new Set());
  const practiceOpenedAtRef = useRef<number>(Date.now());
  const reviewRequestRef = useRef<{
    signature: string;
    promise: Promise<Record<string, string>>;
  } | null>(null);

  const mistakesSignature = mistakes
    .map((m) => `${m.quizId}:${m.chosenAnswer}`)
    .join("|");

  // Call `POST /v1/quiz/review` strictly once per EndScreen mistake set
  // (reusing the same in-flight promise across React 19 StrictMode double-mounts);
  // on failure, keep showing the stored one-line `m.why`.
  useEffect(() => {
    if (mistakes.length === 0 || !mistakesSignature) return;

    if (
      !reviewRequestRef.current ||
      reviewRequestRef.current.signature !== mistakesSignature
    ) {
      reviewRequestRef.current = {
        signature: mistakesSignature,
        promise: reviewMissedQuizzes(mistakes),
      };
    }

    let cancelled = false;
    void reviewRequestRef.current.promise
      .then((explanations) => {
        if (cancelled) return;
        setAiExplanationsByQuizId((prev) => ({ ...prev, ...explanations }));
      })
      .catch(() => {
        // Graceful fallback: each card continues showing its stored one-line `m.why`
      });
    return () => {
      cancelled = true;
    };
  }, [mistakes, mistakesSignature]);

  useEffect(() => {
    if (mistakes.length === 0) return;
    let active = true;
    void getLesson(lessonId)
      .then((loaded) => {
        if (!active) return;
        const map: Record<string, Checkpoint> = {};
        for (const cp of loaded.checkpoints) {
          map[cp.quiz_id] = cp;
        }
        setCheckpointsById(map);
      })
      .catch(() => {
        // Mistake entries carry their own options/kind fallback
      });
    return () => {
      active = false;
    };
  }, [lessonId, mistakes.length]);

  async function handleShare() {
    if (sharing) return;
    setSharing(true);
    setShareError(null);
    try {
      const res = await shareLesson(lessonId, { visibility: "unlisted" });
      const origin =
        typeof window !== "undefined" && window.location?.origin
          ? window.location.origin
          : "http://localhost:3000";
      const fullUrl =
        res.url &&
        (res.url.startsWith("http://") || res.url.startsWith("https://"))
          ? res.url
          : `${origin}/play/${encodeURIComponent(res.slug)}`;
      setShareUrl(fullUrl);
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(fullUrl);
          setCopied(true);
          setTimeout(() => setCopied(false), 2500);
        } catch {
          setCopied(false);
        }
      }
    } catch (err) {
      setShareError(
        err instanceof Error ? err.message : "Could not generate share link."
      );
    } finally {
      setSharing(false);
    }
  }

  function handleReplayClick() {
    clearLessonMistakes(lessonId);
    onReplay();
  }

  function handleRewatchMistake(mistake: LessonMistake) {
    const sceneIdx = mistake.replay?.scene_idx ?? 0;
    const segIdx = mistake.replay?.segment_idx ?? sceneIdx;
    const t = mistake.replay?.t ?? 0;
    setProgress({ sceneIndex: sceneIdx });
    // Seek first so Player enters the exact target segment without clearing passedQuizIds
    seek(t, segIdx);
    if (usePlayerStore.getState().status !== "playing") {
      play();
    }
  }

  function startPracticeRound() {
    if (mistakes.length === 0) return;
    setPracticeQueue([...mistakes]);
    setPracticeIdx(0);
    setPracticeShortInput("");
    setPracticeOutcome(null);
    setPracticeCorrectCount(0);
    setPracticeFinished(false);
    practiceOpenedAtRef.current = Date.now();
  }

  function closePracticeRound() {
    setPracticeQueue(null);
    setPracticeOutcome(null);
    setPracticeFinished(false);
    setPracticeShortInput("");
  }

  async function submitPracticeAttempt(rawAnswer: string) {
    if (!practiceQueue || practiceSubmitting || practiceOutcome) return;
    const current = practiceQueue[practiceIdx];
    if (!current) return;

    const cleaned = sanitizeQuizAnswer(rawAnswer);
    if (!cleaned) return;

    playSelectSound();
    setPracticeSubmitting(true);
    const elapsedMs = Math.max(
      0,
      Math.round(Date.now() - practiceOpenedAtRef.current)
    );

    try {
      const graded = await gradeCheckpointAnswer(current.quizId, {
        answer: cleaned,
        ms: elapsedMs,
        attemptId: createAttemptId(current.quizId),
      });

      if (graded.correct) {
        // Award points ONLY if the API allows a later correct attempt (`points_delta > 0`)
        // and this practice question has not already awarded XP locally.
        const apiDelta = Math.max(0, graded.points_delta ?? 0);
        const canAward =
          apiDelta > 0 && !awardedPracticeIdsRef.current.has(current.quizId);
        const awarded = canAward ? apiDelta : 0;
        if (awarded > 0) {
          awardedPracticeIdsRef.current.add(current.quizId);
          awardPoints(awarded);
        }
        playCorrectSound(1);
        setPracticeCorrectCount((c) => c + 1);
        setPracticeOutcome({
          correct: true,
          chosenAnswer: cleaned,
          awardedPoints: awarded,
          feedback: graded.feedback,
        });
      } else {
        playStrikeSound();
        setPracticeOutcome({
          correct: false,
          chosenAnswer: cleaned,
          awardedPoints: 0,
          feedback: current.why,
        });
      }
    } catch {
      playStrikeSound();
      setPracticeOutcome({
        correct: false,
        chosenAnswer: cleaned,
        awardedPoints: 0,
        feedback: current.why,
      });
    } finally {
      setPracticeSubmitting(false);
    }
  }

  function advancePracticeItem() {
    if (!practiceQueue) return;
    if (practiceIdx + 1 >= practiceQueue.length) {
      setPracticeFinished(true);
      setPracticeOutcome(null);
      return;
    }
    setPracticeIdx((i) => i + 1);
    setPracticeOutcome(null);
    setPracticeShortInput("");
    practiceOpenedAtRef.current = Date.now();
  }

  function handlePracticeShortSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    void submitPracticeAttempt(practiceShortInput);
  }

  const activePracticeItem =
    practiceQueue && !practiceFinished ? practiceQueue[practiceIdx] : null;
  const activePracticeCheckpoint = activePracticeItem
    ? checkpointsById[activePracticeItem.quizId]
    : undefined;
  const practiceOptions =
    activePracticeItem?.options ?? activePracticeCheckpoint?.options ?? [];
  const isPracticeShortAnswer =
    (activePracticeItem?.kind ?? activePracticeCheckpoint?.kind) ===
      "short_answer" || practiceOptions.length === 0;

  return (
    <div
      data-testid="end-screen"
      data-player-ui="true"
      onClick={(e) => e.stopPropagation()}
      onPointerMove={(e) => e.stopPropagation()}
      className={`fixed inset-x-2.5 bottom-[calc(4.75rem+env(safe-area-inset-bottom,0px))] top-[6.75rem] z-40 flex items-start justify-center overflow-y-auto rounded-xl bg-fg-paper/95 p-3 text-fg-ink backdrop-blur-sm sm:p-4 lg:absolute lg:inset-0 lg:items-center ${styles.slimScroll}`}
    >
      <div className="fg-tape-card my-auto grid w-full max-w-4xl gap-3.5 rounded-xl border border-fg-line bg-fg-sheet p-3.5 shadow-[4px_6px_0_rgba(36,86,66,0.10)] sm:gap-4 sm:p-5 md:grid-cols-[minmax(0,1.35fr)_minmax(230px,285px)]">
        {/* Left: Score, Streak, Mistakes Recap / Practice Round / Perfect Run, Share, Replay */}
        <div className="flex min-w-0 flex-col justify-between gap-3">
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1 rounded-[4px] border border-fg-forest/25 bg-[#f2cf83]/90 px-3 py-0.5 font-label text-[11px] font-bold uppercase tracking-wider text-fg-forest">
                ★ Lesson Complete
              </span>
              {playerBadge && (
                <span className="rounded-md border border-[#9fb9a9] bg-[#e6f0e5] px-2.5 py-0.5 font-label text-[11px] font-semibold text-fg-forest">
                  {playerBadge}
                </span>
              )}
            </div>

            <h2 className="font-heading text-lg font-bold tracking-tight text-fg-ink sm:text-2xl">
              {title}
            </h2>

            <p className="text-xs leading-relaxed text-fg-muted sm:text-sm">
              {outro || "You explored every scale from macro to molecular."}
            </p>

            {/* Score + Streak (+ Strikes when > 0) summary */}
            <div
              className={`grid gap-2 pt-0.5 ${
                strikes > 0 ? "grid-cols-3" : "grid-cols-2"
              }`}
            >
              <div
                data-testid="end-screen-score"
                className="rounded-lg border border-[#c6c9b8] bg-[#faf7eb] p-2.5"
              >
                <span className="block font-label text-[10px] font-semibold uppercase tracking-wider text-fg-muted">
                  Score
                </span>
                <strong className="mt-0.5 block font-heading text-base font-bold tabular-nums text-fg-forest sm:text-2xl">
                  ★ {points} XP
                </strong>
              </div>

              <div
                data-testid="end-screen-streak"
                className="rounded-lg border border-[#c6c9b8] bg-[#faf7eb] p-2.5"
              >
                <span className="block font-label text-[10px] font-semibold uppercase tracking-wider text-fg-muted">
                  Streak
                </span>
                <strong className="mt-0.5 block font-heading text-base font-bold tabular-nums text-fg-russet sm:text-2xl">
                  🔥 {streak}
                </strong>
              </div>

              {strikes > 0 && (
                <div
                  data-testid="end-screen-strikes"
                  className="rounded-lg border border-fg-russet/40 bg-fg-russet/8 p-2.5"
                >
                  <span className="block font-label text-[10px] font-semibold uppercase tracking-wider text-fg-russet">
                    Strikes
                  </span>
                  <strong className="mt-0.5 block font-heading text-base font-bold tabular-nums text-fg-russet sm:text-2xl">
                    ✗ {strikes}
                  </strong>
                </div>
              )}
            </div>

            {/* Mistakes Recap, Practice Round, or Perfect Run */}
            {mistakes.length === 0 ? (
              <div
                data-testid="end-screen-perfect-run"
                className="rounded-lg border border-fg-forest/35 bg-[#e6f0e5]/80 px-3 py-2 text-xs font-semibold text-fg-forest sm:text-sm"
              >
                ✓ Perfect run — zero mistakes on this lesson.
              </div>
            ) : practiceQueue ? (
              <div
                data-testid="end-screen-practice-round"
                className="space-y-2.5 rounded-lg border border-fg-forest/40 bg-fg-paper/85 p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-label text-[11px] font-bold uppercase tracking-wider text-fg-forest">
                    {practiceFinished
                      ? "Practice Complete"
                      : `Practice · ${practiceIdx + 1} of ${practiceQueue.length}`}
                  </span>
                  <button
                    type="button"
                    data-testid="practice-back-btn"
                    onClick={closePracticeRound}
                    className="inline-flex min-h-[44px] items-center px-1 font-label text-[11px] font-semibold text-fg-muted underline-offset-2 hover:text-fg-forest hover:underline lg:min-h-0"
                  >
                    ← Back to mistakes
                  </button>
                </div>

                {practiceFinished ? (
                  <div
                    data-testid="practice-summary"
                    className="space-y-2 text-xs text-fg-ink sm:text-sm"
                  >
                    <p className="font-semibold text-fg-forest">
                      ✓ Answered {practiceCorrectCount} of{" "}
                      {practiceQueue.length} missed{" "}
                      {practiceQueue.length === 1 ? "question" : "questions"}{" "}
                      correctly.
                    </p>
                    <button
                      type="button"
                      data-testid="practice-done-btn"
                      onClick={closePracticeRound}
                      className="btn-console min-h-[44px] px-3.5 py-1.5 text-xs lg:min-h-[36px]"
                    >
                      View recap
                    </button>
                  </div>
                ) : activePracticeItem ? (
                  <div className="space-y-2.5">
                    <p
                      data-testid="practice-question"
                      className="font-heading text-sm font-bold leading-snug text-fg-ink sm:text-base"
                    >
                      {activePracticeItem.question}
                    </p>

                    {!practiceOutcome ? (
                      !isPracticeShortAnswer ? (
                        <div className="grid gap-1.5 sm:grid-cols-2">
                          {practiceOptions.map((opt, idx) => (
                            <button
                              key={opt}
                              type="button"
                              data-testid={`practice-option-${idx}`}
                              disabled={practiceSubmitting}
                              onClick={() => void submitPracticeAttempt(opt)}
                              className="flex min-h-[44px] items-center gap-2 rounded-lg border border-[#b7baaa] bg-fg-sheet px-3 py-1.5 text-left text-xs font-semibold text-fg-ink transition-colors hover:border-fg-forest hover:bg-fg-ochre/25 hover:text-fg-forest disabled:opacity-50 lg:min-h-[38px]"
                            >
                              <kbd className="shrink-0 text-[10px] font-bold">
                                {idx + 1}
                              </kbd>
                              <span className="flex-1">{opt}</span>
                            </button>
                          ))}
                        </div>
                      ) : (
                        <form
                          onSubmit={handlePracticeShortSubmit}
                          className="flex flex-col gap-2 sm:flex-row"
                        >
                          <input
                            type="text"
                            data-testid="practice-short-input"
                            aria-label="Practice answer"
                            value={practiceShortInput}
                            maxLength={MAX_QUIZ_ANSWER_CHARS}
                            disabled={practiceSubmitting}
                            onChange={(e) =>
                              setPracticeShortInput(
                                e.target.value.slice(0, MAX_QUIZ_ANSWER_CHARS)
                              )
                            }
                            placeholder="Type your answer…"
                            className="min-h-[44px] flex-1 rounded-lg border border-[#b7baaa] bg-fg-sheet px-3 py-1.5 text-base text-fg-ink focus:border-fg-forest focus:outline-none sm:text-xs lg:min-h-[38px]"
                          />
                          <button
                            type="submit"
                            data-testid="practice-submit-btn"
                            disabled={
                              practiceSubmitting ||
                              practiceShortInput.trim().length === 0
                            }
                            className="btn-arcade min-h-[44px] px-4 py-1.5 text-xs lg:min-h-[38px]"
                          >
                            {practiceSubmitting ? "Checking…" : "Check →"}
                          </button>
                        </form>
                      )
                    ) : (
                      <div
                        data-testid="practice-feedback"
                        className={`space-y-1.5 rounded-lg border p-2.5 text-xs ${
                          practiceOutcome.correct
                            ? "border-fg-forest/40 bg-[#e6f0e5]/75 text-fg-ink"
                            : "border-fg-russet/45 bg-fg-russet/10 text-fg-ink"
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 font-semibold">
                          <span
                            className={
                              practiceOutcome.correct
                                ? "text-fg-forest"
                                : "text-fg-russet"
                            }
                          >
                            {practiceOutcome.correct
                              ? `✓ Right: ${activePracticeItem.rightAnswer}`
                              : `✗ Right answer: ${activePracticeItem.rightAnswer} ✓`}
                          </span>
                          {practiceOutcome.awardedPoints > 0 && (
                            <span
                              data-testid="practice-points-awarded"
                              className="rounded bg-fg-ochre px-2 py-0.5 font-label text-[11px] font-bold text-fg-forest"
                            >
                              +{practiceOutcome.awardedPoints} XP
                            </span>
                          )}
                        </div>
                        <p className="text-fg-muted">
                          {practiceOutcome.feedback}
                        </p>
                        <button
                          type="button"
                          data-testid="practice-next-btn"
                          onClick={advancePracticeItem}
                          className="btn-arcade mt-1 min-h-[44px] px-3.5 py-1 text-xs lg:min-h-[36px]"
                        >
                          {practiceIdx + 1 >= practiceQueue.length
                            ? "Finish practice →"
                            : "Next missed question →"}
                        </button>
                      </div>
                    )}
                  </div>
                ) : null}
              </div>
            ) : (
              <section
                data-testid="end-screen-mistakes"
                aria-label={`Your mistakes (${mistakes.length})`}
                className="space-y-2 rounded-lg border border-fg-line/85 bg-[#faf7eb] p-2.5 sm:p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3
                    data-testid="end-screen-mistakes-heading"
                    className="font-heading text-sm font-bold text-fg-ink sm:text-base"
                  >
                    Your mistakes ({mistakes.length})
                  </h3>

                  <button
                    type="button"
                    data-testid="end-screen-practice-btn"
                    onClick={startPracticeRound}
                    className="btn-console min-h-[44px] px-3 py-1.5 text-xs lg:min-h-[34px]"
                  >
                    🎯 Practice them again
                  </button>
                </div>

                <div
                  className={`max-h-[220px] space-y-2 overflow-y-auto pr-1 lg:max-h-[200px] ${styles.slimScroll}`}
                >
                  {mistakes.map((m) => (
                    <article
                      key={m.quizId}
                      data-testid={`mistake-card-${m.quizId}`}
                      className="rounded-lg border border-[#d6d3c2] bg-fg-sheet p-2.5 text-xs"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <span className="font-label text-[10px] font-semibold uppercase tracking-wider text-fg-muted">
                            {m.chapterTitle}
                          </span>
                          <p
                            data-testid={`mistake-question-${m.quizId}`}
                            className="mt-0.5 font-semibold leading-snug text-fg-ink"
                          >
                            {m.question}
                          </p>
                        </div>

                        <button
                          type="button"
                          data-testid={`mistake-rewatch-${m.quizId}`}
                          onClick={() => handleRewatchMistake(m)}
                          className="btn-console min-h-[44px] shrink-0 px-3 py-1.5 text-[11px] lg:min-h-0 lg:px-2.5 lg:py-1"
                        >
                          ↺ Rewatch
                        </button>
                      </div>

                      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 font-medium">
                        <span
                          data-testid={`mistake-your-answer-${m.quizId}`}
                          className="text-fg-russet"
                        >
                          Your answer:{" "}
                          <strong>
                            {m.chosenAnswer === TIME_UP_ANSWER
                              ? "time up"
                              : m.chosenAnswer}
                          </strong>{" "}
                          ✗
                        </span>
                        <span
                          data-testid={`mistake-right-answer-${m.quizId}`}
                          className="text-fg-forest"
                        >
                          Right answer: <strong>{m.rightAnswer}</strong> ✓
                        </span>
                      </div>

                      <p
                        data-testid={`mistake-why-${m.quizId}`}
                        className="mt-1 leading-relaxed text-fg-muted"
                      >
                        {aiExplanationsByQuizId[m.quizId] || m.why}
                      </p>
                    </article>
                  ))}
                </div>
              </section>
            )}
          </div>

          {/* Actions: Replay + Share */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-testid="end-screen-replay"
                onClick={handleReplayClick}
                className="btn-arcade min-h-[44px] px-5 py-2 text-xs sm:text-sm"
              >
                ↺ Replay Lesson
              </button>

              {flags.FLAG_SHARE && (
                <button
                  type="button"
                  data-testid="end-screen-share"
                  disabled={sharing}
                  onClick={() => void handleShare()}
                  className="btn-console min-h-[44px] px-4 py-2 text-xs sm:text-sm"
                >
                  {sharing
                    ? "Sharing…"
                    : copied
                      ? "✓ Link Copied"
                      : "🔗 Share Lesson"}
                </button>
              )}
            </div>

            {shareUrl && (
              <p
                data-testid="end-screen-share-url"
                className="truncate rounded-lg border border-[#c6c9b8] bg-fg-paper px-2.5 py-1.5 font-label text-[11px] font-semibold text-fg-forest"
              >
                {shareUrl}
              </p>
            )}
            {shareError && (
              <p role="alert" className="text-xs font-medium text-fg-russet">
                {shareError}
              </p>
            )}
          </div>
        </div>

        {/* Right: Live Leaderboard (revealed at the end) */}
        {flags.FLAG_LEADERBOARD && (
          <div
            data-testid="end-screen-leaderboard"
            className={`max-h-[360px] overflow-y-auto ${styles.slimScroll}`}
          >
            <LeaderboardPanel
              lessonId={lessonId}
              currentPlayer={player}
              maxVisible={5}
              className="border-[#c6c9b8] bg-[#faf7eb] p-3 shadow-none"
            />
          </div>
        )}
      </div>
    </div>
  );
}

export default EndScreen;
