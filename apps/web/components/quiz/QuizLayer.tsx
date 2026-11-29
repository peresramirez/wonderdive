"use client";

import {
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  playClockTickSound,
  playCorrectSound,
  playSelectSound,
  playStrikeSound,
} from "@/components/hud/sfx";
import { getLesson } from "@/lib/api";
import {
  markCheckpointAnswered,
  recordLessonMistake,
  TIME_UP_ANSWER,
  useLessonMistakes,
  type MistakeReplayCoords,
} from "@/lib/mistakes-store";
import { usePlayerStore, type ExitQuizResult } from "@/lib/player-store";
import type { Checkpoint, LessonResponse } from "@/lib/types";
import {
  createAttemptId,
  gradeCheckpointAnswer,
  MAX_QUIZ_ANSWER_CHARS,
  resolveCheckpointOutcomeDetails,
  sanitizeQuizAnswer,
} from "./quiz-api";

export const QUIZ_TIMER_DURATION_MS = 10_000;
export const QUIZ_URGENT_THRESHOLD_MS = 3_000;
export const QUIZ_MISS_HOLD_MS = 2_000;

export interface QuizLayerProps {
  lessonId?: string;
  className?: string;
  /** Countdown duration in ms (defaults to 10_000 = 10 s). */
  timerDurationMs?: number;
  /** Duration in ms to show right answer + why on miss before continuing (defaults to 2_000 = ~2 s). */
  missHoldMs?: number;
}

interface MissFeedbackState {
  quizId: string;
  reason: "wrong" | "timeout";
  chosenAnswer: string;
  rightAnswer: string;
  why: string;
  chapterTitle: string;
  replay: MistakeReplayCoords;
}

interface CelebrationBurst {
  quizId: string;
  pointsDelta: number;
  streak: number;
  feedback: string;
}

const FALLBACK_CHECKPOINT: Checkpoint = {
  quiz_id: "quiz-heart-1",
  after_scene: 2,
  after_segment: 2,
  about_scene: 1,
  kind: "multiple_choice",
  question:
    "Earlier inside the heart, we traced freshly oxygenated blood returning from the lungs via the pulmonary veins. Which chamber receives it first?",
  options: [
    "Left atrium",
    "Right atrium",
    "Right ventricle",
    "Superior vena cava",
  ],
  points: 10,
  replay: {
    scene_idx: 1,
    segment_idx: 1,
    t: 7.5,
  },
};

const RING_RADIUS = 14;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

/**
 * Locates the 16:9 vector stage container in `Player` so checkpoints, strike
 * feedback, and XP bursts mount directly over the stage without scrolling.
 */
function findStageHostElement(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  return (
    document.querySelector<HTMLElement>('[data-testid="player-stage"]') ??
    document.querySelector<HTMLElement>(".stage-screen") ??
    document.querySelector<HTMLElement>(
      '[data-stub="Player"] > div:first-child'
    )
  );
}

function hasDedicatedHudElement(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(document.querySelector('[data-stub="Hud"]'));
}

