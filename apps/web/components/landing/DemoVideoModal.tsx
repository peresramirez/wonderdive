"use client";

import {
  useEffect,
  useId,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { createPortal } from "react-dom";
import styles from "./LandingPage.module.css";

export const DEMO_VIDEO_VIMEO_ID = "1250995306";
export const DEMO_VIDEO_PAGE_URL = `https://vimeo.com/${DEMO_VIDEO_VIMEO_ID}`;
export const DEMO_VIDEO_EMBED_URL = `https://player.vimeo.com/video/${DEMO_VIDEO_VIMEO_ID}?dnt=1`;
export const DEMO_VIDEO_TITLE = "Wonderdive — 2-minute demo video";

export interface DemoVideoModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
}

function getFocusableElements(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  return Array.from(
    container.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), iframe, [tabindex]:not([tabindex="-1"])'
    )
  );
}

export function DemoVideoModal({ open, onClose }: DemoVideoModalProps) {
  const titleId = useId();
  const descId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) return;

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const raf = requestAnimationFrame(() => {
      closeBtnRef.current?.focus();
    });

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };

    const onFocusIn = (event: FocusEvent) => {
      const target = event.target as Node | null;
      if (target && dialogRef.current && !dialogRef.current.contains(target)) {
        closeBtnRef.current?.focus();
      }
    };

    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("focusin", onFocusIn);
    return () => {
      cancelAnimationFrame(raf);
      document.body.style.overflow = prevOverflow;
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("focusin", onFocusIn);
    };
  }, [open, onClose]);

  if (!open) return null;

  function handleDialogKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Tab") return;
    const focusable = getFocusableElements(dialogRef.current);
    if (focusable.length === 0) return;

    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement as HTMLElement | null;

    if (event.shiftKey) {
      if (!active || active === first || !dialogRef.current?.contains(active)) {
        event.preventDefault();
        last?.focus();
      }
    } else if (
      !active ||
      active === last ||
      !dialogRef.current?.contains(active)
    ) {
      event.preventDefault();
      first?.focus();
    }
  }

  function handleBackdropClick(event: ReactMouseEvent<HTMLDivElement>) {
    if (event.target === event.currentTarget) {
      onClose();
    }
  }

  const content = (
    <div
      data-testid="demo-video-backdrop"
      data-no-rub=""
      onClick={handleBackdropClick}
      className={`field-guide ${styles.videoModalBackdrop}`}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        data-testid="demo-video-modal"
        onKeyDown={handleDialogKeyDown}
        className={styles.videoModalSheet}
      >
        <div className={styles.demoModalHeader}>
          <div className={styles.demoModalTitleWrap}>
            <span className={styles.demoModalEyebrow}>
              Field Guide · Official 2-minute walkthrough
            </span>
            <h2 id={titleId} className={styles.demoModalHeading}>
              Watch <em>Wonderdive</em> in 2 minutes
            </h2>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            data-testid="demo-video-close"
            aria-label="Close 2-minute demo video"
            onClick={onClose}
            className={styles.demoModalClose}
          >
            <svg
              viewBox="0 0 16 16"
              width="16"
              height="16"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <path d="M4 4l8 8M12 4l-8 8" />
            </svg>
          </button>
        </div>

        <div className={styles.videoModalBody}>
          <div
            data-testid="demo-video-frame-wrap"
            className={styles.videoModalFrameWrap}
          >
            <iframe
              data-testid="demo-video-iframe"
              src={DEMO_VIDEO_EMBED_URL}
              title={DEMO_VIDEO_TITLE}
              loading="lazy"
              allow="fullscreen; picture-in-picture"
              allowFullScreen
              referrerPolicy="strict-origin-when-cross-origin"
              className={styles.videoModalIframe}
            />
          </div>

          <div className={styles.videoModalFooter}>
            <p id={descId} className={styles.videoModalCaption}>
              2:00 walkthrough · F13 vector plates, DeepMind sandbox motion &amp;
              Gradium + ADK voice agent.
            </p>
            <a
              href={DEMO_VIDEO_PAGE_URL}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="demo-video-vimeo-link"
              className={styles.videoModalExternalLink}
            >
              <span>Open on Vimeo</span>
              <span aria-hidden="true">↗</span>
            </a>
          </div>
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined"
    ? createPortal(content, document.body)
    : content;
}
