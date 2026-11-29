import Link from "next/link";
import styles from "./Dashboard.module.css";

export function DashboardFooter() {
  return (
    <footer className={styles.foot}>
      <div className={styles.wrap}>
        <div className={styles.footGrid}>
          <div>
            <Link className={styles.footLogo} href="/">
              Wonderdive
            </Link>
            <p>A field guide for whatever you’re curious about next.</p>
          </div>

          <nav aria-label="Explore">
            <h2>Explore</h2>
            <Link href="/#question">Ask a question</Link>
            <Link href="/#how">How it works</Link>
            <Link href="/#together">Play together</Link>
            <a href="#composer">Composer</a>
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
          <a href="#top">Back to top ↑</a>
        </div>
      </div>
    </footer>
  );
}
