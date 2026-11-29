"use client";

import Link from "next/link";
import { WORDMARK_LETTERS } from "@/components/landing/generated-assets";
import styles from "./Dashboard.module.css";

export function DashboardHeader() {
  return (
    <header id="top" className={`${styles.head} ${styles.wrap}`}>
      <Link href="/" aria-label="Wonderdive home" className={styles.logo}>
        <svg
          viewBox="0 0 149 32"
          width={149}
          height={32}
          aria-hidden="true"
          focusable="false"
          className={styles.markSvg}
        >
          {WORDMARK_LETTERS.map((item, i) => (
            <g
              key={`${item.letter}-${i}`}
              transform={`translate(${item.tx.toFixed(2)} 0)`}
              data-letter={item.letter}
            >
              <path fill="currentColor" d={item.glyphPath} />
            </g>
          ))}
        </svg>
      </Link>

      <nav className={styles.nav} aria-label="Main">
        <Link href="/#how">How it works</Link>
        <Link className={styles.wide} href="/#together">
          Play together
        </Link>
        <Link
          href="/dashboard"
          aria-current="page"
          className={styles.navCurrent}
        >
          Dashboard
        </Link>
      </nav>
    </header>
  );
}
