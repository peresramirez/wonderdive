"use client";

import { useEffect } from "react";
import {
  closeHowItWasMade,
  formatSandboxVerdict,
  usePlateProofStore,
  type ActivePlateProofSnapshot,
} from "./HowItWasMade.model";
import styles from "./HowItWasMade.module.css";

export interface HowItWasMadeProps {
  /** Optional explicit snapshot (defaults to active player snapshot). */
  snapshot?: ActivePlateProofSnapshot | null;
  /** Optional explicit open boolean (defaults to store `open`). */
  open?: boolean;
  /** Optional close callback (defaults to `closeHowItWasMade()`). */
  onClose?: () => void;
}

/**
 * Compact Field Guide provenance panel rendered NEXT to the 16:9 vector stage
 * (never over the drawing):
 *   1. F13 vector (plate)
 *   2. Gemini animation code (first lines, monospace, read-only, escaped text)
 *   3. Google DeepMind sandbox verdict (checks passed, ms)
 *   4. Gradium voice
 *
 * Pressing `Escape` closes the panel cleanly.
 */
export function HowItWasMade({
  snapshot: snapshotProp,
  open: openProp,
  onClose,
}: HowItWasMadeProps) {
  const storeSnapshot = usePlateProofStore((s) => s.snapshot);
  const storeOpen = usePlateProofStore((s) => s.open);

  const snapshot = snapshotProp !== undefined ? snapshotProp : storeSnapshot;
  const isOpen = openProp !== undefined ? openProp : storeOpen;

  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (onClose) {
          onClose();
        } else {
          closeHowItWasMade();
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [isOpen, onClose]);

  if (!isOpen || !snapshot) {
    return null;
  }

  const handleClose = () => {
    if (onClose) {
      onClose();
    } else {
      closeHowItWasMade();
    }
  };

  const { provenance } = snapshot;
  const { checksLabel, timingLabel } = formatSandboxVerdict(provenance);
  const durationSec =
    snapshot.durationMs > 0 ? (snapshot.durationMs / 1000).toFixed(1) : null;

  return (
    <aside
      id="how-it-was-made-panel"
      data-testid="how-it-was-made"
      data-player-ui="true"
      aria-label="How it was made"
      onClick={(e) => e.stopPropagation()}
      onPointerMove={(e) => e.stopPropagation()}
      className={styles.panel}
    >
      <header className={styles.header}>
        <div className={styles.headerTitleWrap}>
          <span className={styles.eyebrow}>
            {snapshot.plateNumberLabel} · Provenance
          </span>
          <h3 className={styles.title}>How it was made</h3>
        </div>

        <button
          type="button"
          data-testid="how-it-was-made-close"
          aria-label="Close How it was made (Esc)"
          title="Close (Esc)"
          onClick={handleClose}
          className={styles.closeBtn}
        >
          ×
        </button>
      </header>

      <ol className={styles.pipeline}>
        {/* 1. F13 vector (plate) */}
        <li data-testid="how-step-f13" className={styles.step}>
          <div className={styles.stepTop}>
            <span className={styles.stepName}>1 · F13 vector (plate)</span>
            {snapshot.partsCount > 0 && (
              <span className={styles.stepBadge}>
                {snapshot.partsCount}{" "}
                {snapshot.partsCount === 1 ? "part" : "parts"}
              </span>
            )}
          </div>
          <p className={styles.stepDesc}>
            {snapshot.f13Request
              ? `“${snapshot.f13Request}”`
              : `${snapshot.plateTitle} vector diagram`}
          </p>
        </li>

        {/* 2. Gemini animation code (first lines, monospace, read-only, escaped text) */}
        <li data-testid="how-step-gemini" className={styles.step}>
          <div className={styles.stepTop}>
            <span className={styles.stepName}>2 · Gemini animation code</span>
            {provenance.model && (
              <span className={styles.stepBadge}>{provenance.model}</span>
            )}
          </div>
          {provenance.summary && (
            <p className={styles.stepDesc}>{provenance.summary}</p>
          )}
          <pre
            data-testid="how-code-snippet"
            tabIndex={0}
            aria-label="Read-only Gemini animation code preview"
            className={styles.codeBlock}
          >
            <code>
              {snapshot.codePreviewLines.length > 0
                ? snapshot.codePreviewLines.join("\n")
                : "// Verified api.loop(t => …) motion script"}
            </code>
          </pre>
          {snapshot.totalCodeLines > snapshot.codePreviewLines.length && (
            <span className={styles.codeFootnote}>
              Showing first {snapshot.codePreviewLines.length} of{" "}
              {snapshot.totalCodeLines} lines · read-only
            </span>
          )}
        </li>

        {/* 3. Sandbox verdict (checks passed, ms) */}
        <li data-testid="how-step-sandbox" className={styles.step}>
          <div className={styles.stepTop}>
            <span className={styles.stepName}>3 · Sandbox verdict</span>
            <span className={styles.verdictBadge}>✓ Verified</span>
          </div>
          <p
            data-testid="how-sandbox-verdict"
            className={styles.stepDescStrong}
          >
            {checksLabel}
            {timingLabel ? ` · ${timingLabel}` : ""}
          </p>
          <p className={styles.stepSubtle}>
            Screened &amp; executed in Google DeepMind sandbox
          </p>
        </li>

        {/* 4. Gradium voice */}
        <li data-testid="how-step-gradium" className={styles.step}>
          <div className={styles.stepTop}>
            <span className={styles.stepName}>4 · Gradium voice</span>
            {durationSec && (
              <span className={styles.stepBadge}>{durationSec} s</span>
            )}
          </div>
          <p className={styles.stepDesc}>
            {snapshot.audioUrl
              ? snapshot.captionWordCount > 0
                ? `Narrated audio · ${snapshot.captionWordCount} synced words`
                : "Narrated audio stream ready"
              : "Caption-timed narration"}
          </p>
        </li>
      </ol>

      <footer className={styles.footer}>
        <span>Press Esc to close</span>
      </footer>
    </aside>
  );
}

export default HowItWasMade;
