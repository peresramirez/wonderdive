"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { F13Artwork } from "./F13Artwork";
import { GUIDE_DATA } from "./generated-assets";
import { isEditableEventTarget } from "./keyboard-guard";
import { isReducedMotionPreferred, useReducedMotion, WonderMotion } from "./motion";
import { SampleRankBoard } from "./SampleRankBoard";
import styles from "./LandingPage.module.css";

const CHAPTERS: ReadonlyArray< readonly [string, string] > = [
  [
    "Bring your materials",
    "Attach files and voice notes, paste a link, and send your question.",
  ],
  [
    "Watch it draw",
    "The narrator and drawing explain one idea at a time.",
  ],
  [
    "Ask the voice guide",
    "Pause on a part. Ask out loud. Hear an answer about that part.",
  ],
  [
    "Dive a level deeper",
    "Keep watching while an extra explanation gets ready.",
  ],
  [
    "Answer a checkpoint",
    "Miss one? Revisit the moment. Get it right? Earn points.",
  ],
  [
    "Share and play together",
    "One lesson link, the same questions, a friendly leaderboard.",
  ],
];

const INTAKE_NOTES = [
  "Add your materials and a question to one message.",
  "Attach the spine photo.",
  "Add the worksheet PDF.",
  "Include a voice note.",
  "Paste the article link into the message.",
  "Send the question and its materials.",
  "Question sent. The first lesson block begins drawing.",
] as const;

const QUIZ_STEPS = [
  {
    part: "annulus-fibrosus",
    q: "What keeps the soft centre inside the disc?",
    options: ["The outer ring", "The nerve root"] as const,
    correct: 0,
    why: "The tough outer ring surrounds the disc’s soft centre.",
  },
  {
    part: "nerve-root",
    q: "Why might a disc problem cause leg pain?",
    options: [
      "The disc moves into the leg",
      "A nearby nerve root is irritated",
    ] as const,
    correct: 1,
    why: "A nerve root in the lower back can carry pain signals along the leg.",
  },
] as const;

const INITIAL_PART = "annulus-fibrosus";

type QuizPhase = "question" | "retry" | "won";

function stepDuration(step: number): number {
  const lesson0Dur = GUIDE_DATA.clips["lesson-0"]?.duration ?? 6.144;
  return [9, Math.max(9.6, lesson0Dur + 1.5), 15, 11, 22, 16][step] ?? 10;
}

function stepStillTime(step: number): number {
  return [7, 6, 0, 6, 0, 0][step] ?? 0;
}

