"use client";

import { useEffect, useRef, useSyncExternalStore } from "react";
import { usePlayerStore } from "@/lib/player-store";
import { useSessionStore } from "@/lib/session-store";
import type {
  ExplainerFailedEvent,
  ExplainerReadyEvent,
  SourceRef,
} from "@/lib/types";
import { sanitizeSources } from "./safe-url";

/** Preview duration (~1.5 s) before a notification card collapses into the bell dock (#95). */
export const NOTIFICATION_PREVIEW_MS = 1500;
/** Short arrival highlight (~1.6 s) on the sidebar Bonus Level Ready card (#130). */
export const SIDEBAR_BONUS_HIGHLIGHT_MS = 1600;
const BELL_PULSE_MS = 650;

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return Boolean(window.matchMedia("(prefers-reduced-motion: reduce)")?.matches);
}

export interface RenderingJob {
  jobId: string;
  etaSeconds?: number | null;
  label?: string;
}

export type LessonNotificationKind =
  | "bonus_ready"
  | "bonus_failed"
  | "render_offer"
  | "sources";

export interface LessonNotificationItem {
  id: string;
  kind: LessonNotificationKind;
  createdAt: number;
  title?: string | null;
  text?: string | null;
  etaSeconds?: number | null;
  readyEvent?: ExplainerReadyEvent;
  failedEvent?: ExplainerFailedEvent;
  sources?: SourceRef[];
}

interface NotificationStoreSnapshot {
  items: LessonNotificationItem[];
  renderingJobs: RenderingJob[];
  previewItemId: string | null;
  sidebarBonusItemId: string | null;
  sidebarHighlightActive: boolean;
  expanded: boolean;
  pulsing: boolean;
  pulseSeq: number;
  researchEnabled: boolean;
  dockHostCount: number;
  bonusSidebarHostCount: number;
}

const INITIAL_SNAPSHOT: NotificationStoreSnapshot = {
  items: [],
  renderingJobs: [],
  previewItemId: null,
  sidebarBonusItemId: null,
  sidebarHighlightActive: false,
  expanded: false,
  pulsing: false,
  pulseSeq: 0,
  researchEnabled: true,
  dockHostCount: 0,
  bonusSidebarHostCount: 0,
};

let snapshot: NotificationStoreSnapshot = { ...INITIAL_SNAPSHOT };
const listeners = new Set<() => void>();
let previewTimer: ReturnType<typeof setTimeout> | null = null;
let pulseTimer: ReturnType<typeof setTimeout> | null = null;
let sidebarHighlightTimer: ReturnType<typeof setTimeout> | null = null;
let watchNowHandler: ((event: ExplainerReadyEvent) => void) | null = null;

function emit(): void {
  for (const fn of [...listeners]) {
    fn();
  }
}

function clearTimers(): void {
  if (previewTimer !== null) {
    clearTimeout(previewTimer);
    previewTimer = null;
  }
  if (pulseTimer !== null) {
    clearTimeout(pulseTimer);
    pulseTimer = null;
  }
  if (sidebarHighlightTimer !== null) {
    clearTimeout(sidebarHighlightTimer);
    sidebarHighlightTimer = null;
  }
}

