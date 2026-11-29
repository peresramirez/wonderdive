"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useId, useRef, useState, type FormEvent } from "react";
import { SampleRankBoard } from "./SampleRankBoard";
import styles from "./LandingPage.module.css";

const SLUG_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Extracts and validates a lesson match slug from either a bare slug
 * (e.g. `heart-demo`) or a pasted `/play/<slug>` link.
 */
export function extractMatchSlug(raw: string): string | null {
  const cleaned = raw.replace(/\p{Cc}/gu, "").trim();
  if (!cleaned) return null;

  let candidate = cleaned;
  const playMatch = cleaned.match(/\/play\/([^/?#]+)\/?$/i);
  if (playMatch?.[1]) {
    try {
      candidate = decodeURIComponent(playMatch[1]);
    } catch {
      return null;
    }
  }

  return SLUG_PATTERN.test(candidate) ? candidate : null;
}

export function InviteSection() {
  const router = useRouter();
  const slugInputId = useId();
  const slugErrorId = useId();

  const [slugInput, setSlugInput] = useState<string>("");
  const [slugError, setSlugError] = useState<string>("");
  const [copyStatus, setCopyStatus] = useState<string>("");
  const [manualInviteUrl, setManualInviteUrl] = useState<string>("");

  const slugInputRef = useRef<HTMLInputElement | null>(null);
  const manualInputRef = useRef<HTMLInputElement | null>(null);

  function handleJoinSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const slug = extractMatchSlug(slugInput);
    if (!slug) {
      setSlugError("Enter a valid match slug, such as heart-demo.");
      slugInputRef.current?.focus();
      return;
    }
    setSlugError("");
    router.push(`/play/${encodeURIComponent(slug)}`);
  }

  async function handleCopyInvite() {
    const origin =
      typeof window !== "undefined" ? window.location.origin : "";
    const inviteUrl = `${origin}/play/heart-demo`;
    try {
      await navigator.clipboard.writeText(inviteUrl);
      setManualInviteUrl("");
      setCopyStatus("Example invite copied.");
    } catch {
      setManualInviteUrl(inviteUrl);
      setCopyStatus("Select and copy this example invite.");
      requestAnimationFrame(() => {
        manualInputRef.current?.focus();
        manualInputRef.current?.select();
      });
    }
  }

  return (
    <section
      id="together"
      data-rub-surface=""
      className={`${styles.split} ${styles.wrap}`}
    >
      <div className={styles.shareCopy}>
        <h2 className={styles.sectionHeading}>
          One lesson.
          <br />
          <em>A friendly challenge.</em>
        </h2>
        <p>
          Share a lesson link with a friend or your class. Each person picks a
          nickname and plays the same checkpoints. Correct answers earn points
          on that lesson’s leaderboard.
        </p>

        <form
          onSubmit={handleJoinSubmit}
          aria-label="Shared match invite form"
          className={styles.joinForm}
          noValidate
        >
          <label htmlFor={slugInputId} className={styles.joinLabel}>
            Join a match
          </label>
          <div className={styles.joinRow}>
            <input
              ref={slugInputRef}
              id={slugInputId}
              name="slug"
              type="text"
              maxLength={120}
              autoComplete="off"
              value={slugInput}
              onChange={(e) => {
                setSlugInput(e.target.value);
                if (slugError) setSlugError("");
              }}
              placeholder="Match slug (e.g. heart-demo)"
              aria-invalid={slugError ? "true" : undefined}
              aria-describedby={slugError ? slugErrorId : undefined}
              className={styles.slugInput}
            />
            <button type="submit" className={styles.go}>
              Join match
            </button>
          </div>
          {slugError && (
            <p id={slugErrorId} role="alert" className={styles.error}>
              {slugError}
            </p>
          )}
        </form>

        <div className={styles.row}>
          <Link href="/play/heart-demo" className={styles.ghost}>
            Try heart-demo match →
          </Link>
          <button
            type="button"
            className={styles.ghost}
            onClick={() => void handleCopyInvite()}
          >
            Copy example invite
          </button>
        </div>

        <p className={styles.note}>
          Try code <code>heart-demo</code> to play the cached heart example.
        </p>
        <p role="status" className={styles.note}>
          {copyStatus}
        </p>
        <input
          ref={manualInputRef}
          className={styles.manual}
          aria-label="Example invite link to copy"
          readOnly
          value={manualInviteUrl}
          hidden={!manualInviteUrl}
        />
      </div>

      <div className={styles.board} data-no-rub="">
        <SampleRankBoard
          autoCycle
          caption="Sample leaderboard · Demo"
          ariaLabel="Sample lesson rankings. Focusing the table pauses the animation."
        />
      </div>
    </section>
  );
}
