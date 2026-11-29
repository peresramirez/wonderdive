"use client";

import Link from "next/link";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { createPortal } from "react-dom";
import { DemoVideoModal } from "./DemoVideoModal";
import styles from "./LandingPage.module.css";

export type DemoSlugName =
  | "solar-system"
  | "dinosaurs"
  | "heart"
  | "volcano"
  | "photosynthesis";

export interface DemoCardSpec {
  readonly demo: DemoSlugName;
  readonly lessonId: `demo-${DemoSlugName}`;
  readonly href: `/lesson/demo-${DemoSlugName}`;
  readonly playHref: `/play/${DemoSlugName}-demo`;
  readonly eyebrow: string;
  readonly title: string;
  readonly lengthLabel: string;
  readonly divesLabel: string;
  readonly chaptersCount: number;
  readonly featured?: boolean;
}

export const ALL_DEMO_LESSONS: ReadonlyArray<DemoCardSpec> = [
  {
    demo: "solar-system",
    lessonId: "demo-solar-system",
    href: "/lesson/demo-solar-system",
    playHref: "/play/solar-system-demo",
    eyebrow: "Demo 01 · Astronomy",
    title: "Voyage Across the Solar System",
    lengthLabel: "3m 16s",
    divesLabel: "5 dive-ins",
    chaptersCount: 8,
    featured: true,
  },
  {
    demo: "dinosaurs",
    lessonId: "demo-dinosaurs",
    href: "/lesson/demo-dinosaurs",
    playHref: "/play/dinosaurs-demo",
    eyebrow: "Demo 02 · Paleontology",
    title: "Age of Dinosaurs: Anatomy to Extinction",
    lengthLabel: "3m 36s",
    divesLabel: "5 dive-ins",
    chaptersCount: 8,
    featured: true,
  },
  {
    demo: "heart",
    lessonId: "demo-heart",
    href: "/lesson/demo-heart",
    playHref: "/play/heart-demo",
    eyebrow: "Demo 03 · Biology",
    title: "Journey Into a Heartbeat",
    lengthLabel: "3m 09s",
    divesLabel: "5 dive-ins",
    chaptersCount: 8,
    featured: true,
  },
  {
    demo: "volcano",
    lessonId: "demo-volcano",
    href: "/lesson/demo-volcano",
    playHref: "/play/volcano-demo",
    eyebrow: "Demo 04 · Earth",
    title: "Inside an Erupting Volcano",
    lengthLabel: "2m 48s",
    divesLabel: "4 dive-ins",
    chaptersCount: 6,
    featured: false,
  },
  {
    demo: "photosynthesis",
    lessonId: "demo-photosynthesis",
    href: "/lesson/demo-photosynthesis",
    playHref: "/play/photosynthesis-demo",
    eyebrow: "Demo 05 · Botany",
    title: "Sunlight Into Sugar: Photosynthesis",
    lengthLabel: "2m 50s",
    divesLabel: "4 dive-ins",
    chaptersCount: 6,
    featured: false,
  },
];

export const DEMO_LESSONS: ReadonlyArray<DemoCardSpec> = ALL_DEMO_LESSONS.filter(
  (item) => item.featured
);

function getFocusableElements(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  return Array.from(
    container.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )
  );
}