export function subscribeLessonNotifications(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getLessonNotificationsSnapshot(): NotificationStoreSnapshot {
  return snapshot;
}

export function useLessonNotifications(): NotificationStoreSnapshot {
  return useSyncExternalStore(
    subscribeLessonNotifications,
    getLessonNotificationsSnapshot,
    () => INITIAL_SNAPSHOT
  );
}

const EMPTY_RENDERING_JOBS: readonly RenderingJob[] = [];

export function getNotificationRenderingJobs(): readonly RenderingJob[] {
  return snapshot.renderingJobs;
}

export function useNotificationRenderingJobs(): readonly RenderingJob[] {
  return useSyncExternalStore(
    subscribeLessonNotifications,
    getNotificationRenderingJobs,
    () => EMPTY_RENDERING_JOBS
  );
}

export function resetLessonNotifications(): void {
  clearTimers();
  snapshot = {
    ...INITIAL_SNAPSHOT,
    dockHostCount: snapshot.dockHostCount,
    bonusSidebarHostCount: snapshot.bonusSidebarHostCount,
  };
  emit();
}

export function registerBonusReadySidebarHost(): () => void {
  snapshot = {
    ...snapshot,
    bonusSidebarHostCount: snapshot.bonusSidebarHostCount + 1,
    previewItemId:
      snapshot.previewItemId &&
      snapshot.items.find((i) => i.id === snapshot.previewItemId)?.kind ===
        "bonus_ready"
        ? null
        : snapshot.previewItemId,
  };
  emit();
  return () => {
    snapshot = {
      ...snapshot,
      bonusSidebarHostCount: Math.max(0, snapshot.bonusSidebarHostCount - 1),
    };
    emit();
  };
}

export function useBonusReadySidebarHost(): void {
  useEffect(() => registerBonusReadySidebarHost(), []);
}

export function dismissSidebarBonusCard(): void {
  if (!snapshot.sidebarBonusItemId && !snapshot.sidebarHighlightActive) {
    return;
  }
  if (sidebarHighlightTimer !== null) {
    clearTimeout(sidebarHighlightTimer);
    sidebarHighlightTimer = null;
  }
  snapshot = {
    ...snapshot,
    sidebarBonusItemId: null,
    sidebarHighlightActive: false,
  };
  emit();
}

export function ensureBonusReadyNotification(event: ExplainerReadyEvent): void {
  const id = event.job_id || `ready-${Date.now()}`;
  if (
    snapshot.items.some((item) => item.id === id && item.kind === "bonus_ready")
  ) {
    return;
  }
  pushLessonNotification({
    id,
    kind: "bonus_ready",
    title: event.title,
    readyEvent: event,
    sources: event.sources,
  });
}

export function registerNotificationWatchHandler(
  handler: ((event: ExplainerReadyEvent) => void) | null
): void {
  watchNowHandler = handler;
}

export function setNotificationResearchEnabled(enabled: boolean): void {
  if (snapshot.researchEnabled === enabled) return;
  snapshot = { ...snapshot, researchEnabled: enabled };
  emit();
}

export function syncNotificationRenderingJobs(jobs: RenderingJob[]): void {
  const prev = snapshot.renderingJobs;
  if (
    prev.length === jobs.length &&
    prev.every(
      (j, idx) =>
        j.jobId === jobs[idx]?.jobId &&
        j.etaSeconds === jobs[idx]?.etaSeconds &&
        j.label === jobs[idx]?.label
    )
  ) {
    return;
  }
  snapshot = { ...snapshot, renderingJobs: [...jobs] };
  emit();
}

export function pushLessonNotification(
  item: Omit<LessonNotificationItem, "createdAt">,
  options?: { previewMs?: number }
): void {
  const previewMs = options?.previewMs ?? NOTIFICATION_PREVIEW_MS;
  const isDuplicateBonusReady =
    item.kind === "bonus_ready" &&
    snapshot.items.some(
      (existing) => existing.id === item.id && existing.kind === "bonus_ready"
    );

  if (isDuplicateBonusReady) {
    const updatedItems = snapshot.items.map((existing) =>
      existing.id === item.id
        ? {
            ...existing,
            ...item,
            sources: item.sources?.length ? item.sources : existing.sources,
          }
        : existing
    );
    snapshot = {
      ...snapshot,
      items: updatedItems,
    };
    emit();
    return;
  }

  const entry: LessonNotificationItem = {
    ...item,
    createdAt: Date.now(),
  };

  const filtered = snapshot.items.filter((existing) => existing.id !== entry.id);
  const nextPulseSeq = snapshot.pulseSeq + 1;

  if (previewTimer !== null) {
    clearTimeout(previewTimer);
    previewTimer = null;
  }
  if (pulseTimer !== null) {
    clearTimeout(pulseTimer);
    pulseTimer = null;
  }

  const suppressFloatingPreview =
    entry.kind === "bonus_ready" && snapshot.bonusSidebarHostCount > 0;
  const shouldShowPreview =
    !suppressFloatingPreview && !snapshot.expanded && previewMs > 0;

  let nextSidebarBonusId = snapshot.sidebarBonusItemId;
  let nextSidebarHighlight = snapshot.sidebarHighlightActive;
  if (entry.kind === "bonus_ready" && entry.readyEvent) {
    nextSidebarBonusId = entry.id;
    nextSidebarHighlight = true;
    if (sidebarHighlightTimer !== null) {
      clearTimeout(sidebarHighlightTimer);
      sidebarHighlightTimer = null;
    }
  }

  snapshot = {
    ...snapshot,
    items: [entry, ...filtered],
    previewItemId: shouldShowPreview ? entry.id : null,
    sidebarBonusItemId: nextSidebarBonusId,
    sidebarHighlightActive: nextSidebarHighlight,
    pulsing: true,
    pulseSeq: nextPulseSeq,
  };
  emit();

  pulseTimer = setTimeout(() => {
    pulseTimer = null;
    if (snapshot.pulsing) {
      snapshot = { ...snapshot, pulsing: false };
      emit();
    }
  }, BELL_PULSE_MS);

  if (entry.kind === "bonus_ready" && entry.readyEvent) {
    sidebarHighlightTimer = setTimeout(() => {
      sidebarHighlightTimer = null;
      if (snapshot.sidebarHighlightActive) {
        snapshot = { ...snapshot, sidebarHighlightActive: false };
        emit();
      }
    }, SIDEBAR_BONUS_HIGHLIGHT_MS);
  }

  if (shouldShowPreview) {
    previewTimer = setTimeout(() => {
      previewTimer = null;
      if (snapshot.previewItemId === entry.id) {
        snapshot = { ...snapshot, previewItemId: null };
        emit();
      }
    }, previewMs);
  }
}

export function dismissLessonNotification(id: string): void {
  const nextItems = snapshot.items.filter((item) => item.id !== id);
  const nextPreview = snapshot.previewItemId === id ? null : snapshot.previewItemId;
  const clearingSidebar = snapshot.sidebarBonusItemId === id;
  const nextSidebarId = clearingSidebar ? null : snapshot.sidebarBonusItemId;
  const nextSidebarHighlight = clearingSidebar
    ? false
    : snapshot.sidebarHighlightActive;
  const nextExpanded = nextItems.length === 0 ? false : snapshot.expanded;
  if (
    nextItems.length === snapshot.items.length &&
    nextPreview === snapshot.previewItemId &&
    nextSidebarId === snapshot.sidebarBonusItemId &&
    nextExpanded === snapshot.expanded
  ) {
    return;
  }
  if (clearingSidebar && sidebarHighlightTimer !== null) {
    clearTimeout(sidebarHighlightTimer);
    sidebarHighlightTimer = null;
  }
  snapshot = {
    ...snapshot,
    items: nextItems,
    previewItemId: nextPreview,
    sidebarBonusItemId: nextSidebarId,
    sidebarHighlightActive: nextSidebarHighlight,
    expanded: nextExpanded,
  };
  emit();
}

export function setNotificationsExpanded(expanded: boolean): void {
  if (snapshot.expanded === expanded && (!expanded || !snapshot.previewItemId)) {
    return;
  }
  if (expanded && previewTimer !== null) {
    clearTimeout(previewTimer);
    previewTimer = null;
  }
  snapshot = {
    ...snapshot,
    expanded,
    previewItemId: expanded ? null : snapshot.previewItemId,
  };
  emit();
}

function registerDockHost(): () => void {
  snapshot = { ...snapshot, dockHostCount: snapshot.dockHostCount + 1 };
  emit();
  return () => {
    snapshot = {
      ...snapshot,
      dockHostCount: Math.max(0, snapshot.dockHostCount - 1),
    };
    emit();
  };
}

export interface RenderingChipProps {
  jobs: RenderingJob[];
}

/**
 * Compact Field Guide status chip shown in the bell dock while an on-demand
 * bonus level renders in the background as the lesson keeps playing.
 */
export function RenderingChip({ jobs }: RenderingChipProps) {
  if (jobs.length === 0) return null;
  const primary = jobs[0];

  return (
    <div
      data-testid="rendering-chip"
      role="status"
      aria-live="polite"
      className="inline-flex items-center gap-1.5 rounded-full border border-fg-forest/45 bg-fg-sheet px-2.5 py-1 font-label text-[10px] font-semibold text-fg-forest shadow-[2px_3px_0_rgba(36,86,66,0.09)]"
    >
      <span className="h-2 w-2 shrink-0 rounded-full bg-fg-ochre ring-1 ring-fg-forest/40 animate-pulse" />
      <span>rendering…</span>
      {primary?.etaSeconds ? (
        <span className="text-[10px] text-fg-muted">~{primary.etaSeconds}s</span>
      ) : null}
      {jobs.length > 1 ? (
        <span className="rounded-full bg-fg-ochre/45 px-1.5 text-[10px] font-bold text-fg-forest">
          +{jobs.length - 1}
        </span>
      ) : null}
    </div>
  );
}

export interface SpokenOfferBannerProps {
  text: string | null;
  etaSeconds?: number | null;
  sources?: SourceRef[];
  researchEnabled?: boolean;
  onDismiss: () => void;
}

export function SpokenOfferBanner({
  text,
  etaSeconds,
  sources,
  researchEnabled = true,
  onDismiss,
}: SpokenOfferBannerProps) {
  if (!text) return null;
  const safeSources = researchEnabled ? sanitizeSources(sources) : [];

  return (
    <div
      data-testid="render-offer-banner"
      role="status"
      aria-live="polite"
      className="rounded-xl border border-fg-line bg-fg-sheet p-3 text-xs text-fg-ink shadow-[3px_5px_0_rgba(36,86,66,0.09)]"
    >
      <div className="flex items-start justify-between gap-2.5">
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-1.5">
            <span className="inline-flex items-center gap-1 rounded-[4px] border border-fg-forest/25 bg-fg-ochre/55 px-1.5 py-0.5 font-label text-[10px] font-bold uppercase tracking-wider text-fg-forest">
              <span className="h-1.5 w-1.5 rounded-full bg-fg-forest animate-pulse" />
              Drawing Bonus Plate
            </span>
            {etaSeconds ? (
              <span className="font-label text-[10px] text-fg-muted">
                ~{etaSeconds}s
              </span>
            ) : null}
          </div>
          <p className="leading-snug text-fg-ink">{text}</p>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss message"
          className="grid h-6 w-6 shrink-0 place-items-center rounded-md border border-fg-line/80 bg-fg-paper text-xs font-bold text-fg-muted transition hover:border-fg-forest hover:text-fg-ink"
        >
          ×
        </button>
      </div>

      {safeSources.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5 border-t border-fg-line/60 pt-2">
          {safeSources.map((src) => (
            <a
              key={src.safeUrl}
              href={src.safeUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="rounded-md border border-[#9fb9a9] bg-fg-paper px-2 py-0.5 font-label text-[10px] font-semibold text-fg-forest transition hover:border-fg-forest hover:bg-fg-ochre/25"
            >
              Learn more: {src.title} ↗
            </a>
          ))}
        </div>
      )}
    </div>
  );
}

export interface BonusReadyToastProps {
  event: ExplainerReadyEvent;
  researchEnabled: boolean;
  highlighted?: boolean;
  onWatchNow: (event: ExplainerReadyEvent) => void;
  onKeepWatching?: () => void;
  onDismiss: () => void;
}

/**
 * Field Guide card for `explainer.ready`:
 * - "Your bonus level is ready: it plays after this scene" (when `!placement.at_end`)
 * - "Your bonus level is ready: it plays at the end" (when `placement.at_end`)
 * with `Watch now`, `Keep watching`, `Learn more` links, and dismiss (`×`).
 */
export function BonusReadyToast({
  event,
  researchEnabled,
  highlighted = false,
  onWatchNow,
  onKeepWatching,
  onDismiss,
}: BonusReadyToastProps) {
  const headline = event.placement?.at_end
    ? "Your bonus level is ready: it plays at the end"
    : "Your bonus level is ready: it plays after this scene";
  const safeSources = researchEnabled ? sanitizeSources(event.sources) : [];
  const reducedMotion = prefersReducedMotion();

  const highlightStyleClass = highlighted
    ? reducedMotion
      ? "border-fg-forest ring-2 ring-fg-ochre/75"
      : "border-fg-forest bg-[#faf4de] ring-2 ring-fg-ochre/85 transition-all duration-500"
    : "border-fg-forest/40 bg-fg-sheet transition-colors duration-300";

  return (
    <div
      data-testid="bonus-ready-toast"
      data-highlighted={highlighted ? "true" : "false"}
      role="status"
      aria-live="polite"
      className={`rounded-xl border p-3 text-xs text-fg-ink shadow-[3px_5px_0_rgba(36,86,66,0.10)] ${highlightStyleClass}`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="rounded-[4px] border border-fg-forest/25 bg-fg-ochre/65 px-1.5 py-0.5 font-label text-[10px] font-bold uppercase tracking-wider text-fg-forest">
              ★ Bonus Level Ready
            </span>
            {event.title && (
              <span className="truncate font-heading text-xs font-bold text-fg-forest">
                {event.title}
              </span>
            )}
          </div>
          <p className="font-medium leading-snug text-fg-ink">{headline}</p>
        </div>

        <button
          type="button"
          data-testid="bonus-dismiss-btn"
          onClick={onDismiss}
          aria-label="Dismiss bonus ready notification"
          className="grid h-6 w-6 shrink-0 place-items-center rounded-md border border-fg-line/80 bg-fg-paper text-xs font-bold text-fg-muted transition hover:border-fg-forest hover:text-fg-ink"
        >
          ×
        </button>
      </div>

      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-testid="bonus-watch-now-btn"
          onClick={() => onWatchNow(event)}
          className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-fg-forest bg-fg-forest px-3 py-1.5 font-body text-xs font-bold text-fg-sheet shadow-[0_2px_0_#183a2c] transition hover:bg-[#1c4434]"
        >
          ▶ Watch now
        </button>
        <button
          type="button"
          data-testid="bonus-keep-watching-btn"
          onClick={onKeepWatching ?? onDismiss}
          className="inline-flex items-center justify-center rounded-lg border border-[#8c9a8b] bg-fg-sheet px-2.5 py-1.5 font-body text-xs font-semibold text-fg-forest transition hover:border-fg-forest hover:bg-fg-ochre/20"
        >
          Keep watching
        </button>
      </div>

      {safeSources.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5 border-t border-fg-line/60 pt-2">
          {safeSources.map((src) => (
            <a
              key={src.safeUrl}
              href={src.safeUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="rounded-md border border-[#9fb9a9] bg-fg-paper px-2 py-0.5 font-label text-[10px] font-semibold text-fg-forest transition hover:border-fg-forest hover:bg-fg-ochre/25"
            >
              Learn more: {src.title} ↗
            </a>
          ))}
        </div>
      )}
    </div>
  );
}

export interface BonusReadySidebarSlotProps {
  onAfterAction?: () => void;
}

/**
 * Right-sidebar slot mounted below Selected Part / Create dive-in in `ControlsPanel.tsx` (#130).
 * Keeps the "★ Bonus Level Ready" card completely off the video stage so hovering the drawing
 * is never interrupted, while the notification bell keeps its badge count.
 */
export function BonusReadySidebarSlot({
  onAfterAction,
}: BonusReadySidebarSlotProps) {
  const {
    items,
    sidebarBonusItemId,
    sidebarHighlightActive,
    researchEnabled,
  } = useLessonNotifications();

  const status = usePlayerStore((s) => s.status);
  const activeBranchPart = usePlayerStore((s) => s.activeBranchPart);
  const startBranch = usePlayerStore((s) => s.startBranch);

  const activeItem = sidebarBonusItemId
    ? (items.find(
        (item) =>
          item.id === sidebarBonusItemId &&
          item.kind === "bonus_ready" &&
          Boolean(item.readyEvent)
      ) ?? null)
    : null;

  const readyEvent = activeItem?.readyEvent ?? null;
  const targetKey = readyEvent ? readyEvent.part_key || readyEvent.job_id : null;
  const isPlayingThisBonus = Boolean(
    readyEvent &&
      status === "branch" &&
      (activeBranchPart === targetKey || activeBranchPart === readyEvent.job_id)
  );

  const shouldRender = Boolean(
    activeItem && readyEvent && status !== "ended" && !isPlayingThisBonus
  );

  const handleWatchNow = (event: ExplainerReadyEvent) => {
    if (activeItem) {
      dismissLessonNotification(activeItem.id);
    } else {
      dismissSidebarBonusCard();
    }
    setNotificationsExpanded(false);
    onAfterAction?.();
    if (watchNowHandler) {
      watchNowHandler(event);
    } else {
      startBranch(event.part_key || event.job_id);
    }
  };

  const handleKeepWatching = () => {
    // Dismiss the sidebar card while preserving the notification item in the bell count
    dismissSidebarBonusCard();
    onAfterAction?.();
  };

  const handleClose = () => {
    dismissSidebarBonusCard();
  };

  return (
    <div
      data-testid="controls-bonus-ready-slot"
      data-empty={shouldRender ? "false" : "true"}
      className={shouldRender ? "border-t border-fg-line/80 pt-3" : "hidden"}
    >
      {shouldRender && readyEvent ? (
        <BonusReadyToast
          event={readyEvent}
          researchEnabled={researchEnabled}
          highlighted={sidebarHighlightActive}
          onWatchNow={handleWatchNow}
          onKeepWatching={handleKeepWatching}
          onDismiss={handleClose}
        />
      ) : null}
    </div>
  );
}

export interface BonusFailedToastProps {
  event: ExplainerFailedEvent;
  researchEnabled: boolean;
  onDismiss: () => void;
}

export function BonusFailedToast({
  event,
  researchEnabled,
  onDismiss,
}: BonusFailedToastProps) {
  const safeSources = researchEnabled ? sanitizeSources(event.sources) : [];

  return (
    <div
      data-testid="bonus-failed-toast"
      role="alert"
      className="rounded-xl border border-fg-russet/45 bg-fg-sheet p-3 text-xs text-fg-ink shadow-[3px_5px_0_rgba(36,86,66,0.09)]"
    >
      <div className="flex items-start justify-between gap-2.5">
        <div className="space-y-1">
          <p className="font-heading text-xs font-bold text-fg-russet">
            Sorry — I couldn’t finish drawing that bonus level right now.
          </p>
          {event.message && (
            <p className="text-[11px] leading-snug text-fg-muted">
              {event.message}
            </p>
          )}
        </div>
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss bonus failed notification"
          className="grid h-6 w-6 shrink-0 place-items-center rounded-md border border-fg-line/80 bg-fg-paper text-xs font-bold text-fg-muted transition hover:border-fg-forest hover:text-fg-ink"
        >
          ×
        </button>
      </div>

      {safeSources.length > 0 && (
        <div className="mt-2 border-t border-fg-line/60 pt-2">
          <span className="block font-label text-[10px] uppercase tracking-wider text-fg-muted">
            Learn more while you watch:
          </span>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {safeSources.map((src) => (
              <a
                key={src.safeUrl}
                href={src.safeUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="rounded-md border border-[#9fb9a9] bg-fg-paper px-2 py-0.5 font-label text-[10px] font-semibold text-fg-forest transition hover:border-fg-forest hover:bg-fg-ochre/25"
              >
                Learn more: {src.title} ↗
              </a>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function NotificationEntryCard({
  item,
  researchEnabled,
  onWatchNow,
  onDismiss,
}: {
  item: LessonNotificationItem;
  researchEnabled: boolean;
  onWatchNow: (event: ExplainerReadyEvent, itemId: string) => void;
  onDismiss: (id: string) => void;
}) {
  if (item.kind === "bonus_ready" && item.readyEvent) {
    return (
      <BonusReadyToast
        event={item.readyEvent}
        researchEnabled={researchEnabled}
        onWatchNow={(ev) => onWatchNow(ev, item.id)}
        onDismiss={() => onDismiss(item.id)}
      />
    );
  }

  if (item.kind === "bonus_failed" && item.failedEvent) {
    return (
      <BonusFailedToast
        event={item.failedEvent}
        researchEnabled={researchEnabled}
        onDismiss={() => onDismiss(item.id)}
      />
    );
  }

  if (item.kind === "sources") {
    const safeSources = researchEnabled ? sanitizeSources(item.sources) : [];
    if (safeSources.length === 0) return null;
    return (
      <div
        data-testid="sources-notification-card"
        className="rounded-xl border border-fg-line bg-fg-sheet p-3 text-xs text-fg-ink shadow-[3px_5px_0_rgba(36,86,66,0.09)]"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="font-label text-[10px] font-bold uppercase tracking-wider text-fg-forest">
            Field Sources
          </span>
          <button
            type="button"
            onClick={() => onDismiss(item.id)}
            aria-label="Dismiss sources notification"
            className="grid h-6 w-6 place-items-center rounded-md border border-fg-line/80 bg-fg-paper text-xs font-bold text-fg-muted hover:border-fg-forest hover:text-fg-ink"
          >
            ×
          </button>
        </div>
        <div className="mt-2 flex flex-wrap gap-1.5">
          {safeSources.map((src) => (
            <a
              key={src.safeUrl}
              href={src.safeUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="rounded-md border border-[#9fb9a9] bg-fg-paper px-2 py-0.5 font-label text-[10px] font-semibold text-fg-forest hover:border-fg-forest hover:bg-fg-ochre/25"
            >
              Learn more: {src.title} ↗
            </a>
          ))}
        </div>
      </div>
    );
  }

  return (
    <SpokenOfferBanner
      text={item.text ?? null}
      etaSeconds={item.etaSeconds}
      sources={item.sources}
      researchEnabled={researchEnabled}
      onDismiss={() => onDismiss(item.id)}
    />
  );
}

export interface NotificationBellDockProps {
  /** True when rendered as a fallback by `VoiceLayer` outside `LessonShell` (e.g. standalone tests or `/play/[slug]`). */
  standalone?: boolean;
}

/**
 * Field Guide notification bell dock positioned next to the stage (never inside the video):
 * - Shows a transient ~1.5 s preview card for new bonus levels / render offers / sources,
 *   then collapses into a round bell button with a red count badge.
 * - Click the bell -> expands the list of notifications (`Watch now`, `Learn more`, dismiss).
 * - Click outside or press `Escape` -> collapses.
 */
export function NotificationBellDock({
  standalone = false,
}: NotificationBellDockProps) {
  const {
    items,
    renderingJobs,
    previewItemId,
    expanded,
    pulsing,
    researchEnabled,
    bonusSidebarHostCount,
  } = useLessonNotifications();

  const status = usePlayerStore((s) => s.status);
  const startBranch = usePlayerStore((s) => s.startBranch);
  const panelOpen = useSessionStore((s) => s.panelOpen);

  const dockRef = useRef<HTMLDivElement | null>(null);

  // Register primary dock host when mounted inside LessonShell so VoiceLayer doesn't duplicate it
  useEffect(() => {
    if (standalone) return;
    return registerDockHost();
  }, [standalone]);

  // Collapse expanded list on outside click or Escape
  useEffect(() => {
    if (!expanded) return;
    function onPointerDown(ev: MouseEvent) {
      if (dockRef.current && !dockRef.current.contains(ev.target as Node)) {
        setNotificationsExpanded(false);
      }
    }
    function onKeyDown(ev: KeyboardEvent) {
      if (ev.key === "Escape") {
        ev.stopPropagation();
        setNotificationsExpanded(false);
      }
    }
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [expanded]);

  const count = items.length;
  const candidatePreview =
    !expanded && previewItemId && status !== "ended" && status !== "quiz"
      ? (items.find((item) => item.id === previewItemId) ?? null)
      : null;
  const previewItem =
    candidatePreview &&
    candidatePreview.kind === "bonus_ready" &&
    bonusSidebarHostCount > 0
      ? null
      : candidatePreview;

  const handleWatchNow = (event: ExplainerReadyEvent, itemId: string) => {
    dismissLessonNotification(itemId);
    setNotificationsExpanded(false);
    if (watchNowHandler) {
      watchNowHandler(event);
    } else {
      startBranch(event.part_key || event.job_id);
    }
  };

  // Align popover rightward over the Controls panel when open so 0 px of the video stage is covered
  const popoverAlignClass =
    !standalone && panelOpen
      ? "right-0 lg:left-0 lg:right-auto"
      : "right-0";

  return (
    <div
      ref={dockRef}
      data-testid="notification-bell-dock"
      data-player-ui="true"
      className={
        standalone
          ? "pointer-events-auto fixed right-3 top-3 z-40 flex flex-col items-end gap-2"
          : "pointer-events-auto relative z-30 order-first flex shrink-0 items-center justify-end gap-2 px-3 pt-2 lg:order-none lg:w-12 lg:flex-col lg:items-center lg:justify-start lg:px-0 lg:pt-3 lg:pr-2"
      }
    >
      {/* Round Field Guide bell button + red count badge */}
      <div className="relative flex flex-col items-center gap-1.5">
        <button
          type="button"
          data-testid="notification-bell-button"
          data-pulsing={pulsing ? "true" : "false"}
          data-count={count}
          aria-expanded={expanded}
          aria-haspopup="dialog"
          aria-label={
            count > 0
              ? `Notifications (${count})`
              : "Notifications"
          }
          title={
            count > 0
              ? `${count} notification${count === 1 ? "" : "s"}`
              : "No new notifications"
          }
          onClick={() => setNotificationsExpanded(!expanded)}
          className={`relative grid h-10 w-10 place-items-center rounded-full border bg-fg-sheet text-fg-forest shadow-[2px_3px_0_rgba(36,86,66,0.10)] transition ${
            expanded
              ? "border-fg-forest bg-fg-ochre/30"
              : count > 0
                ? "border-fg-forest/65 hover:border-fg-forest hover:bg-fg-ochre/25"
                : "border-[#b7baaa] text-fg-muted hover:border-fg-forest hover:text-fg-forest"
          } ${pulsing ? "scale-110 ring-4 ring-fg-russet/25" : "scale-100"}`}
        >
          <svg
            viewBox="0 0 24 24"
            width={18}
            height={18}
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
            <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
          </svg>

          {count > 0 && (
            <span
              data-testid="notification-bell-badge"
              className="absolute -right-1 -top-1 inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full border border-fg-sheet bg-[#c43225] px-1 font-label text-[10px] font-bold leading-none tabular-nums text-fg-sheet shadow-sm"
            >
              {count > 99 ? "99+" : count}
            </span>
          )}
        </button>

        {/* Compact background rendering indicator docked right beneath the bell */}
        {status !== "ended" && <RenderingChip jobs={renderingJobs} />}
      </div>

      {/* ~1.5 s transient preview card before collapsing into the bell */}
      {previewItem && (
        <div
          data-testid="notification-preview"
          className={`absolute top-12 z-50 w-[min(316px,calc(100vw-1.5rem))] ${popoverAlignClass}`}
        >
          <NotificationEntryCard
            item={previewItem}
            researchEnabled={researchEnabled}
            onWatchNow={handleWatchNow}
            onDismiss={dismissLessonNotification}
          />
        </div>
      )}

      {/* Expanded notification list on bell click */}
      {expanded && (
        <div
          data-testid="notification-bell-panel"
          role="dialog"
          aria-label="Lesson notifications"
          className={`absolute top-12 z-50 flex max-h-[min(420px,calc(100dvh-9rem))] w-[min(320px,calc(100vw-1.5rem))] flex-col overflow-hidden rounded-xl border border-fg-line bg-fg-paper shadow-[4px_6px_0_rgba(36,86,66,0.12),0_16px_32px_-12px_rgba(35,54,45,0.22)] ${popoverAlignClass}`}
        >
          <div className="flex items-center justify-between gap-2 border-b border-fg-line bg-fg-sheet px-3 py-2">
            <div className="flex items-center gap-1.5">
              <span className="font-heading text-xs font-bold text-fg-ink">
                Field Dispatches
              </span>
              {count > 0 && (
                <span className="rounded-full bg-[#c43225]/12 px-1.5 py-0.5 font-label text-[10px] font-bold text-[#c43225]">
                  {count}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => setNotificationsExpanded(false)}
              aria-label="Close notifications"
              className="rounded-md px-1.5 py-0.5 font-label text-[11px] font-semibold text-fg-muted hover:bg-fg-paper hover:text-fg-ink"
            >
              Close
            </button>
          </div>

          <div className="flex flex-col gap-2 overflow-y-auto p-2.5">
            {items.length === 0 ? (
              <p className="rounded-lg border border-dashed border-fg-line bg-fg-sheet px-3 py-4 text-center text-xs text-fg-muted">
                Bonus dive-ins and source notes appear here without covering the
                plate.
              </p>
            ) : (
              items.map((item) => (
                <NotificationEntryCard
                  key={item.id}
                  item={item}
                  researchEnabled={researchEnabled}
                  onWatchNow={handleWatchNow}
                  onDismiss={dismissLessonNotification}
                />
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}
