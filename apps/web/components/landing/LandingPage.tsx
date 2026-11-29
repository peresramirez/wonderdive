"use client";

import Link from "next/link";
import { useRef } from "react";
import { HeroSection } from "./HeroSection";
import { HowItWorksSection } from "./HowItWorksSection";
import { InviteSection } from "./InviteSection";
import { usePaperRubbing } from "./motion";
import { Wordmark } from "./Wordmark";
import styles from "./LandingPage.module.css";

export function LandingPage() {
  const rootRef = useRef<HTMLDivElement | null>(null);
  usePaperRubbing(rootRef, styles.rubbing);

  return (
    <div
      ref={rootRef}
      data-testid="field-guide-landing"
      className={`field-guide ${styles.landing}`}
    >
      <a className={styles.skip} href="#question">
        Skip to your question
      </a>

      <header id="top" className={`${styles.head} ${styles.wrap}`}>
        <Wordmark />
        <nav className={styles.nav} aria-label="Main">
          <a href="#how">How it works</a>
          <a className={styles.wide} href="#together">
            Play together
          </a>
          <Link href="/dashboard">Dashboard</Link>
        </nav>
      </header>

      <main>
        <HeroSection />
        <HowItWorksSection />
        <InviteSection />
      </main>

      <footer className={styles.foot}>
        <div className={styles.wrap}>
          <div className={styles.footGrid}>
            <div>
              <a className={styles.footLogo} href="#top">
                Wonderdive
              </a>
              <p>A field guide for whatever you’re curious about next.</p>
            </div>

            <nav aria-label="Explore">
              <h2>Explore</h2>
              <a href="#question">Ask a question</a>
              <a href="#how">How it works</a>
              <a href="#together">Play together</a>
              <Link href="/dashboard">Open composer</Link>
            </nav>

            <nav aria-label="Examples">
              <h2>Try it</h2>
              <Link href="/lesson/demo-solar-system">Solar System demo</Link>
              <Link href="/lesson/demo-dinosaurs">Dinosaurs demo</Link>
              <Link href="/lesson/demo-heart">Heart demo</Link>
              <Link href="/play/heart-demo">Join heart-demo match</Link>
            </nav>
          </div>

          <div className={styles.footBottom}>
            <span>Wonderdive · Field Guide edition</span>
            <a
              href="https://orthoinfo.aaos.org/en/diseases--conditions/herniated-disk-in-the-lower-back/"
              target="_blank"
              rel="noopener noreferrer"
            >
              Walkthrough anatomy source: AAOS OrthoInfo ↗
            </a>
            <a href="#top">Back to top ↑</a>
          </div>
        </div>
      </footer>
    </div>
  );
}

export default LandingPage;