export function QuizLayer({
  lessonId = "heart",
  className = "",
  timerDurationMs = QUIZ_TIMER_DURATION_MS,
  missHoldMs = QUIZ_MISS_HOLD_MS,
}: QuizLayerProps) {
  const status = usePlayerStore((s) => s.status);
  const activeQuizId = usePlayerStore((s) => s.activeQuizId);
  const segmentIndex = usePlayerStore((s) => s.segmentIndex);
  const sceneIndex = usePlayerStore((s) => s.sceneIndex);
  const exitQuiz = usePlayerStore((s) => s.exitQuiz);
  const setProgress = usePlayerStore((s) => s.setProgress);
  const setPointsAndStreak = usePlayerStore((s) => s.setPointsAndStreak);
  const events = usePlayerStore((s) => s.events);

  const { strikes, answeredQuizIds } = useLessonMistakes(lessonId);

  const [mounted, setMounted] = useState(false);
  const [isCompactViewport, setIsCompactViewport] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    return window.innerWidth > 0 && window.innerWidth < 1024;
  });
  const [lesson, setLesson] = useState<LessonResponse | null>(null);
  const [shortAnswer, setShortAnswer] = useState("");
  const [preferTextMode, setPreferTextMode] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [selectedOption, setSelectedOption] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [missFeedback, setMissFeedback] = useState<MissFeedbackState | null>(
    null
  );
  const [celebration, setCelebration] = useState<CelebrationBurst | null>(null);
  const [remainingMs, setRemainingMs] = useState<number>(timerDurationMs);
  const [quizSessionSeq, setQuizSessionSeq] = useState<number>(0);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const firstOptionRef = useRef<HTMLButtonElement | null>(null);
  const shortAnswerInputRef = useRef<HTMLInputElement | null>(null);

  const openedAtRef = useRef<number>(Date.now());
  const attemptIdRef = useRef<string>(createAttemptId("quiz-heart-1"));
  const activeRoundQuizIdRef = useRef<string | null>(null);
  const answeredInRoundRef = useRef<boolean>(false);
  const missContinueTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );

  useEffect(() => {
    setMounted(true);
    const syncViewport = () => {
      if (typeof window !== "undefined") {
        setIsCompactViewport(window.innerWidth > 0 && window.innerWidth < 1024);
      }
    };
    syncViewport();
    if (typeof window !== "undefined") {
      window.addEventListener("resize", syncViewport);
    }
    return () => {
      if (typeof window !== "undefined") {
        window.removeEventListener("resize", syncViewport);
      }
      if (missContinueTimerRef.current) {
        clearTimeout(missContinueTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    let active = true;
    void getLesson(lessonId)
      .then((loaded) => {
        if (!active) return;
        setLesson(loaded);
      })
      .catch(() => {
        // Keep fallback checkpoint available if fetch fails
      });
    return () => {
      active = false;
    };
  }, [lessonId]);

  const checkpoints = useMemo(
    () => lesson?.checkpoints ?? [],
    [lesson?.checkpoints]
  );

  const resolveActiveCheckpoint = useCallback((): Checkpoint => {
    if (checkpoints.length === 0) return FALLBACK_CHECKPOINT;
    if (activeQuizId) {
      const byId = checkpoints.find((c) => c.quiz_id === activeQuizId);
      if (byId) return byId;
    }
    const bySegment = checkpoints.find(
      (c) =>
        c.after_segment === segmentIndex &&
        !answeredQuizIds.includes(c.quiz_id)
    );
    if (bySegment) return bySegment;
    const byScene = checkpoints.find(
      (c) =>
        c.after_scene === sceneIndex && !answeredQuizIds.includes(c.quiz_id)
    );
    if (byScene) return byScene;
    const nextUnanswered = checkpoints.find(
      (c) => !answeredQuizIds.includes(c.quiz_id)
    );
    return nextUnanswered ?? checkpoints[0] ?? FALLBACK_CHECKPOINT;
  }, [activeQuizId, answeredQuizIds, checkpoints, sceneIndex, segmentIndex]);

  const checkpoint = resolveActiveCheckpoint();

  const isShortAnswerMode =
    checkpoint.kind === "short_answer" ||
    checkpoint.options.length === 0 ||
    preferTextMode;

  const clearMissContinueTimer = useCallback(() => {
    if (missContinueTimerRef.current) {
      clearTimeout(missContinueTimerRef.current);
      missContinueTimerRef.current = null;
    }
  }, []);

  const startQuizRoundIfNeeded = useCallback(
    (targetQuizId: string) => {
      if (activeRoundQuizIdRef.current === targetQuizId) {
        return;
      }
      activeRoundQuizIdRef.current = targetQuizId;
      clearMissContinueTimer();
      answeredInRoundRef.current = false;
      openedAtRef.current = Date.now();
      attemptIdRef.current = createAttemptId(targetQuizId);
      setMissFeedback(null);
      setCelebration(null);
      setErrorMessage(null);
      setSelectedOption(null);
      setShortAnswer("");
      setPreferTextMode(false);
      setSubmitting(false);
      setRemainingMs(timerDurationMs);
      setQuizSessionSeq((n) => n + 1);
    },
    [clearMissContinueTimer, timerDurationMs]
  );

  // Arm fresh 10 s timer when entering a new checkpoint (ignoring 60fps duplicate RAF emissions)
  useEffect(() => {
    const offEnter = events.on("enterQuiz", ({ quizId }) => {
      startQuizRoundIfNeeded(quizId ?? checkpoint.quiz_id);
    });
    return offEnter;
  }, [checkpoint.quiz_id, events, startQuizRoundIfNeeded]);

  // Initialize cleanly if `status` transitions directly into `"quiz"`, and clean up on exit
  useEffect(() => {
    if (status === "quiz") {
      startQuizRoundIfNeeded(activeQuizId ?? checkpoint.quiz_id);
    } else {
      activeRoundQuizIdRef.current = null;
      answeredInRoundRef.current = false;
      clearMissContinueTimer();
      setMissFeedback(null);
    }
  }, [
    activeQuizId,
    checkpoint.quiz_id,
    clearMissContinueTimer,
    startQuizRoundIfNeeded,
    status,
  ]);

  const finalizeContinueAfterMiss = useCallback(
    (quizId: string) => {
      clearMissContinueTimer();
      activeRoundQuizIdRef.current = null;
      setMissFeedback(null);
      exitQuiz({
        correct: false,
        pointsDelta: 0,
        quizId,
      } as ExitQuizResult);
    },
    [clearMissContinueTimer, exitQuiz]
  );

  const handleRewatchFromMiss = useCallback(
    (feedbackState: MissFeedbackState) => {
      clearMissContinueTimer();
      activeRoundQuizIdRef.current = null;
      setMissFeedback(null);
      const replayScene =
        lesson?.scenes.find((s) => s.idx === feedbackState.replay.scene_idx) ??
        lesson?.scenes[feedbackState.replay.scene_idx] ??
        null;
      setProgress({
        sceneIndex: feedbackState.replay.scene_idx,
        ...(replayScene?.scale ? { scaleLabel: replayScene.scale } : {}),
      });
      exitQuiz({
        correct: false,
        pointsDelta: 0,
        replayTime: feedbackState.replay.t,
        replaySegmentIndex:
          feedbackState.replay.segment_idx ?? feedbackState.replay.scene_idx,
        quizId: feedbackState.quizId,
      } as ExitQuizResult);
    },
    [clearMissContinueTimer, exitQuiz, lesson?.scenes, setProgress]
  );

  const triggerMissAndScheduleContinue = useCallback(
    (params: {
      reason: "wrong" | "timeout";
      chosenAnswer: string;
      gradedFeedback?: string | null;
      gradedReplay?: MistakeReplayCoords | null;
    }) => {
      answeredInRoundRef.current = true;
      playStrikeSound();

      const details = resolveCheckpointOutcomeDetails({
        checkpoint,
        lesson,
        graded: params.gradedFeedback
          ? {
              quiz_id: checkpoint.quiz_id,
              correct: false,
              feedback: params.gradedFeedback,
              points_delta: 0,
              streak: 0,
              replay: params.gradedReplay ?? null,
            }
          : null,
        chosenAnswer: params.chosenAnswer,
      });

      recordLessonMistake(lessonId, {
        quizId: checkpoint.quiz_id,
        question: checkpoint.question,
        chosenAnswer: params.chosenAnswer,
        rightAnswer: details.rightAnswer,
        why: details.why,
        chapterTitle: details.chapterTitle,
        replay: details.replay,
        kind: checkpoint.kind,
        options: checkpoint.options,
        points: checkpoint.points,
      });

      // Reset streak immediately (0 points delta) so HUD reflects the strike & 0 streak right away
      const currentPoints = usePlayerStore.getState().points;
      setPointsAndStreak(currentPoints, 0);
      setSelectedOption(null);

      const nextMiss: MissFeedbackState = {
        quizId: checkpoint.quiz_id,
        reason: params.reason,
        chosenAnswer: params.chosenAnswer,
        rightAnswer: details.rightAnswer,
        why: details.why,
        chapterTitle: details.chapterTitle,
        replay: details.replay,
      };
      setMissFeedback(nextMiss);

      clearMissContinueTimer();
      missContinueTimerRef.current = setTimeout(() => {
        missContinueTimerRef.current = null;
        finalizeContinueAfterMiss(checkpoint.quiz_id);
      }, missHoldMs);
    },
    [
      checkpoint,
      clearMissContinueTimer,
      finalizeContinueAfterMiss,
      lesson,
      lessonId,
      missHoldMs,
      setPointsAndStreak,
    ]
  );

  // 10 s countdown + soft Web Audio clock tick (1/s normally, faster/brighter in last 3 s, stops on answer)
  useEffect(() => {
    if (
      status !== "quiz" ||
      submitting ||
      missFeedback !== null ||
      answeredInRoundRef.current
    ) {
      return undefined;
    }

    const roundStartMs = Date.now();
    openedAtRef.current = roundStartMs;
    setRemainingMs(timerDurationMs);

    // Tick immediately on open (soft clock tick, never a chime)
    playClockTickSound({
      urgent: timerDurationMs <= QUIZ_URGENT_THRESHOLD_MS,
    });

    let tickTimeout: ReturnType<typeof setTimeout> | null = null;
    const scheduleNextClockTick = () => {
      if (answeredInRoundRef.current) return;
      const elapsed = Date.now() - roundStartMs;
      const left = timerDurationMs - elapsed;
      if (left <= 0) return;

      // Normal (> 3 s left): 1 tick/s; Urgent (last 3 s): 2 ticks/s (every 500 ms) & brighter
      const nextDelay = left <= QUIZ_URGENT_THRESHOLD_MS ? 500 : 1000;
      if (left - nextDelay <= 25) {
        return;
      }
      tickTimeout = setTimeout(() => {
        if (answeredInRoundRef.current) return;
        const nowLeft = timerDurationMs - (Date.now() - roundStartMs);
        if (nowLeft <= 0) return;
        playClockTickSound({
          urgent: nowLeft <= QUIZ_URGENT_THRESHOLD_MS,
        });
        scheduleNextClockTick();
      }, nextDelay);
    };
    scheduleNextClockTick();

    const countdownInterval = setInterval(() => {
      if (answeredInRoundRef.current) {
        clearInterval(countdownInterval);
        return;
      }
      const elapsed = Date.now() - roundStartMs;
      const left = Math.max(0, timerDurationMs - elapsed);
      setRemainingMs(left);
      if (left <= 0) {
        clearInterval(countdownInterval);
        if (tickTimeout) {
          clearTimeout(tickTimeout);
          tickTimeout = null;
        }
        triggerMissAndScheduleContinue({
          reason: "timeout",
          chosenAnswer: TIME_UP_ANSWER,
        });
      }
    }, 100);

    return () => {
      clearInterval(countdownInterval);
      if (tickTimeout) {
        clearTimeout(tickTimeout);
      }
    };
  }, [
    checkpoint.quiz_id,
    missFeedback,
    quizSessionSeq,
    status,
    submitting,
    timerDurationMs,
    triggerMissAndScheduleContinue,
  ]);

  // Move focus directly into the checkpoint overlay when opened or mode-switched
  useEffect(() => {
    if (!mounted || status !== "quiz" || missFeedback !== null) return;
    if (isShortAnswerMode && shortAnswerInputRef.current) {
      shortAnswerInputRef.current.focus({ preventScroll: true });
    } else if (!isShortAnswerMode && firstOptionRef.current) {
      firstOptionRef.current.focus({ preventScroll: true });
    } else {
      dialogRef.current?.focus({ preventScroll: true });
    }
  }, [checkpoint.quiz_id, isShortAnswerMode, missFeedback, mounted, status]);

  // `Esc` must NEVER skip or dismiss an active Boss Checkpoint
  useEffect(() => {
    if (status !== "quiz") return;
    function blockEscape(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
      }
    }
    window.addEventListener("keydown", blockEscape, true);
    return () => window.removeEventListener("keydown", blockEscape, true);
  }, [status]);

  // Auto-dismiss right-answer celebration burst after 3.5 seconds so stage stays clean
  useEffect(() => {
    if (!celebration) return;
    const timer = setTimeout(() => {
      setCelebration(null);
    }, 3500);
    return () => clearTimeout(timer);
  }, [celebration]);

  const submitAnswer = useCallback(
    async (rawAnswer: string) => {
      if (submitting || missFeedback !== null || answeredInRoundRef.current) {
        return;
      }
      const cleaned = sanitizeQuizAnswer(rawAnswer);
      if (!cleaned) {
        setErrorMessage("Pick an option or enter a short answer first.");
        return;
      }

      // Stop clock ticks immediately on answering
      answeredInRoundRef.current = true;
      playSelectSound();
      setSubmitting(true);
      setSelectedOption(cleaned);
      setErrorMessage(null);

      const elapsedMs = Math.max(0, Math.round(Date.now() - openedAtRef.current));

      try {
        const graded = await gradeCheckpointAnswer(checkpoint.quiz_id, {
          answer: cleaned,
          ms: elapsedMs,
          attemptId: attemptIdRef.current,
        });

        if (graded.correct) {
          const delta =
            graded.points_delta > 0 ? graded.points_delta : checkpoint.points;
          const nextStreak = usePlayerStore.getState().streak + 1;

          playCorrectSound(nextStreak);
          markCheckpointAnswered(lessonId, checkpoint.quiz_id);
          setCelebration({
            quizId: checkpoint.quiz_id,
            pointsDelta: delta,
            streak: nextStreak,
            feedback: graded.feedback,
          });
          setShortAnswer("");
          setSelectedOption(null);

          activeRoundQuizIdRef.current = null;
          exitQuiz({
            correct: true,
            pointsDelta: delta,
            quizId: checkpoint.quiz_id,
          } as ExitQuizResult);
        } else {
          triggerMissAndScheduleContinue({
            reason: "wrong",
            chosenAnswer: cleaned,
            gradedFeedback: graded.feedback,
            gradedReplay: graded.replay ?? null,
          });
        }
      } catch (err) {
        answeredInRoundRef.current = false;
        const msg =
          err instanceof Error && err.message
            ? err.message
            : "Could not grade your answer right now. Try again.";
        setErrorMessage(msg);
        setSelectedOption(null);
      } finally {
        setSubmitting(false);
      }
    },
    [
      checkpoint,
      exitQuiz,
      lessonId,
      missFeedback,
      submitting,
      triggerMissAndScheduleContinue,
    ]
  );

  // Number keys 1..6 choose multiple-choice options when quiz question is active
  useEffect(() => {
    if (
      status !== "quiz" ||
      missFeedback !== null ||
      isShortAnswerMode ||
      submitting
    ) {
      return;
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      const num = Number.parseInt(e.key, 10);
      if (num >= 1 && num <= checkpoint.options.length) {
        const chosen = checkpoint.options[num - 1];
        if (chosen) {
          e.preventDefault();
          void submitAnswer(chosen);
        }
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    checkpoint.options,
    isShortAnswerMode,
    missFeedback,
    status,
    submitAnswer,
    submitting,
  ]);

  function handleDialogKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (e.key !== "Tab" || !dialogRef.current) return;
    const focusable = Array.from(
      dialogRef.current.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])'
      )
    );
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last?.focus({ preventScroll: true });
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first?.focus({ preventScroll: true });
    }
  }

  function handleShortAnswerSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    void submitAnswer(shortAnswer);
  }

  const aboutScene = lesson?.scenes[checkpoint.about_scene] ?? null;
  const secondsLeft = Math.max(0, Math.ceil(remainingMs / 1000));
  const timerRatio =
    timerDurationMs > 0
      ? Math.max(0, Math.min(1, remainingMs / timerDurationMs))
      : 0;
  const isUrgent = remainingMs > 0 && remainingMs <= QUIZ_URGENT_THRESHOLD_MS;
  const ringDashOffset = RING_CIRCUMFERENCE * (1 - timerRatio);

  const showStageStrikeChip =
    mounted &&
    strikes > 0 &&
    status !== "quiz" &&
    status !== "ended" &&
    !hasDedicatedHudElement();

  const hasActiveOverlay =
    status === "quiz" || celebration !== null || showStageStrikeChip;
  const stageHost = mounted && hasActiveOverlay ? findStageHostElement() : null;

  const overlayNode = hasActiveOverlay ? (
    <>
      {showStageStrikeChip && (
        <div
          data-testid="stage-hud-strikes"
          data-strikes={strikes}
          aria-label={`${strikes} ${strikes === 1 ? "strike" : "strikes"}`}
          className={`pointer-events-none ${
            stageHost ? "absolute right-3 top-3" : "fixed right-4 top-16"
          } z-20 ${
            status === "paused" || status === "listening"
              ? "hidden sm:inline-flex"
              : "inline-flex"
          } items-center gap-1 rounded-md border border-fg-russet/60 bg-fg-sheet/95 px-2.5 py-1 font-label text-[11px] font-bold tabular-nums text-fg-russet shadow-[0_1px_0_rgba(164,62,47,0.14)]`}
        >
          <span aria-hidden="true">✗</span>
          <span>{strikes}</span>
          <span className="hidden sm:inline">
            {strikes === 1 ? "strike" : "strikes"}
          </span>
        </div>
      )}

      {status === "quiz" && missFeedback ? (
        <div
          data-testid="quiz-stage-overlay"
          data-overlay-mode="miss"
          data-player-ui="true"
          onClick={(e) => e.stopPropagation()}
          onPointerMove={(e) => e.stopPropagation()}
          className={`${
            stageHost
              ? "fixed inset-x-2.5 bottom-[calc(4.75rem+env(safe-area-inset-bottom,0px))] top-[6.75rem] rounded-xl lg:absolute lg:inset-0 lg:rounded-none"
              : "fixed inset-0"
          } z-40 flex items-start justify-center overflow-y-auto bg-fg-paper/92 p-3 backdrop-blur-sm sm:p-5 lg:items-center`}
        >
          <div
            role="status"
            aria-live="polite"
            data-testid="quiz-miss-feedback"
            className="fg-tape-card my-auto w-full max-w-xl rounded-xl border border-fg-russet/55 bg-fg-sheet p-4 text-fg-ink shadow-[4px_6px_0_rgba(164,62,47,0.12),0_14px_30px_-14px_rgba(35,54,45,0.2)] sm:p-5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  data-testid="quiz-strike-badge"
                  className="inline-flex items-center gap-1.5 rounded-[4px] border border-fg-russet/45 bg-fg-russet/12 px-2.5 py-0.5 font-label text-xs font-bold uppercase tracking-wider text-fg-russet"
                >
                  ✗{" "}
                  {missFeedback.reason === "timeout"
                    ? "Time up · Strike"
                    : "Strike"}
                </span>
                <span className="rounded-md border border-[#c6c9b8] bg-fg-paper px-2.5 py-0.5 font-label text-[11px] font-semibold text-fg-muted">
                  0 XP · Streak reset
                </span>
              </div>

              <span className="font-label text-[11px] text-fg-muted">
                Continuing lesson…
              </span>
            </div>

            <div className="mt-3 grid gap-2 rounded-lg border border-fg-line/80 bg-fg-paper/75 p-3 text-xs sm:grid-cols-2 sm:text-sm">
              <div data-testid="quiz-miss-chosen">
                <span className="block font-label text-[10px] font-bold uppercase tracking-wider text-fg-muted">
                  Your answer
                </span>
                <span className="mt-0.5 inline-flex items-center gap-1 font-semibold text-fg-russet">
                  <span aria-hidden="true">✗</span>
                  <span>
                    {missFeedback.chosenAnswer === TIME_UP_ANSWER
                      ? "Time up (10 s)"
                      : missFeedback.chosenAnswer}
                  </span>
                </span>
              </div>

              <div data-testid="quiz-miss-right-answer">
                <span className="block font-label text-[10px] font-bold uppercase tracking-wider text-fg-muted">
                  Right answer
                </span>
                <span className="mt-0.5 inline-flex items-center gap-1 font-bold text-fg-forest">
                  <span aria-hidden="true">✓</span>
                  <span>{missFeedback.rightAnswer}</span>
                </span>
              </div>
            </div>

            <p
              data-testid="quiz-miss-why"
              className="mt-2.5 text-xs font-medium leading-relaxed text-fg-ink sm:text-sm"
            >
              {missFeedback.why}
            </p>

            <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                data-testid="quiz-rewatch-part"
                onClick={() => handleRewatchFromMiss(missFeedback)}
                className="btn-console min-h-[44px] px-3.5 py-1.5 text-xs lg:min-h-[38px]"
              >
                ↺ Rewatch that part
              </button>

              <button
                type="button"
                data-testid="quiz-miss-continue"
                onClick={() => finalizeContinueAfterMiss(missFeedback.quizId)}
                className="btn-arcade min-h-[44px] px-4 py-1.5 text-xs lg:min-h-[38px]"
              >
                Continue →
              </button>
            </div>
          </div>
        </div>
      ) : status === "quiz" ? (
        <div
          data-testid="quiz-stage-overlay"
          data-overlay-mode="checkpoint"
          data-player-ui="true"
          onClick={(e) => e.stopPropagation()}
          onPointerMove={(e) => e.stopPropagation()}
          className={`${
            stageHost
              ? "fixed inset-x-2.5 bottom-[calc(4.75rem+env(safe-area-inset-bottom,0px))] top-[6.75rem] rounded-xl lg:absolute lg:inset-0 lg:rounded-none"
              : "fixed inset-0"
          } z-40 flex items-start justify-center overflow-y-auto bg-fg-paper/92 p-3 backdrop-blur-sm sm:p-5 lg:items-center`}
        >
          <div
            ref={dialogRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-label="Boss Checkpoint Question"
            data-testid="quiz-dialog"
            onKeyDown={handleDialogKeyDown}
            className="fg-tape-card relative my-auto w-full max-w-xl rounded-xl border border-fg-line bg-fg-sheet p-3.5 text-fg-ink shadow-[4px_6px_0_rgba(36,86,66,0.12),0_14px_30px_-14px_rgba(35,54,45,0.2)] outline-none sm:p-5"
          >
            {/* Field Guide 10 s countdown bar along top of question card */}
            <div
              aria-hidden="true"
              className="mb-3 h-1.5 w-full overflow-hidden rounded-full bg-fg-paper"
            >
              <span
                data-testid="quiz-timer-bar"
                style={{ width: `${(timerRatio * 100).toFixed(1)}%` }}
                className={`block h-full rounded-full transition-[width,background-color] duration-100 motion-reduce:transition-none ${
                  isUrgent ? "bg-fg-russet" : "bg-fg-forest"
                }`}
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="inline-flex items-center gap-1 rounded-[4px] border border-fg-forest/25 bg-fg-ochre/90 px-2 py-0.5 font-label text-[11px] font-bold uppercase tracking-wider text-fg-forest">
                  ⚡ +{checkpoint.points} XP
                </span>
                <span className="max-w-[200px] truncate rounded-md border border-[#c6c9b8] bg-fg-paper px-2 py-0.5 font-label text-[11px] font-medium text-fg-muted">
                  Lvl {checkpoint.about_scene + 1}
                  {aboutScene ? `: ${aboutScene.title}` : ""}
                </span>
              </div>

              <div className="ml-auto flex shrink-0 items-center gap-2">
                {checkpoint.kind === "multiple_choice" &&
                  checkpoint.options.length > 0 && (
                    <button
                      type="button"
                      data-testid="quiz-toggle-mode"
                      onClick={() => {
                        setPreferTextMode((v) => !v);
                        setErrorMessage(null);
                      }}
                      className="inline-flex min-h-[44px] items-center px-1.5 font-label text-[11px] font-semibold text-fg-forest underline-offset-4 transition-colors hover:underline lg:min-h-0 lg:px-0"
                    >
                      {isShortAnswerMode
                        ? "Use choices (1-4)"
                        : "Type answer instead"}
                    </button>
                  )}

                {/* 10 s SVG ring + visible seconds badge */}
                <div
                  data-testid="quiz-timer"
                  data-seconds-left={secondsLeft}
                  data-urgent={isUrgent ? "true" : "false"}
                  aria-label={`${secondsLeft} seconds remaining`}
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-label text-xs font-bold tabular-nums ${
                    isUrgent
                      ? "border-fg-russet/65 bg-fg-russet/12 text-fg-russet"
                      : "border-fg-forest/35 bg-fg-paper text-fg-forest"
                  }`}
                >
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 36 36"
                    className="h-5 w-5 -rotate-90 shrink-0"
                  >
                    <circle
                      cx="18"
                      cy="18"
                      r={RING_RADIUS}
                      fill="none"
                      stroke="currentColor"
                      strokeOpacity="0.2"
                      strokeWidth="3.5"
                    />
                    <circle
                      cx="18"
                      cy="18"
                      r={RING_RADIUS}
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="3.5"
                      strokeLinecap="round"
                      strokeDasharray={RING_CIRCUMFERENCE}
                      strokeDashoffset={ringDashOffset}
                      className="transition-[stroke-dashoffset] duration-100 motion-reduce:transition-none"
                    />
                  </svg>
                  <span data-testid="quiz-timer-seconds">{secondsLeft}s</span>
                </div>
              </div>
            </div>

            <h2
              data-testid="quiz-question"
              className="mt-2.5 font-heading text-base font-bold leading-snug text-fg-ink sm:mt-3 sm:text-xl"
            >
              {checkpoint.question}
            </h2>

            {!isShortAnswerMode ? (
              <div
                role="group"
                aria-label="Answer choices"
                className="mt-3 grid gap-2 sm:mt-3.5 sm:grid-cols-2"
              >
                {checkpoint.options.map((option, idx) => {
                  const isPicked = selectedOption === option;
                  return (
                    <button
                      key={option}
                      ref={idx === 0 ? firstOptionRef : undefined}
                      type="button"
                      data-testid={`quiz-option-${idx}`}
                      disabled={submitting}
                      onClick={() => void submitAnswer(option)}
                      className={`group flex min-h-[44px] items-center gap-3 rounded-lg border px-3.5 py-2.5 text-left text-sm font-semibold transition-colors duration-150 motion-reduce:transition-none ${
                        isPicked
                          ? "border-fg-forest bg-fg-ochre/45 text-fg-forest shadow-[0_1px_0_rgba(36,86,66,0.16)]"
                          : "border-[#b7baaa] bg-fg-paper/70 text-fg-ink hover:border-fg-forest hover:bg-fg-ochre/25 hover:text-fg-forest"
                      } disabled:opacity-60`}
                    >
                      <kbd className="shrink-0 text-[11px] font-bold group-hover:border-fg-forest group-hover:text-fg-forest">
                        {idx + 1}
                      </kbd>
                      <span className="flex-1">{option}</span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <form
                onSubmit={handleShortAnswerSubmit}
                className="mt-3 flex flex-col gap-2.5 sm:mt-3.5 sm:flex-row sm:items-center"
              >
                <div className="relative flex-1">
                  <input
                    ref={shortAnswerInputRef}
                    type="text"
                    data-testid="quiz-short-answer-input"
                    aria-label="Your short answer"
                    value={shortAnswer}
                    maxLength={MAX_QUIZ_ANSWER_CHARS}
                    disabled={submitting}
                    onChange={(e) =>
                      setShortAnswer(
                        e.target.value.slice(0, MAX_QUIZ_ANSWER_CHARS)
                      )
                    }
                    placeholder="Type your answer (up to 80 chars)…"
                    className="min-h-[44px] w-full rounded-lg border border-[#b7baaa] bg-fg-paper px-4 py-2.5 pr-16 text-base text-fg-ink placeholder:text-fg-muted focus:border-fg-forest focus:bg-fg-sheet focus:outline-none sm:text-sm"
                  />
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 font-label text-[11px] tabular-nums text-fg-muted"
                  >
                    {shortAnswer.length}/{MAX_QUIZ_ANSWER_CHARS}
                  </span>
                </div>

                <button
                  type="submit"
                  data-testid="quiz-submit-answer"
                  disabled={submitting || shortAnswer.trim().length === 0}
                  className="btn-arcade min-h-[44px] px-5 py-2.5 text-sm"
                >
                  {submitting ? "Checking…" : "Check Answer →"}
                </button>
              </form>
            )}

            {errorMessage && (
              <p
                role="alert"
                data-testid="quiz-error"
                className="mt-3 rounded-lg border border-fg-russet/45 bg-fg-russet/10 px-3.5 py-2 text-xs font-medium text-fg-russet"
              >
                {errorMessage}
              </p>
            )}

            <p className="mt-2.5 font-label text-[11px] text-fg-muted sm:mt-3">
              10 s quick round · press <kbd>1</kbd>–
              <kbd>{Math.min(4, Math.max(1, checkpoint.options.length))}</kbd>{" "}
              to answer · miss = 1 strike &amp; lesson continues
            </p>
          </div>
        </div>
      ) : celebration ? (
        <div
          data-testid="quiz-stage-overlay"
          data-overlay-mode="celebration"
          data-player-ui="true"
          onClick={(e) => e.stopPropagation()}
          className={`pointer-events-none ${
            stageHost
              ? "absolute inset-x-3 top-12 sm:inset-x-5 sm:top-14"
              : "fixed inset-x-4 top-20"
          } z-40 flex justify-center`}
        >
          <div
            role="status"
            aria-live="polite"
            data-testid="quiz-points-burst"
            className="pointer-events-auto relative w-full max-w-2xl overflow-hidden rounded-xl border border-fg-forest/55 bg-fg-sheet/98 p-3.5 text-fg-ink shadow-[4px_6px_0_rgba(36,86,66,0.12)] backdrop-blur-sm sm:p-4"
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 120 120"
              className="pointer-events-none absolute -right-4 -top-6 h-24 w-24 text-fg-ochre/30"
              fill="currentColor"
            >
              <polygon points="60,4 71,41 109,28 83,58 116,78 77,81 84,118 57,89 28,114 39,77 4,70 38,52 19,19 53,39" />
            </svg>

            <div className="relative flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1 rounded-md border border-fg-forest/25 bg-fg-ochre px-2.5 py-0.5 font-label text-xs font-bold text-fg-forest">
                    ★ +{celebration.pointsDelta} XP
                  </span>
                  <span className="inline-flex items-center gap-1 rounded-md border border-fg-russet/35 bg-fg-russet/10 px-2.5 py-0.5 font-label text-xs font-bold text-fg-russet">
                    🔥 Streak ×{celebration.streak}
                  </span>
                  <span className="font-label text-xs font-bold uppercase tracking-wider text-fg-forest">
                    Checkpoint Cleared
                  </span>
                </div>
                <p className="max-w-xl text-xs font-medium leading-relaxed text-fg-ink sm:text-sm">
                  {celebration.feedback}
                </p>
              </div>

              <button
                type="button"
                data-testid="quiz-continue-btn"
                onClick={() => setCelebration(null)}
                className="btn-arcade min-h-[44px] px-4 py-1.5 text-xs lg:min-h-0"
              >
                Continue →
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  ) : null;

  return (
    <div
      data-stub="QuizLayer"
      data-answered-ids={answeredQuizIds.join(",")}
      aria-label="Checkpoint quiz layer"
      className={className}
    >
      {/* Screen-reader status only — zero visual footprint below the stage */}
      <span className="sr-only">
        {checkpoints.length} boss checkpoint
        {checkpoints.length === 1 ? "" : "s"} armed
        {answeredQuizIds.length > 0
          ? `, ${answeredQuizIds.length} of ${Math.max(1, checkpoints.length)} answered`
          : ""}
      </span>

      {/* Stage overlay: portalled into #lesson-overlays on <lg so Player bars never bleed over fixed quiz cards, and into 16:9 stage on desktop */}
      {overlayNode
        ? isCompactViewport && status === "quiz" && typeof document !== "undefined"
          ? createPortal(
              overlayNode,
              document.getElementById("lesson-overlays") ??
                stageHost ??
                document.body
            )
          : stageHost
            ? createPortal(overlayNode, stageHost)
            : overlayNode
        : null}
    </div>
  );
}

export default QuizLayer;
