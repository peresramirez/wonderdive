"use client";

import { useEffect, type ReactNode } from "react";
import {
  clearPendingConfirmCard,
  dispatchVoiceCommand,
  getPendingConfirmCard,
  getVoicePillActive,
  setPendingConfirmCard,
  setVoicePillActive,
  subscribePendingConfirmCard,
  subscribeTalkToAI,
  subscribeVoiceCommand,
  subscribeVoicePillActive,
  triggerTalkToAI,
  usePendingConfirmCard,
  useVoicePillActive,
  type TalkToAIRequest,
} from "./ConfirmCardBridge";

export {
  clearPendingConfirmCard,
  dispatchVoiceCommand,
  getPendingConfirmCard,
  getVoicePillActive,
  setPendingConfirmCard,
  setVoicePillActive,
  subscribePendingConfirmCard,
  subscribeTalkToAI,
  subscribeVoiceCommand,
  subscribeVoicePillActive,
  triggerTalkToAI,
  usePendingConfirmCard,
  useVoicePillActive,
  type TalkToAIRequest,
};

export interface ConfirmCardAction {
  id?: string;
  /** Headline shown on the confirmation card, e.g. "Dive into D2 · Tricuspid valve?" */
  title: string;
  /** Optional helper line explaining what happens next. */
  subtitle?: string | null;
  /** Optional short badge label, e.g. "D2". */
  badge?: string | null;
  /** Primary accept button label (default: "▶ Start dive"). */
  confirmLabel?: string;
  /** Secondary dismiss button label (default: "Not now"). */
  cancelLabel?: string;
  /** Visual accent style. */
  variant?: "dive" | "create" | "default";
  onConfirm: () => void;
  onCancel: () => void;
}

export interface ConfirmCardProps {
  action: ConfirmCardAction;
}

/**
 * Confirmation card rendered in the Controls panel slot (built for #62's
 * voice-triggered "Dive into D2?" confirmation flow).
 * Supports Enter (confirm) and Escape (cancel) shortcuts when not typing in an input.
 */
export function ConfirmCard({ action }: ConfirmCardProps) {
  const {
    title,
    subtitle = null,
    badge = null,
    confirmLabel = "▶ Start dive",
    cancelLabel = "Not now",
    variant = "dive",
    onConfirm,
    onCancel,
  } = action;

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        onConfirm();
      } else if (e.key === "Escape") {
        e.preventDefault();
        onCancel();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onCancel, onConfirm]);

  const isCreate = variant === "create";

  return (
    <div
      data-testid="confirm-card"
      role="alertdialog"
      aria-label={title}
      className={`rounded-xl border p-3 shadow-[3px_5px_0_rgba(36,86,66,0.09)] ${
        isCreate
          ? "border-fg-forest/40 bg-[#faf6e8]"
          : "border-fg-forest/45 bg-fg-sheet"
      }`}
    >
      <div className="flex items-start gap-2">
        {badge && (
          <span className="mt-0.5 inline-flex shrink-0 items-center justify-center rounded-[4px] border border-fg-forest/25 bg-fg-ochre/75 px-1.5 py-0.5 font-label text-[10px] font-bold text-fg-forest">
            {badge}
          </span>
        )}
        <div className="min-w-0 flex-1">
          <p className="font-heading text-xs font-bold leading-snug text-fg-ink">
            {title}
          </p>
          {subtitle && (
            <p className="mt-0.5 text-[11px] leading-snug text-fg-muted">
              {subtitle}
            </p>
          )}
        </div>
      </div>

      <div className="mt-2.5 flex items-center gap-1.5">
        <button
          type="button"
          data-testid="confirm-card-accept"
          onClick={onConfirm}
          className="flex-1 rounded-lg border border-fg-forest bg-fg-forest px-3 py-1.5 font-body text-xs font-bold text-fg-sheet shadow-[0_2px_0_#183a2c] transition hover:bg-[#1c4434]"
        >
          {confirmLabel}
        </button>
        <button
          type="button"
          data-testid="confirm-card-cancel"
          onClick={onCancel}
          className="rounded-lg border border-[#8c9a8b] bg-fg-sheet px-3 py-1.5 font-body text-xs font-semibold text-fg-forest transition hover:border-fg-forest hover:bg-fg-ochre/25"
        >
          {cancelLabel}
        </button>
      </div>
      <p className="mt-1.5 text-right font-label text-[9px] text-fg-muted">
        Enter to confirm · Esc to cancel
      </p>
    </div>
  );
}

export interface ConfirmCardSlotProps {
  action?: ConfirmCardAction | null;
  children?: ReactNode;
}

/**
 * Mount point inside ControlsPanel for confirmation cards (e.g. #62 "Dive into D2?").
 * Reads `action` prop first, falling back to the shared ConfirmCard bridge populated by `VoiceLayer`.
 */
export function ConfirmCardSlot({ action = null, children }: ConfirmCardSlotProps) {
  const bridgedAction = usePendingConfirmCard();
  const effectiveAction = action ?? bridgedAction;
  const hasContent = Boolean(children || effectiveAction);

  return (
    <div
      data-testid="controls-confirm-slot"
      data-empty={hasContent ? "false" : "true"}
      aria-live="polite"
      className={hasContent ? "w-full" : "empty:hidden"}
    >
      {children ?? (effectiveAction ? <ConfirmCard action={effectiveAction} /> : null)}
    </div>
  );
}

export default ConfirmCard;