export function HowItWorksSection() {
  const reducedMotion = useReducedMotion();

  const [step, setStep] = useState<number>(0);
  const [t, setT] = useState<number>(() =>
    isReducedMotionPreferred() ? stepStillTime(0) : 0
  );
  const [playing, setPlaying] = useState<boolean>(
    () => !isReducedMotionPreferred()
  );
  const [inView, setInView] = useState<boolean>(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState<boolean>(false);

  // Step 1 audio narration state
  const [listening, setListening] = useState<boolean>(false);
  const [holdEnd, setHoldEnd] = useState<boolean>(false);
  const [audioFallbackNote, setAudioFallbackNote] = useState<string>("");

  // Step 2 part explorer state
  const [peekDismissed, setPeekDismissed] = useState<boolean>(false);
  const [modalPart, setModalPart] = useState<string | null>(null);
  const [modalSpeaking, setModalSpeaking] = useState<boolean>(false);
  const [cuePos, setCuePos] = useState<{ left: number; top: number } | null>(
    null
  );

  // Step 4 checkpoint demo state (purely local demo state)
  const [quizManual, setQuizManual] = useState<boolean>(false);
  const [quizIndex, setQuizIndex] = useState<number>(0);
  const [quizPhase, setQuizPhase] = useState<QuizPhase>("question");
  const [quizPoints, setQuizPoints] = useState<number>(0);
  const [quizStreak, setQuizStreak] = useState<number>(0);
  const [quizGain, setQuizGain] = useState<number>(10);

  // Step 5 share walkthrough demo state (purely local demo state)
  const [shareManual, setShareManual] = useState<boolean>(false);
  const [shareStage, setShareStage] = useState<0 | 1 | 2>(0);
  const [shareNickInput, setShareNickInput] = useState<string>("");
  const [shareNickError, setShareNickError] = useState<string>("");
  const [shareNickCommitted, setShareNickCommitted] = useState<string>("Alex");
  const [shareManualClock, setShareManualClock] = useState<number>(0);

  // Refs
  const bookRef = useRef<HTMLDivElement | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const mobileMenuBtnRef = useRef<HTMLButtonElement | null>(null);
  const intakeRef = useRef<HTMLDivElement | null>(null);
  const sourceRefs = useRef<Array<HTMLDivElement | null>>([]);
  const targetRefs = useRef<Array<HTMLElement | null>>([]);
  const offsetsRef = useRef<Array<[number, number]>>([]);
  const figureRef = useRef<HTMLDivElement | null>(null);
  const spineHostRef = useRef<HTMLDivElement | null>(null);
  const insideHostRef = useRef<HTMLDivElement | null>(null);
  const playArtRef = useRef<HTMLDivElement | null>(null);
  const cueRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const modalTriggerRef = useRef<HTMLElement | SVGElement | null>(null);
  const wasPlayingBeforeFreezeRef = useRef<boolean>(false);
  const cardHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const guestInputRef = useRef<HTMLInputElement | null>(null);
  const guestHeadingRef = useRef<HTMLElement | null>(null);

  const lessonAudioRef = useRef<HTMLAudioElement | null>(null);
  const partAudioRef = useRef<HTMLAudioElement | null>(null);
  const partSpeechSeqRef = useRef<number>(0);
  const prevArtRef = useRef<"spine" | "inside" | "none">("none");

  const stopLessonAudio = useCallback(() => {
    if (lessonAudioRef.current) {
      try {
        lessonAudioRef.current.pause();
      } catch {
        // ignore in jsdom
      }
      lessonAudioRef.current = null;
    }
  }, []);

  const stopPartAudio = useCallback(() => {
    partSpeechSeqRef.current += 1;
    if (partAudioRef.current) {
      try {
        partAudioRef.current.pause();
      } catch {
        // ignore in jsdom
      }
      partAudioRef.current = null;
    }
    setModalSpeaking(false);
  }, []);

  // Measure intake chip flight offsets on Step 0
  const measureIntakeOffsets = useCallback(() => {
    const intake = intakeRef.current;
    if (!intake || !intake.offsetWidth) return;

    const centre = (node: HTMLElement): [number, number] => {
      let x = node.offsetWidth / 2;
      let y = node.offsetHeight / 2;
      let cur: HTMLElement | null = node;
      while (cur && cur !== intake) {
        x += cur.offsetLeft;
        y += cur.offsetTop;
        cur = cur.offsetParent as HTMLElement | null;
      }
      return [x, y];
    };

    offsetsRef.current = targetRefs.current.map((targetEl, i) => {
      const sourceEl = sourceRefs.current[i];
      if (!targetEl || !sourceEl) return [0, 0];
      const from = centre(sourceEl);
      const to = centre(targetEl);
      return [from[0] - to[0], from[1] - to[1]];
    });
  }, []);

  useEffect(() => {
    if (step !== 0) return;
    measureIntakeOffsets();
    const intake = intakeRef.current;
    if (!intake || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measureIntakeOffsets);
    ro.observe(intake);
    return () => ro.disconnect();
  }, [step, measureIntakeOffsets]);

  // Anchor "Tap here" cue inside annulus-fibrosus on Step 2
  const anchorPartCue = useCallback(() => {
    const fig = figureRef.current;
    const spine = spineHostRef.current;
    if (!fig || !spine || !fig.offsetWidth) return;
    const group = spine.querySelector<SVGGElement>(
      `g[data-part="${INITIAL_PART}"]`
    );
    const path = group?.querySelector<SVGPathElement>("path");
    if (
      !path ||
      typeof path.getBBox !== "function" ||
      typeof path.getScreenCTM !== "function"
    ) {
      return;
    }
    try {
      const b = path.getBBox();
      const m = path.getScreenCTM();
      if (!m || typeof DOMPoint === "undefined") return;
      let pt = new DOMPoint(b.x + b.width * 0.2, b.y + b.height * 0.5);
      if (
        typeof path.isPointInFill === "function" &&
        !path.isPointInFill(pt) &&
        typeof path.getPointAtLength === "function"
      ) {
        const raw = path.getPointAtLength(path.getTotalLength() * 0.12);
        pt = new DOMPoint(raw.x, raw.y);
      }
      const transformed = pt.matrixTransform(m);
      const rect = fig.getBoundingClientRect();
      setCuePos({
        left: transformed.x - rect.left,
        top: transformed.y - rect.top,
      });
    } catch {
      // Fallback CSS position handles non-geometry environments
    }
  }, []);

  useEffect(() => {
    if (step !== 2) return;
    const raf = requestAnimationFrame(anchorPartCue);
    const fig = figureRef.current;
    if (!fig || typeof ResizeObserver === "undefined") {
      return () => cancelAnimationFrame(raf);
    }
    const ro = new ResizeObserver(anchorPartCue);
    ro.observe(fig);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [step, anchorPartCue]);

  // Observe visibility of the journey book
  useEffect(() => {
    const book = bookRef.current;
    if (!book || typeof IntersectionObserver === "undefined") {
      setInView(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        setInView(Boolean(entries[0]?.isIntersecting));
      },
      { threshold: 0.15 }
    );
    io.observe(book);
    return () => io.disconnect();
  }, []);

  const selectStep = useCallback(
    (nextStep: number, forcePlay?: boolean) => {
      stopLessonAudio();
      stopPartAudio();
      setListening(false);
      setHoldEnd(false);
      setAudioFallbackNote("");
      setModalPart(null);
      if (dialogRef.current?.open && typeof dialogRef.current.close === "function") {
        try {
          dialogRef.current.close();
        } catch {
          // ignore
        }
      }
      setPeekDismissed(false);

      setQuizManual(false);
      setQuizIndex(0);
      setQuizPhase("question");
      setQuizPoints(0);
      setQuizStreak(0);
      setQuizGain(10);

      setShareManual(false);
      setShareStage(0);
      setShareNickInput("");
      setShareNickError("");
      setShareNickCommitted("Alex");
      setShareManualClock(0);

      WonderMotion.stop(spineHostRef.current);
      WonderMotion.stop(insideHostRef.current);
      WonderMotion.stop(playArtRef.current);
      prevArtRef.current = "none";

      const reduce = isReducedMotionPreferred();
      setStep(nextStep);
      setT(reduce ? stepStillTime(nextStep) : 0);
      setPlaying(forcePlay !== undefined ? forcePlay : !reduce);
    },
    [stopLessonAudio, stopPartAudio]
  );

  // Sync reduced-motion preference changes
  useEffect(() => {
    if (reducedMotion) {
      stopLessonAudio();
      stopPartAudio();
      setPlaying(false);
      setT(stepStillTime(step));
    }
  }, [reducedMotion, step, stopLessonAudio, stopPartAudio]);

  // Cleanup audio on unmount or tab hide
  useEffect(() => {
    const onVis = () => {
      if (document.hidden) {
        stopLessonAudio();
        stopPartAudio();
      }
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      stopLessonAudio();
      stopPartAudio();
    };
  }, [stopLessonAudio, stopPartAudio]);

  // Main timeline RAF loop
  useEffect(() => {
    if (!playing || !inView || modalPart !== null) return;
    let rafId = 0;
    let last = performance.now();

    const tick = (now: number) => {
      if (!document.hidden) {
        const dt = Math.min(0.1, (now - last) / 1000);
        if (step === 1 && listening && lessonAudioRef.current) {
          setT(lessonAudioRef.current.currentTime);
        } else {
          setT((prev) => prev + dt);
        }
      }
      last = now;
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [playing, inView, modalPart, step, listening]);

  // Advance to next step when current step finishes
  const dur = stepDuration(step);
  useEffect(() => {
    if (!playing || t < dur) return;
    if (
      holdEnd ||
      step === 5 ||
      (step === 4 && quizManual) ||
      (step === 5 && shareManual)
    ) {
      setT(dur);
      setPlaying(false);
      setListening(false);
      return;
    }
    selectStep(step + 1);
  }, [t, dur, playing, holdEnd, step, quizManual, shareManual, selectStep]);

  // Step 5 manual leaderboard clock after submitting guest nickname
  useEffect(() => {
    if (step !== 5 || !shareManual || shareStage !== 2) return;
    if (isReducedMotionPreferred()) {
      setShareManualClock(7);
      return;
    }
    let rafId = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      setShareManualClock((prev) => {
        const next = prev + dt;
        if (next < 7 && !document.hidden) {
          rafId = requestAnimationFrame(tick);
        }
        return Math.min(7, next);
      });
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [step, shareManual, shareStage]);

  // Step 1 audio narration playback
  useEffect(() => {
    if (step !== 1 || !listening || !playing || !inView) {
      stopLessonAudio();
      return;
    }
    if (lessonAudioRef.current) return;

    const clip = GUIDE_DATA.clips["lesson-0"];
    if (!clip || typeof Audio === "undefined") return;

    const audio = new Audio(clip.src);
    lessonAudioRef.current = audio;
    audio.onended = () => {
      if (lessonAudioRef.current !== audio) return;
      setT(audio.duration || clip.duration);
      setListening(false);
      setHoldEnd(false);
      stopLessonAudio();
    };
    try {
      audio.currentTime = Math.min(t, Math.max(0, clip.duration - 0.02));
    } catch {
      // ignore
    }
    const playPromise = audio.play();
    if (playPromise && typeof playPromise.catch === "function") {
      playPromise.catch(() => {
        if (lessonAudioRef.current === audio) {
          setListening(false);
          stopLessonAudio();
          setAudioFallbackNote(
            "Audio is unavailable here. Read along with the captions."
          );
        }
      });
    }
  }, [step, listening, playing, inView, t, stopLessonAudio]);

  // Determine active artwork ("spine" | "inside" | "none") and trigger WonderMotion on transition
  const step3Beat = t < 3 ? 0 : t < 5.5 ? 1 : t < 9 ? 2 : 3;
  const activeArt: "spine" | "inside" | "none" =
    step === 0 || step === 5
      ? "none"
      : step === 3 && step3Beat === 2
        ? "inside"
        : "spine";

  useEffect(() => {
    if (activeArt === prevArtRef.current) return;
    prevArtRef.current = activeArt;
    WonderMotion.stop(spineHostRef.current);
    WonderMotion.stop(insideHostRef.current);
    if (!playing || !inView || isReducedMotionPreferred()) return;
    if (activeArt === "spine") {
      WonderMotion.play(spineHostRef.current);
    } else if (activeArt === "inside") {
      WonderMotion.play(insideHostRef.current);
    }
  }, [activeArt, playing, inView]);

  const freezeTour = useCallback(() => {
    wasPlayingBeforeFreezeRef.current = playing;
    setPlaying(false);
    stopLessonAudio();
  }, [playing, stopLessonAudio]);

  const restoreTour = useCallback(() => {
    if (wasPlayingBeforeFreezeRef.current && !isReducedMotionPreferred()) {
      setPlaying(true);
    }
  }, []);

  const hearModalPart = useCallback(
    (partKey: string) => {
      stopPartAudio();
      const seq = partSpeechSeqRef.current;
      setModalSpeaking(true);

      const speakClip = (prefix: "q-" | "a-", onDone: () => void) => {
        if (seq !== partSpeechSeqRef.current) return;
        const clip = GUIDE_DATA.clips[`${prefix}${partKey}`];
        if (!clip || typeof Audio === "undefined") {
          stopPartAudio();
          return;
        }
        const audio = new Audio(clip.src);
        partAudioRef.current = audio;
        audio.onended = onDone;
        const p = audio.play();
        if (p && typeof p.catch === "function") {
          p.catch(() => {
            if (seq === partSpeechSeqRef.current) stopPartAudio();
          });
        }
      };

      speakClip("q-", () => speakClip("a-", stopPartAudio));
    },
    [stopPartAudio]
  );

  const openPartModal = useCallback(
    (
      partKey: string,
      trigger: HTMLElement | SVGElement | null,
      autoSpeak = false
    ) => {
      if (step !== 2 || !GUIDE_DATA.parts[partKey]) return;
      modalTriggerRef.current = trigger;
      setPeekDismissed(true);
      freezeTour();
      setModalPart(partKey);

      requestAnimationFrame(() => {
        const dialog = dialogRef.current;
        if (dialog && !dialog.open) {
          if (typeof dialog.showModal === "function") {
            try {
              dialog.showModal();
            } catch {
              dialog.setAttribute("open", "");
            }
          } else {
            dialog.setAttribute("open", "");
          }
        }
        if (autoSpeak) {
          hearModalPart(partKey);
        }
      });
    },
    [step, freezeTour, hearModalPart]
  );

  const closePartModal = useCallback(() => {
    stopPartAudio();
    const dialog = dialogRef.current;
    if (dialog?.open) {
      if (typeof dialog.close === "function") {
        try {
          dialog.close();
        } catch {
          dialog.removeAttribute("open");
        }
      } else {
        dialog.removeAttribute("open");
      }
    }
    setModalPart(null);
    const origin = modalTriggerRef.current;
    if (origin && typeof (origin as HTMLElement).focus === "function") {
      (origin as HTMLElement).focus({ preventScroll: true });
    }
    restoreTour();
  }, [stopPartAudio, restoreTour]);

  function handleDialogBackdropClick(e: MouseEvent<HTMLDialogElement>) {
    if (e.target !== dialogRef.current) return;
    const r = dialogRef.current.getBoundingClientRect();
    if (
      r.width > 0 &&
      (e.clientX < r.left ||
        e.clientX > r.right ||
        e.clientY < r.top ||
        e.clientY > r.bottom)
    ) {
      closePartModal();
    }
  }

  function handleTabKeyDown(e: KeyboardEvent<HTMLButtonElement>, idx: number) {
    if (isEditableEventTarget(e.target)) return;
    const map: Record<string, number> = {
      ArrowUp: (idx + CHAPTERS.length - 1) % CHAPTERS.length,
      ArrowDown: (idx + 1) % CHAPTERS.length,
      Home: 0,
      End: CHAPTERS.length - 1,
    };
    const nextIdx = map[e.key];
    if (nextIdx !== undefined) {
      e.preventDefault();
      selectStep(nextIdx);
      tabRefs.current[nextIdx]?.focus();
    }
  }

  // Compute per-step view state
  // Step 0: Intake animation
  let arrivedCount = 0;
  const intakeTransforms = [0, 1, 2, 3].map((i) => {
    const p = Math.max(0, Math.min(1, (t - (0.75 + i * 1.04)) / 0.8));
    const u = 1 - (1 - p) ** 3;
    const [ox, oy] = offsetsRef.current[i] ?? [0, 0];
    if (p > 0) arrivedCount = i + 1;
    return {
      opacity: Math.min(1, p * 4),
      transform: reducedMotion
        ? "none"
        : `translate(${ox * (1 - u)}px, ${oy * (1 - u) - 12 * Math.sin(Math.PI * u)}px)`,
    };
  });
  const intakeNoteIdx = t >= 6.6 ? 6 : t >= 5.5 ? 5 : arrivedCount;
  const intakeSent = intakeNoteIdx === 6;
  const intakeStatus = intakeSent
    ? "Sent"
    : arrivedCount > 0
      ? "Composing"
      : "Draft";
  const sendScale = reducedMotion
    ? 1
    : 1 +
      (t > 5.5 && t < 6.6 ? 0.15 * Math.sin(((t - 5.5) / 1.1) * Math.PI) : 0);

  // Step 2 peek preview visibility
  const showPartPeek =
    step === 2 && modalPart === null && !peekDismissed && t >= 2.7 && t < 12;
  const showPartCue = step === 2 && modalPart === null && !showPartPeek;
  const cueDemonstrating = !peekDismissed && t < 2.7;

  // Step 4 quiz state (auto vs manual)
  const autoQuizBeat = t < 6 ? 0 : t < 9 ? 1 : t < 12 ? 2 : t < 17 ? 3 : 4;
  const effectiveQuizIndex = quizManual ? quizIndex : autoQuizBeat < 3 ? 0 : 1;
  const effectiveQuizPhase: QuizPhase = quizManual
    ? quizPhase
    : (["question", "retry", "won", "question", "won"] as const)[autoQuizBeat];
  const effectiveQuizPoints = quizManual
    ? quizPoints
    : ([0, 0, 10, 10, 25] as const)[autoQuizBeat];
  const effectiveQuizStreak = quizManual
    ? quizStreak
    : ([0, 0, 1, 1, 2] as const)[autoQuizBeat];
  const effectiveQuizGain = quizManual
    ? quizGain
    : autoQuizBeat === 4
      ? 15
      : 10;
  const currentQuiz = QUIZ_STEPS[effectiveQuizIndex];

  // Step 5 share state (auto vs manual)
  const effectiveShareStage: 0 | 1 | 2 = shareManual
    ? shareStage
    : t < 3
      ? 0
      : t < 7
        ? 1
        : 2;
  const effectiveShareInput = shareManual
    ? shareNickInput
    : effectiveShareStage === 1
      ? "Alex".slice(0, Math.max(0, Math.floor((t - 3.5) * 3.4)))
      : "";
  const effectiveShareNick = shareManual ? shareNickCommitted : "Alex";
  const effectiveShareClock = shareManual
    ? shareManualClock
    : Math.max(0, t - 7);

  // Determine card copy & highlighted part for steps 1..4
  let highlightedPart = "";
  let figureTag = "";
  let cardSpeaker = "";
  let cardHeading = "";
  let cardSub = "";
  let cardBlockNote = "";
  let spineScale = 1;

  if (step === 1) {
    const beat = t >= 4 ? 1 : 0;
    const clip0 = GUIDE_DATA.clips["lesson-0"];
    highlightedPart = beat ? "annulus-fibrosus" : "";
    figureTag = beat ? "The disc" : "Lower back · side view";
    cardSpeaker = "The lesson starts playing";
    cardHeading = "Listen as the picture draws itself.";
    cardSub = audioFallbackNote || clip0.text;
    cardBlockNote = beat
      ? "The next block is ready."
      : "The next block is drawing while you watch.";
  } else if (step === 2) {
    highlightedPart = modalPart ?? (showPartPeek ? INITIAL_PART : "");
    figureTag = "Lower back · side view";
    cardSpeaker = "Pause and ask";
    cardHeading = "What does this part do?";
    cardSub =
      "Choose a part on the drawing. Your voice guide explains it without losing your place.";
  } else if (step === 3) {
    const beats = [
      {
        part: "annulus-fibrosus",
        tag: "Disc",
        speaker: "A follow-up question",
        line: "“Can you show me inside?”",
        sub: "The guide prepares a bonus level. The current lesson keeps playing.",
      },
      {
        part: "annulus-fibrosus",
        tag: "Disc",
        speaker: "At the next scene break",
        line: "Your bonus level is ready.",
        sub: "The camera moves into the part you asked about.",
      },
      {
        part: "",
        tag: "Disc · cross-section",
        speaker: "Inside the bonus level",
        line: "Now look inside the disc.",
        sub: "The ring surrounds the softer centre. A different view answers the follow-up.",
      },
      {
        part: "",
        tag: "Back to the lesson",
        speaker: "Your place is saved",
        line: "Pick up where you left off.",
        sub: "The next block brings the nerve root into view.",
      },
    ] as const;
    const cur = beats[step3Beat];
    highlightedPart = cur.part;
    figureTag = cur.tag;
    cardSpeaker = cur.speaker;
    cardHeading = cur.line;
    cardSub = cur.sub;
    if (!reducedMotion) {
      spineScale =
        step3Beat === 1
          ? 1 + Math.min(1, (t - 3) / 2.5) * 0.7
          : step3Beat === 2
            ? 1.2 - 0.2 * Math.min(1, (t - 5.5) / 0.8)
            : 1;
    }
  } else if (step === 4) {
    if (effectiveQuizPhase === "question") {
      highlightedPart = "";
      figureTag = "Recall what you saw";
      cardSpeaker = `Checkpoint ${effectiveQuizIndex + 1} of 2 · ${effectiveQuizPoints} points`;
      cardHeading = currentQuiz.q;
      cardSub = "";
    } else if (effectiveQuizPhase === "retry") {
      highlightedPart = currentQuiz.part;
      figureTag = "Relevant moment";
      cardSpeaker = "Replay · no points lost";
      cardHeading = "Look at the highlighted part.";
      cardSub = currentQuiz.why;
    } else {
      highlightedPart = currentQuiz.part;
      figureTag = `+${effectiveQuizGain} points`;
      cardSpeaker =
        effectiveQuizStreak >= 2
          ? `Two in a row · ${effectiveQuizPoints} points`
          : `Correct · ${effectiveQuizPoints} points`;
      cardHeading =
        effectiveQuizStreak >= 2
          ? "A streak bonus for remembering."
          : "That’s right.";
      cardSub =
        effectiveQuizStreak >= 2
          ? "10 for the answer, plus 5 for the streak."
          : currentQuiz.why;
    }
  }

  function handleQuizAnswer(optionIdx: number) {
    setQuizManual(true);
    freezeTour();
    const current = QUIZ_STEPS[effectiveQuizIndex];
    if (optionIdx === current.correct) {
      const gain = 10 + Math.min(15, 5 * effectiveQuizStreak);
      setQuizIndex(effectiveQuizIndex);
      setQuizGain(gain);
      setQuizPoints(effectiveQuizPoints + gain);
      setQuizStreak(effectiveQuizStreak + 1);
      setQuizPhase("won");
    } else {
      setQuizIndex(effectiveQuizIndex);
      setQuizPoints(effectiveQuizPoints);
      setQuizStreak(0);
      setQuizPhase("retry");
      WonderMotion.play(spineHostRef.current);
    }
    requestAnimationFrame(() => {
      cardHeadingRef.current?.focus({ preventScroll: true });
    });
  }

  function handlePartPickChange(e: ChangeEvent<HTMLSelectElement>) {
    const val = e.target.value;
    if (!val) return;
    openPartModal(val, e.currentTarget, false);
    e.target.selectedIndex = 0;
  }

  function handleGuestSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setShareManual(true);
    freezeTour();
    const cleaned = shareNickInput.trim();
    if (!cleaned || /\p{Cc}/u.test(cleaned)) {
      setShareNickError("Enter a nickname without control characters.");
      guestInputRef.current?.focus();
      return;
    }
    setShareNickError("");
    setShareNickCommitted(cleaned);
    setShareStage(2);
    setShareManualClock(0);
    requestAnimationFrame(() => {
      WonderMotion.play(playArtRef.current);
      guestHeadingRef.current?.focus({ preventScroll: true });
    });
  }

  const voiceWave9 = GUIDE_DATA.clips["q-nerve-root"].wave;
  const lessonWave32 = GUIDE_DATA.clips["lesson-0"].wave;
  const lessonClipDur = GUIDE_DATA.clips["lesson-0"].duration;
  const progressRatio = Math.min(1, t / dur);

  return (
    <section
      id="how"
      data-rub-surface=""
      aria-labelledby="journey-heading"
      className={`${styles.band} ${styles.journey}`}
    >
      <div className={styles.wrap}>
        <h2 id="journey-heading" className={styles.sectionHeading}>
          How Wonderdive works
        </h2>
        <p className={styles.lead}>
          Bring something you want to understand. Watch it draw itself, talk to
          a voice guide, and earn points for what you remember.
        </p>

        <div className={styles.jLayout}>
          <div className={styles.jRail}>
            <button
              ref={mobileMenuBtnRef}
              type="button"
              className={styles.jMobileMenu}
              aria-expanded={mobileMenuOpen}
              aria-controls="j-tabs"
              onClick={() => setMobileMenuOpen((prev) => !prev)}
            >
              {`${step + 1} of ${CHAPTERS.length} · ${CHAPTERS[step][0]}`}
            </button>

            <div
              id="j-tabs"
              role="tablist"
              aria-label="How a lesson works"
              aria-orientation="vertical"
              data-mobile-open={mobileMenuOpen ? "true" : "false"}
              className={styles.jTabs}
            >
              {CHAPTERS.map(([name, desc], i) => {
                const selected = i === step;
                return (
                  <button
                    key={name}
                    ref={(el) => {
                      tabRefs.current[i] = el;
                    }}
                    type="button"
                    id={`j-tab-${i}`}
                    role="tab"
                    aria-selected={selected}
                    aria-controls="j-panel"
                    tabIndex={selected ? 0 : -1}
                    onClick={() => {
                      selectStep(i);
                      setMobileMenuOpen(false);
                      if (mobileMenuBtnRef.current?.offsetWidth) {
                        mobileMenuBtnRef.current.focus();
                      }
                    }}
                    onKeyDown={(e) => handleTabKeyDown(e, i)}
                  >
                    <span className={styles.jTabIdx}>{`0${i + 1}`}</span>
                    <span>
                      <b>{name}</b>
                      <small>{desc}</small>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div
            ref={bookRef}
            id="j-panel"
            data-no-rub=""
            role="tabpanel"
            tabIndex={0}
            aria-labelledby={`j-tab-${step}`}
            className={styles.jBook}
          >
            <div className={styles.jRunning}>
              <span>
                Sample walkthrough <i aria-hidden="true">/</i> The lower back
                (local demo)
              </span>
              <span>{`${step + 1} / ${CHAPTERS.length}`}</span>
            </div>

            <div data-step={String(step)} className={styles.jScene}>
              {/* Step 0: Intake */}
              {step === 0 && (
                <div
                  ref={intakeRef}
                  aria-label="Example: adding materials to a lesson question"
                  className={`${styles.jIntake} ${intakeSent ? styles.jIntakeSent : ""}`}
                >
                  <h3>Start with what you have.</h3>

                  <div className={styles.jSources}>
                    <div
                      ref={(el) => {
                        sourceRefs.current[0] = el;
                      }}
                      className={`${styles.jFile} ${styles.jFilePhoto}`}
                    >
                      <div className={styles.jFileArt}>
                        <F13Artwork name="lumbar" />
                      </div>
                      <div>
                        <b>Spine photo</b>
                        <small>JPG image</small>
                      </div>
                    </div>

                    <div
                      ref={(el) => {
                        sourceRefs.current[1] = el;
                      }}
                      className={`${styles.jFile} ${styles.jFilePdf}`}
                    >
                      <div className={styles.jFileArt}>
                        <span>PDF</span>
                      </div>
                      <div>
                        <b>Worksheet</b>
                        <small>PDF file</small>
                      </div>
                    </div>

                    <div
                      ref={(el) => {
                        sourceRefs.current[2] = el;
                      }}
                      className={`${styles.jFile} ${styles.jFileAudio}`}
                    >
                      <div className={styles.jFileArt}>
                        <span className={styles.jSoundBars} aria-hidden="true">
                          {Array.from({ length: 9 }, (_, bi) => (
                            <i
                              key={bi}
                              style={{
                                height: `${Math.max(15, voiceWave9[bi * 3] ?? 30)}%`,
                              }}
                            />
                          ))}
                        </span>
                      </div>
                      <div>
                        <b>Voice note</b>
                        <small>Audio file</small>
                      </div>
                    </div>

                    <div
                      ref={(el) => {
                        sourceRefs.current[3] = el;
                      }}
                      className={`${styles.jFile} ${styles.jFileLink}`}
                    >
                      <div className={styles.jFileArt}>
                        <span aria-hidden="true">↗</span>
                      </div>
                      <div>
                        <b>AAOS article</b>
                        <small>Web link</small>
                      </div>
                    </div>
                  </div>

                  <div className={styles.jChatExample}>
                    <div className={styles.jChatline}>
                      <b>Your question</b>
                      <span aria-hidden="true">{intakeStatus}</span>
                    </div>
                    <div className={styles.jAttached} aria-hidden="true">
                      {["Spine.jpg", "Worksheet.pdf", "Voice.m4a"].map(
                        (pill, pi) => (
                          <span
                            key={pill}
                            ref={(el) => {
                              targetRefs.current[pi] = el;
                            }}
                            style={intakeTransforms[pi]}
                          >
                            {pill}
                          </span>
                        )
                      )}
                    </div>
                    <span
                      ref={(el) => {
                        targetRefs.current[3] = el;
                      }}
                      style={intakeTransforms[3]}
                      className={styles.jUrl}
                      aria-hidden="true"
                    >
                      orthoinfo.aaos.org/…/herniated-disk
                    </span>
                    <div className={styles.jPrompt}>
                      <p>Why can a problem in my back make my leg hurt?</p>
                      <span
                        className={styles.jSend}
                        aria-hidden="true"
                        style={{ transform: `scale(${sendScale})` }}
                      >
                        {intakeSent ? "✓" : "↑"}
                      </span>
                    </div>
                  </div>

                  <div className={styles.jReceipt}>
                    <i aria-hidden="true" />
                    <span>{INTAKE_NOTES[intakeNoteIdx]}</span>
                  </div>

                  <p className={styles.sr}>
                    A spine image, worksheet and voice recording attach to the
                    chat. An article link is pasted as text. The learner sends
                    the question with these materials to start a lesson.
                  </p>
                </div>
              )}

              {/* Steps 1..4: Figure + Card */}
              {step >= 1 && step <= 4 && (
                <>
                  <div ref={figureRef} className={styles.jFigure}>
                    <div
                      ref={spineHostRef}
                      hidden={activeArt !== "spine"}
                      className={styles.jObject}
                      style={
                        step === 3 && activeArt === "spine"
                          ? ({ transform: `scale(${spineScale})` } as CSSProperties)
                          : undefined
                      }
                    >
                      <F13Artwork
                        name="lumbar"
                        highlightedPart={highlightedPart}
                        faintClassName={styles.jFaint}
                        interactiveParts={
                          step === 2 ? GUIDE_DATA.parts : undefined
                        }
                        onSelectPart={
                          step === 2
                            ? (partKey, trigger) =>
                                openPartModal(partKey, trigger, false)
                            : undefined
                        }
                        svgLabel="Parts of the lower spine"
                      />
                    </div>

                    <div
                      ref={insideHostRef}
                      hidden={activeArt !== "inside"}
                      className={styles.jObject}
                      style={
                        step === 3 && activeArt === "inside"
                          ? ({ transform: `scale(${spineScale})` } as CSSProperties)
                          : undefined
                      }
                    >
                      <F13Artwork name="disctop" />
                    </div>

                    {step === 1 && listening && (
                      <div className={styles.jWave} aria-hidden="true">
                        {lessonWave32.map((h, wi) => {
                          const spoken =
                            wi / lessonWave32.length <=
                            Math.min(1, t / lessonClipDur);
                          return (
                            <i
                              key={wi}
                              className={spoken ? styles.jWaveSpoken : undefined}
                              style={{ height: `${Math.max(15, h)}%` }}
                            />
                          );
                        })}
                      </div>
                    )}

                    {figureTag && (
                      <span className={styles.jTag}>{figureTag}</span>
                    )}

                    {showPartCue && (
                      <button
                        ref={cueRef}
                        type="button"
                        aria-label="Tap here to explore outer ring"
                        aria-haspopup="dialog"
                        className={`${styles.partCue} ${
                          cueDemonstrating ? styles.partCueDemonstrating : ""
                        }`}
                        style={
                          cuePos
                            ? {
                                left: `${cuePos.left}px`,
                                top: `${cuePos.top}px`,
                              }
                            : { left: "44%", top: "42%" }
                        }
                        onClick={() => openPartModal(INITIAL_PART, cueRef.current)}
                      >
                        <i aria-hidden="true" />
                        <span>Tap here</span>
                      </button>
                    )}

                    {showPartPeek && (
                      <aside
                        aria-label="Example part explanation"
                        className={`${styles.partPaper} ${styles.partExample}`}
                      >
                        <div className={styles.partHead}>
                          <span>Voice guide</span>
                          <button
                            type="button"
                            className={styles.partClose}
                            aria-label="Close part explanation"
                            onClick={() => {
                              setPeekDismissed(true);
                              requestAnimationFrame(() => {
                                cueRef.current?.focus({ preventScroll: true });
                              });
                            }}
                          >
                            ×
                          </button>
                        </div>
                        <h4>{GUIDE_DATA.parts[INITIAL_PART]}</h4>
                        <blockquote>
                          {`“${GUIDE_DATA.clips[`q-${INITIAL_PART}`].text}”`}
                        </blockquote>
                        <p className={styles.partAnswer}>
                          {GUIDE_DATA.clips[`a-${INITIAL_PART}`].text}
                        </p>
                        <button
                          type="button"
                          className={styles.partListen}
                          aria-pressed="false"
                          onClick={() =>
                            openPartModal(INITIAL_PART, cueRef.current, true)
                          }
                        >
                          <span className={styles.jSpeakerIcon} aria-hidden="true">
                            <i />
                          </span>
                          <span>Hear audio</span>
                        </button>
                      </aside>
                    )}
                  </div>

                  <div className={styles.jCard}>
                    <span className={styles.jCardSpeaker}>{cardSpeaker}</span>
                    <h3 ref={cardHeadingRef} tabIndex={-1}>
                      {cardHeading}
                    </h3>
                    {cardSub && <p>{cardSub}</p>}

                    {step === 2 && (
                      <div>
                        <label className={styles.jPartpick}>
                          <span>Find a part</span>
                          <select
                            aria-label="Find a part"
                            defaultValue=""
                            onChange={handlePartPickChange}
                          >
                            <option value="">Choose a part…</option>
                            {Object.entries(GUIDE_DATA.parts).map(
                              ([partKey, label]) => (
                                <option key={partKey} value={partKey}>
                                  {label}
                                </option>
                              )
                            )}
                          </select>
                        </label>
                      </div>
                    )}

                    {step === 4 && (
                      <div className={styles.quizActions}>
                        {effectiveQuizPhase === "question" &&
                          currentQuiz.options.map((opt, oi) => (
                            <button
                              key={opt}
                              type="button"
                              onClick={() => handleQuizAnswer(oi)}
                            >
                              {opt}
                            </button>
                          ))}

                        {effectiveQuizPhase === "retry" && (
                          <button
                            type="button"
                            onClick={() => {
                              setQuizManual(true);
                              freezeTour();
                              setQuizPhase("question");
                              requestAnimationFrame(() => {
                                cardHeadingRef.current?.focus({
                                  preventScroll: true,
                                });
                              });
                            }}
                          >
                            Try again
                          </button>
                        )}

                        {effectiveQuizPhase === "won" && (
                          <>
                            <button
                              type="button"
                              onClick={() => {
                                setQuizManual(true);
                                freezeTour();
                                if (effectiveQuizIndex === 0) {
                                  setQuizIndex(1);
                                  setQuizPhase("question");
                                  requestAnimationFrame(() => {
                                    cardHeadingRef.current?.focus({
                                      preventScroll: true,
                                    });
                                  });
                                } else {
                                  selectStep(5);
                                }
                              }}
                            >
                              {effectiveQuizIndex === 0
                                ? "Next checkpoint →"
                                : "Share this lesson →"}
                            </button>
                            {effectiveQuizIndex === 1 && (
                              <button
                                type="button"
                                onClick={() => {
                                  setQuizManual(true);
                                  freezeTour();
                                  setQuizIndex(0);
                                  setQuizPoints(0);
                                  setQuizStreak(0);
                                  setQuizPhase("question");
                                  requestAnimationFrame(() => {
                                    cardHeadingRef.current?.focus({
                                      preventScroll: true,
                                    });
                                  });
                                }}
                              >
                                Try again from zero
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    )}

                    {step === 1 && (
                      <>
                        <button
                          type="button"
                          className={styles.jListen}
                          aria-pressed={listening}
                          onClick={() => {
                            if (listening) {
                              setListening(false);
                              stopLessonAudio();
                            } else {
                              setAudioFallbackNote("");
                              setListening(true);
                              setHoldEnd(true);
                              setPlaying(true);
                              setT(0);
                              WonderMotion.play(spineHostRef.current);
                            }
                          }}
                        >
                          <span
                            className={styles.jSpeakerIcon}
                            aria-hidden="true"
                          >
                            <i />
                          </span>
                          <span>{listening ? "Mute audio" : "Hear audio"}</span>
                        </button>
                        <small className={styles.jBlockNote}>
                          {cardBlockNote}
                        </small>
                      </>
                    )}
                  </div>
                </>
              )}

              {/* Step 5: Share walkthrough (local demo only) */}
              {step === 5 && (
                <section
                  aria-label="How friends join a shared lesson (sample demo)"
                  className={styles.shareFlow}
                >
                  <small>
                    {
                      [
                        "1 / 3 · Sample invitation",
                        "2 / 3 · Sample nickname step",
                        "3 / 3 · Sample leaderboard preview",
                      ][effectiveShareStage]
                    }
                  </small>

                  {effectiveShareStage === 0 && (
                    <section>
                      <span className={styles.shareInitial}>M</span>
                      <h3>Mila sent you a lesson.</h3>
                      <p>Inside a spinal disc · sample invite walkthrough</p>
                      <button
                        type="button"
                        onClick={() => {
                          setShareManual(true);
                          freezeTour();
                          setShareStage(1);
                          setShareNickInput("");
                          setShareNickError("");
                          requestAnimationFrame(() => {
                            guestInputRef.current?.focus();
                          });
                        }}
                      >
                        Open sample invite →
                      </button>
                    </section>
                  )}

                  {effectiveShareStage === 1 && (
                    <section>
                      <h3>What should we call you?</h3>
                      <p>
                        Each visitor picks a nickname for that lesson’s
                        checkpoints. (Walkthrough preview — no data is saved.)
                      </p>
                      <form onSubmit={handleGuestSubmit} noValidate>
                        <label htmlFor="demo-guest-name">Sample nickname</label>
                        <div>
                          <input
                            ref={guestInputRef}
                            id="demo-guest-name"
                            maxLength={24}
                            autoComplete="off"
                            placeholder="e.g. Alex"
                            value={effectiveShareInput}
                            onFocus={() => {
                              if (!shareManual) {
                                setShareManual(true);
                                freezeTour();
                              }
                            }}
                            onChange={(e) => {
                              setShareManual(true);
                              setShareNickInput(e.target.value);
                              setShareNickError("");
                            }}
                          />
                          <button type="submit">Preview board →</button>
                        </div>
                        {shareNickError && (
                          <p role="alert" className={styles.error}>
                            {shareNickError}
                          </p>
                        )}
                      </form>
                    </section>
                  )}

                  {effectiveShareStage === 2 && (
                    <section className={styles.miniPlay}>
                      <div className={styles.miniScreen}>
                        <b ref={guestHeadingRef} tabIndex={-1}>
                          {`${effectiveShareNick}’s sample`}
                        </b>
                        <div ref={playArtRef} className={styles.miniPlayArt}>
                          <F13Artwork name="lumbar" />
                        </div>
                        <small>Inside a spinal disc (demo)</small>
                      </div>
                      <SampleRankBoard
                        playerName={effectiveShareNick}
                        clockSeconds={effectiveShareClock}
                        caption="Sample leaderboard"
                      />
                    </section>
                  )}
                </section>
              )}
            </div>

            {/* Accessible Part Explanation Dialog */}
            <dialog
              ref={dialogRef}
              aria-labelledby="part-modal-title"
              className={`${styles.partPaper} ${styles.partModal}`}
              onClose={() => {
                stopPartAudio();
                setModalPart(null);
                restoreTour();
              }}
              onClick={handleDialogBackdropClick}
            >
              {modalPart && GUIDE_DATA.parts[modalPart] && (
                <>
                  <div className={styles.partHead}>
                    <span>Voice guide · Sample demo</span>
                    <button
                      type="button"
                      className={styles.partClose}
                      aria-label="Close part explanation"
                      onClick={closePartModal}
                    >
                      ×
                    </button>
                  </div>
                  <h3 id="part-modal-title">{GUIDE_DATA.parts[modalPart]}</h3>
                  <blockquote>
                    {`“${GUIDE_DATA.clips[`q-${modalPart}`].text}”`}
                  </blockquote>
                  <p className={styles.partAnswer}>
                    {GUIDE_DATA.clips[`a-${modalPart}`].text}
                  </p>
                  <button
                    type="button"
                    className={styles.partListen}
                    aria-pressed={modalSpeaking}
                    onClick={() => {
                      if (modalSpeaking) {
                        stopPartAudio();
                      } else {
                        hearModalPart(modalPart);
                      }
                    }}
                  >
                    <span className={styles.jSpeakerIcon} aria-hidden="true">
                      <i />
                    </span>
                    <span>{modalSpeaking ? "Mute audio" : "Hear audio"}</span>
                  </button>
                </>
              )}
            </dialog>

            <div className={styles.jFoot}>
              <div className={styles.jTrack} aria-hidden="true">
                <i style={{ transform: `scaleX(${progressRatio})` }} />
              </div>
              <div className={styles.jControls}>
                <button
                  type="button"
                  onClick={() => {
                    if (!playing && t >= dur) {
                      selectStep((step + 1) % CHAPTERS.length, true);
                    } else if (!playing && (step === 4 || step === 5)) {
                      selectStep(step, true);
                    } else {
                      setPlaying((prev) => !prev);
                    }
                  }}
                >
                  {playing ? "Pause tour" : "Play tour"}
                </button>
                <button
                  type="button"
                  onClick={() => selectStep(step, true)}
                >
                  Replay step
                </button>
                <button
                  type="button"
                  className={styles.jNextBtn}
                  onClick={() => selectStep((step + 1) % CHAPTERS.length)}
                >
                  {step === CHAPTERS.length - 1
                    ? "First step ↺"
                    : "Next step →"}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
