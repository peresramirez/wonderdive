import answersHeartFixture from "@/fixtures/answers.json";
import demoHeartAnswers from "@/fixtures/demo/heart/answers.json";
import demoPhotosynthesisAnswers from "@/fixtures/demo/photosynthesis/answers.json";
import demoVolcanoAnswers from "@/fixtures/demo/volcano/answers.json";
import { ApiClientError, submitQuizAnswer } from "@/lib/api";
import { getApiBaseUrl, isFixtureMode } from "@/lib/env";
import type { MistakeReplayCoords } from "@/lib/mistakes-store";
import { getSupabaseBrowserClient } from "@/lib/supabase";
import type {
  AnswersFixture,
  ApiErrorResponse,
  CannedQuizResult,
  Checkpoint,
  LessonResponse,
  QuizAnswerRequest,
  QuizAnswerResponse,
} from "@/lib/types";

export const MAX_QUIZ_ANSWER_CHARS = 80;

const CANNED_QUIZ_CATALOG: Record<string, CannedQuizResult> = {
  ...(answersHeartFixture as unknown as AnswersFixture).quiz,
  ...(demoHeartAnswers as unknown as AnswersFixture).quiz,
  ...(demoVolcanoAnswers as unknown as AnswersFixture).quiz,
  ...(demoPhotosynthesisAnswers as unknown as AnswersFixture).quiz,
};

/**
 * Treats learner quiz input strictly as plain data: strips ASCII/Unicode
 * control characters, trims whitespace, and enforces the 80-char API contract cap.
 */
export function sanitizeQuizAnswer(raw: string): string {
  return raw
    .replace(/\p{Cc}/gu, " ")
    .trim()
    .slice(0, MAX_QUIZ_ANSWER_CHARS);
}

export function createAttemptId(quizId: string): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `att-${quizId}-${rand}`.slice(0, 128);
}

async function buildLiveAuthHeaders(): Promise<Record<string, string>> {
  const supabase = getSupabaseBrowserClient();
  if (!supabase) return {};
  try {
    const { data } = await supabase.auth.getSession();
    const token = data.session?.access_token;
    return token ? { Authorization: `Bearer ${token}` } : {};
  } catch {
    return {};
  }
}

/**
 * Submits a checkpoint answer:
 * - Fixture mode (`NEXT_PUBLIC_API_BASE_URL` unset): delegates to `submitQuizAnswer`
 *   in `lib/api.ts` so canned fixture grading and live BroadcastChannel leaderboard
 *   updates stay unified.
 * - Live mode: sends `POST /v1/quiz/answer` with `{ quiz_id, attempt_id, answer, ms }`,
 *   falling back to `POST /v1/quiz/{quiz_id}/answer` if only the path-param route is mounted.
 */
export async function gradeCheckpointAnswer(
  quizId: string,
  input: { answer: string; ms?: number; attemptId?: string }
): Promise<QuizAnswerResponse> {
  const cleanedAnswer = sanitizeQuizAnswer(input.answer);
  if (!cleanedAnswer) {
    throw new ApiClientError("Please choose or type an answer first.", {
      code: "empty_answer",
      status: 400,
    });
  }

  const clampedMs = Math.min(
    600_000,
    Math.max(0, Math.round(input.ms ?? 0))
  );
  const payload: QuizAnswerRequest = {
    quiz_id: quizId,
    attempt_id: input.attemptId ?? createAttemptId(quizId),
    answer: cleanedAnswer,
    ms: clampedMs,
  };

  if (isFixtureMode()) {
    return submitQuizAnswer(quizId, payload);
  }

  const baseUrl = getApiBaseUrl();
  const authHeaders = await buildLiveAuthHeaders();
  const response = await fetch(`${baseUrl}/v1/quiz/answer`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      ...authHeaders,
    },
    body: JSON.stringify(payload),
  });

  if (response.status === 404 || response.status === 405) {
    return submitQuizAnswer(quizId, payload);
  }

  if (!response.ok) {
    let errorBody: ApiErrorResponse | null = null;
    try {
      errorBody = (await response.json()) as ApiErrorResponse;
    } catch {
      // Non-JSON error response
    }
    throw new ApiClientError(
      errorBody?.error?.message ?? `Quiz grading failed (${response.status})`,
      {
        code: errorBody?.error?.code ?? `http_${response.status}`,
        status: response.status,
        requestId: errorBody?.request_id,
      }
    );
  }

  return (await response.json()) as QuizAnswerResponse;
}