export function LandingDemoCards() {
  const [modalOpen, setModalOpen] = useState(false);
  const [videoModalOpen, setVideoModalOpen] = useState(false);
  const modalTitleId = useId();
  const modalDescId = useId();
  const moreBtnRef = useRef<HTMLButtonElement | null>(null);
  const watchVideoBtnRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  const closeModal = useCallback(() => {
    setModalOpen(false);
    requestAnimationFrame(() => {
      moreBtnRef.current?.focus();
    });
  }, []);

  const closeVideoModal = useCallback(() => {
    setVideoModalOpen(false);
    requestAnimationFrame(() => {
      watchVideoBtnRef.current?.focus();
    });
  }, []);

  useEffect(() => {
    if (!modalOpen) return;

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const raf = requestAnimationFrame(() => {
      closeBtnRef.current?.focus();
    });

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeModal();
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => {
      cancelAnimationFrame(raf);
      document.body.style.overflow = prevOverflow;
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [modalOpen, closeModal]);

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
      closeModal();
    }
  }

  const modalContent = modalOpen ? (
    <div
      data-testid="more-demos-backdrop"
      data-no-rub=""
      onClick={handleBackdropClick}
      className={`field-guide ${styles.demoModalBackdrop}`}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={modalTitleId}
        aria-describedby={modalDescId}
        data-testid="more-demos-modal"
        onKeyDown={handleDialogKeyDown}
        className={styles.demoModalSheet}
      >
        <div className={styles.demoModalHeader}>
          <div className={styles.demoModalTitleWrap}>
            <span className={styles.demoModalEyebrow}>
              Field Guide · Cached lessons
            </span>
            <h2 id={modalTitleId} className={styles.demoModalHeading}>
              All <em>demo</em> lessons
            </h2>
            <p id={modalDescId} className={styles.demoModalSub}>
              Instant narrated F13 vector lessons with prepared dive-ins and
              shared match leaderboards.
            </p>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            aria-label="Close more demos"
            onClick={closeModal}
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

        <ul
          aria-label="All cached demo lessons"
          className={styles.demoModalList}
        >
          {ALL_DEMO_LESSONS.map((item) => (
            <li
              key={item.demo}
              data-testid={`more-demo-item-${item.demo}`}
              className={styles.demoModalItem}
            >
              <div className={styles.demoModalInfo}>
                <span className={styles.demoCardEyebrow}>{item.eyebrow}</span>
                <strong className={styles.demoModalItemTitle}>
                  {item.title}
                </strong>
                <span className={styles.demoCardMeta}>
                  <span>{item.lengthLabel}</span>
                  <span aria-hidden="true">·</span>
                  <span className={styles.demoDiveBadge}>
                    {item.divesLabel}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>{item.chaptersCount} chapters</span>
                </span>
              </div>

              <div className={styles.demoModalActions}>
                <Link
                  href={item.href}
                  data-testid={`more-demo-watch-${item.demo}`}
                  onClick={() => setModalOpen(false)}
                  className={styles.demoModalPlayBtn}
                >
                  <span aria-hidden="true">▷</span>
                  <span>Play demo</span>
                </Link>
                <Link
                  href={item.playHref}
                  data-testid={`more-demo-match-${item.demo}`}
                  onClick={() => setModalOpen(false)}
                  className={styles.demoModalMatchLink}
                >
                  <span>Match</span>
                  <span aria-hidden="true">→</span>
                </Link>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </div>
  ) : null;

  return (
    <div
      data-testid="landing-demo-shelf"
      aria-label="Watch demo lessons"
      className={styles.demoShelf}
    >
      <div className={styles.demoShelfHead}>
        <span className={styles.demoShelfEyebrow}>
          <span aria-hidden="true">▷</span> Watch demo · Pick a cached lesson
        </span>
        <div className={styles.demoShelfActions}>
          <button
            ref={watchVideoBtnRef}
            type="button"
            data-testid="watch-demo-video-button"
            aria-haspopup="dialog"
            aria-expanded={videoModalOpen}
            onClick={() => setVideoModalOpen(true)}
            className={styles.watchVideoBtn}
          >
            <span>▶ Watch the 2-min demo</span>
          </button>
          <button
            ref={moreBtnRef}
            type="button"
            data-testid="more-demos-button"
            aria-haspopup="dialog"
            aria-expanded={modalOpen}
            onClick={() => setModalOpen(true)}
            className={styles.moreDemosBtn}
          >
            <span>More demos</span>
            <span className={styles.moreDemosCount} aria-hidden="true">
              {ALL_DEMO_LESSONS.length}
            </span>
          </button>
          <a href="#together" className={styles.auxLink}>
            <span>Join a match</span>
            <span aria-hidden="true">↓</span>
          </a>
        </div>
      </div>

      <div className={styles.demoGrid}>
        {DEMO_LESSONS.map((item) => (
          <Link
            key={item.demo}
            href={item.href}
            data-testid={`demo-card-${item.demo}`}
            className={styles.demoCard}
          >
            <span className={styles.demoCardEyebrow}>{item.eyebrow}</span>
            <strong className={styles.demoCardTitle}>{item.title}</strong>
            <span className={styles.demoCardMeta}>
              <span>{item.lengthLabel}</span>
              <span aria-hidden="true">·</span>
              <span className={styles.demoDiveBadge}>{item.divesLabel}</span>
            </span>
          </Link>
        ))}
      </div>

      <DemoVideoModal open={videoModalOpen} onClose={closeVideoModal} />

      {modalContent &&
        (typeof document !== "undefined"
          ? createPortal(modalContent, document.body)
          : modalContent)}
    </div>
  );
}
