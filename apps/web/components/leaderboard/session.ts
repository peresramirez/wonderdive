import type { PlayerInfo } from "@/lib/types";

export interface JoinedLessonSession {
  lessonId: string;
  slug: string;
  player: PlayerInfo;
}

const sessionsByLesson = new Map<string, JoinedLessonSession>();
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of [...listeners]) {
    listener();
  }
}

/**
 * Stores the current browser window's joined player session in per-window memory
 * (never shared `localStorage`, so two windows in fixture mode keep distinct
 * "You" identities while sharing leaderboard scores).
 */
export function setJoinedSession(session: JoinedLessonSession): void {
  sessionsByLesson.set(session.lessonId, session);
  notifyListeners();
}

export function getJoinedSession(lessonId: string): JoinedLessonSession | null {
  return sessionsByLesson.get(lessonId) ?? null;
}

export function clearJoinedSessions(): void {
  if (sessionsByLesson.size === 0) return;
  sessionsByLesson.clear();
  notifyListeners();
}

export function subscribeJoinedSession(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