function normalizeForMatch(value: string): string {
  return value
    .toLowerCase()
    .replace(/[-_]+/g, " ")
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/^(?:the|a|an)\s+/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

function capitalizeSentence(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

function stripFeedbackBoilerplate(raw: string): string {
  let text = raw.replace(/\p{Cc}/gu, " ").replace(/\s+/g, " ").trim();
  if (!text) return "";

  text = text
    .replace(
      /^(?:not\s+quite|close|almost|nice\s+try|good\s+try|spot\s+on|exactly\s+right|great\s+recall)\s*(?:[—–:!.,-]+\s*)?/i,
      ""
    )
    .replace(
      /\s*(?:let['’]s\s+(?:take\s+another\s+quick\s+look|rewind[^.!?]*)|rewinding\s+to\s+[^.!?]*)[.!?]*$/i,
      ""
    )
    .replace(/\s*\(\+\d+\s*streak\s*bonus!?\)[.!?]*$/i, "")
    .replace(/\s*[—–-]+\s*\+\d+\s*xp!?[.!?]*$/i, "")
    .trim();

  // Drop trivial "X is right" one-liners that don't actually explain why
  if (/^.+?\s+is\s+(?:right|correct)[.!?]*$/i.test(text)) {
    return "";
  }

  const formatted = capitalizeSentence(text);
  if (!formatted) return "";
  return /[.!?]$/.test(formatted) ? formatted : `${formatted}.`;
}

function firstSentence(raw: string | null | undefined): string {
  if (!raw) return "";
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  const match = cleaned.match(/^[^.!?]+[.!?]/);
  return (match ? match[0] : cleaned).slice(0, 200).trim();
}

export interface ResolvedCheckpointMissDetails {
  rightAnswer: string;
  why: string;
  chapterTitle: string;
  replay: MistakeReplayCoords;
}

/**
 * Resolves the right answer, a concise one-line `why`, chapter title, and replay
 * coordinates for a missed or timed-out checkpoint across offline fixtures,
 * cached stage demos, and live lessons.
 */
export function resolveCheckpointOutcomeDetails(params: {
  checkpoint: Checkpoint;
  lesson: LessonResponse | null;
  graded?: QuizAnswerResponse | null;
  chosenAnswer?: string | null;
}): ResolvedCheckpointMissDetails {
  const { checkpoint, lesson, graded, chosenAnswer } = params;
  const catalogEntry = CANNED_QUIZ_CATALOG[checkpoint.quiz_id] ?? null;

  const fallbackSceneIdx =
    graded?.replay?.scene_idx ??
    checkpoint.replay?.scene_idx ??
    checkpoint.about_scene ??
    0;

  const requestedSegIdx =
    graded?.replay?.segment_idx ?? checkpoint.replay?.segment_idx ?? null;

  const matchedSegment =
    (requestedSegIdx !== null
      ? lesson?.segments.find((seg) => seg.idx === requestedSegIdx)
      : undefined) ??
    lesson?.segments.find((seg) => seg.scene === fallbackSceneIdx);

  const replaySegmentIdx =
    requestedSegIdx ?? matchedSegment?.idx ?? fallbackSceneIdx;
  const replaySceneIdx = matchedSegment?.scene ?? fallbackSceneIdx;
  const replayTime =
    graded?.replay?.t ??
    checkpoint.replay?.t ??
    (matchedSegment ? matchedSegment.start_ms / 1000 : 0);

  const replayScene =
    lesson?.scenes.find((s) => s.idx === replaySceneIdx) ??
    lesson?.scenes[replaySceneIdx] ??
    lesson?.scenes.find((s) => s.idx === checkpoint.about_scene) ??
    lesson?.scenes[checkpoint.about_scene] ??
    null;

  const chapterTitle = replayScene?.title ?? `Chapter ${replaySceneIdx + 1}`;
  const replay: MistakeReplayCoords = {
    scene_idx: replaySceneIdx,
    segment_idx: replaySegmentIdx,
    t: replayTime,
  };

  // 1. Resolve right answer
  const chosenNorm = normalizeForMatch(chosenAnswer ?? "");
  let rightAnswer = "";

  // Check optional future-proof server field if ever present
  const gradedRecord = (graded ?? null) as Record<string, unknown> | null;
  const explicitServerAnswer =
    typeof gradedRecord?.right_answer === "string"
      ? gradedRecord.right_answer
      : typeof gradedRecord?.correct_answer === "string"
        ? gradedRecord.correct_answer
        : "";

  if (explicitServerAnswer.trim()) {
    rightAnswer = explicitServerAnswer.trim();
  } else if (catalogEntry && catalogEntry.accepted_answers.length > 0) {
    const acceptedNorms = catalogEntry.accepted_answers.map(normalizeForMatch);
    const matchingOption = checkpoint.options.find((opt) =>
      acceptedNorms.includes(normalizeForMatch(opt))
    );
    rightAnswer =
      matchingOption ?? capitalizeSentence(catalogEntry.accepted_answers[0]);
  } else {
    const candidateOptions = checkpoint.options.filter(
      (opt) => normalizeForMatch(opt) !== chosenNorm
    );
    const feedbackLower = (graded?.feedback ?? "").toLowerCase();

    const mentionedInFeedback = candidateOptions.find((opt) => {
      const norm = normalizeForMatch(opt);
      return norm.length >= 3 && feedbackLower.includes(norm);
    });

    const diveNorm = replayScene?.dive_into
      ? normalizeForMatch(replayScene.dive_into)
      : "";
    const matchedByDive = diveNorm
      ? candidateOptions.find((opt) => normalizeForMatch(opt) === diveNorm)
      : undefined;

    const sceneCorpus = [
      matchedSegment?.narration ?? "",
      replayScene?.narration ?? "",
      ...(replayScene?.parts.map((p) => `${p.name} ${p.note}`) ?? []),
    ]
      .join(" ")
      .toLowerCase();

    const matchedInScene = candidateOptions.find((opt) => {
      const norm = normalizeForMatch(opt);
      return norm.length >= 3 && sceneCorpus.includes(norm);
    });

    if (mentionedInFeedback) {
      rightAnswer = mentionedInFeedback;
    } else if (matchedByDive) {
      rightAnswer = matchedByDive;
    } else if (matchedInScene) {
      rightAnswer = matchedInScene;
    } else if (candidateOptions.length > 0) {
      rightAnswer = candidateOptions[0];
    } else {
      // Short-answer checkpoint without options
      const matchedPart = replayScene?.parts.find((p) => {
        const pNorm = normalizeForMatch(p.name);
        return (
          pNorm !== chosenNorm &&
          pNorm.length >= 3 &&
          (feedbackLower.includes(pNorm) || sceneCorpus.includes(pNorm))
        );
      });
      if (matchedPart) {
        rightAnswer = matchedPart.name;
      } else if (replayScene?.dive_into) {
        rightAnswer = capitalizeSentence(
          replayScene.dive_into.replace(/[-_]+/g, " ")
        );
      } else {
        const snippet = firstSentence(matchedSegment?.narration ?? replayScene?.narration);
        rightAnswer = snippet
          ? snippet.replace(/[.!?]+$/, "").slice(0, 80)
          : chapterTitle;
      }
    }
  }

  // 2. Resolve one-line `why`
  let why = "";
  if (graded?.feedback) {
    why = stripFeedbackBoilerplate(graded.feedback);
  }
  if (!why && catalogEntry) {
    why =
      stripFeedbackBoilerplate(catalogEntry.correct.feedback) ||
      stripFeedbackBoilerplate(catalogEntry.wrong.feedback);
  }
  if (!why) {
    const rightNorm = normalizeForMatch(rightAnswer);
    const matchingPart =
      replayScene?.parts.find(
        (p) =>
          normalizeForMatch(p.name) === rightNorm ||
          normalizeForMatch(p.part_key) === rightNorm
      ) ??
      lesson?.parts.find(
        (p) =>
          normalizeForMatch(p.name) === rightNorm ||
          normalizeForMatch(p.part_key) === rightNorm
      );
    if (matchingPart?.note) {
      why = firstSentence(matchingPart.note);
    }
  }
  if (!why) {
    why =
      firstSentence(matchedSegment?.narration) ||
      firstSentence(replayScene?.narration) ||
      `Covered in ${chapterTitle}.`;
  }

  return {
    rightAnswer,
    why: why.slice(0, 220),
    chapterTitle,
    replay,
  };
}

export interface QuizReviewRequestItem {
  quiz_id: string;
  chosen_answer: string;
}

export interface QuizReviewExplanationItem {
  quiz_id: string;
  explanation: string;
  cached?: boolean;
}

export interface QuizReviewResponsePayload {
  explanations: QuizReviewExplanationItem[];
}

function buildFixtureReviewExplanation(input: {
  quizId: string;
  chosenAnswer: string;
  rightAnswer?: string;
  why?: string;
}): string {
  const chosen = sanitizeQuizAnswer(input.chosenAnswer) || "time up";
  const isTimeUp = chosen.toLowerCase() === "time up";
  const right = (input.rightAnswer ?? "").trim() || "the right option";
  const baseWhy = (input.why ?? "").trim();

  if (input.quizId === "quiz-heart-1") {
    if (isTimeUp) {
      return "The left atrium receives oxygen-rich blood returning from the lungs through the pulmonary veins. Ten seconds goes fast when four chamber names look alike on the diagram. Hint: Lungs feed Left first.";
    }
    return `The left atrium receives oxygen-rich blood returning from the lungs via the pulmonary veins. ${chosen} is tempting because it sits right beside it in the heart, though body veins drain into the right side. Hint: Lungs feed Left first.`;
  }

  if (input.quizId === "quiz-heart-2") {
    if (isTimeUp) {
      return "The inner membrane holds ATP synthase along its deep cristae folds to manufacture ATP. Ten seconds flies by when scanning multi-word cell barriers. Hint: Inner folds = inner power plant.";
    }
    return `The inner membrane houses the ATP-making machines along its folded cristae. ${chosen} is a tempting neighbour inside the cell, but only the folded inner barrier spins ATP synthase. Hint: Inner folds = inner power plant.`;
  }

  const core = baseWhy.replace(/[.!?]+$/, "");
  if (isTimeUp) {
    return `${core || `${right} is the key structure here`}. The 10-second clock ran out before you locked an answer in. Hint: Spot ${right} first when rewatching.`;
  }
  return `${core || `${right} performs this exact role`}. ${chosen} is an easy mix-up from the same diagram, so anchor on ${right} next time.`;
}

/**
 * Fetches tailored `<= 60`-word mistake explanations (`POST /v1/quiz/review`) once
 * when the EndScreen opens. Rejects on live HTTP error so the caller keeps the
 * stored one-line `why`.
 */
export async function reviewMissedQuizzes(
  mistakes: Array<{
    quizId: string;
    chosenAnswer: string;
    rightAnswer?: string;
    why?: string;
  }>
): Promise<Record<string, string>> {
  if (mistakes.length === 0) return {};

  if (isFixtureMode()) {
    const out: Record<string, string> = {};
    for (const m of mistakes) {
      out[m.quizId] = buildFixtureReviewExplanation(m);
    }
    return out;
  }

  const baseUrl = getApiBaseUrl();
  const authHeaders = await buildLiveAuthHeaders();
  const payload: { mistakes: QuizReviewRequestItem[] } = {
    mistakes: mistakes.slice(0, 12).map((m) => ({
      quiz_id: m.quizId,
      chosen_answer: sanitizeQuizAnswer(m.chosenAnswer) || "time up",
    })),
  };

  const response = await fetch(`${baseUrl}/v1/quiz/review`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      ...authHeaders,
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    throw new ApiClientError(`Quiz review failed (${response.status})`, {
      code: `http_${response.status}`,
      status: response.status,
    });
  }

  const data = (await response.json()) as QuizReviewResponsePayload;
  const map: Record<string, string> = {};
  if (Array.isArray(data.explanations)) {
    for (const item of data.explanations) {
      if (
        item &&
        typeof item.quiz_id === "string" &&
        typeof item.explanation === "string" &&
        item.explanation.trim()
      ) {
        map[item.quiz_id] = item.explanation.trim();
      }
    }
  }
  return map;
}
