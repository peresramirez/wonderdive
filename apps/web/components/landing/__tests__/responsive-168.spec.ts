import fs from "node:fs";
import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";

const screenshotDir = path.resolve(
  __dirname,
  "../__screenshots__/responsive-168"
);

const VIEWPORTS = [
  { label: "390x844", width: 390, height: 844, isPhone: true },
  { label: "768x1024", width: 768, height: 1024, isPhone: false },
] as const;

test.beforeAll(() => {
  fs.mkdirSync(screenshotDir, { recursive: true });
});

function boxesOverlap(
  a: { left: number; top: number; right: number; bottom: number },
  b: { left: number; top: number; right: number; bottom: number },
  tolerancePx = 1
): boolean {
  return (
    a.left < b.right - tolerancePx &&
    a.right > b.left + tolerancePx &&
    a.top < b.bottom - tolerancePx &&
    a.bottom > b.top + tolerancePx
  );
}

async function expectNoHorizontalScroll(page: Page, contextLabel: string) {
  const overflowPx = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth
  );
  expect(
    overflowPx,
    `${contextLabel}: horizontal scroll overflow`
  ).toBeLessThanOrEqual(0);
}

async function expectMinTapHeight(
  locator: Locator,
  label: string,
  minPx = 44
) {
  await expect(locator, `${label} visible`).toBeVisible();
  const box = await locator.boundingBox();
  expect(box, `${label} boundingBox`).not.toBeNull();
  expect(
    Math.round(box!.height),
    `${label} tap target height >= ${minPx}px`
  ).toBeGreaterThanOrEqual(minPx);
}

for (const vp of VIEWPORTS) {
  test(`Responsive layout & >=44px tap targets at ${vp.label} (#168): landing, composer, dashboard, join form, build view, playing stage, InfoCard, quiz, end screen`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: vp.width, height: vp.height });

    // -------------------------------------------------------------------------
    // 1. LANDING + MORE DEMOS MODAL
    // -------------------------------------------------------------------------
    await page.goto("/", { waitUntil: "networkidle" });
    await expect(page.getByTestId("field-guide-landing")).toBeVisible();
    await page.waitForTimeout(2600);
    await expectNoHorizontalScroll(page, `${vp.label} landing`);

    await expectMinTapHeight(
      page.getByTestId("more-demos-button"),
      `${vp.label} More demos button`
    );
    await expectMinTapHeight(
      page.getByRole("button", { name: /^start lesson$/i }),
      `${vp.label} Start lesson button`
    );
    await expectMinTapHeight(
      page.getByRole("button", { name: /lesson settings/i }),
      `${vp.label} Hero gear button`
    );
    await expectMinTapHeight(
      page.getByTestId("demo-card-heart"),
      `${vp.label} Heart demo card`
    );

    await page.screenshot({
      path: path.join(screenshotDir, `01-landing-${vp.label}.png`),
    });

    // Open More demos modal -> verify zero overflow & 44px targets -> close
    await page.getByTestId("more-demos-button").click();
    const moreDemosModal = page.getByTestId("more-demos-modal");
    await expect(moreDemosModal).toBeVisible();
    await expectNoHorizontalScroll(page, `${vp.label} more demos modal`);
    await expectMinTapHeight(
      moreDemosModal.getByRole("button", { name: /close more demos/i }),
      `${vp.label} Close more demos`
    );
    await expectMinTapHeight(
      moreDemosModal.getByTestId("more-demo-watch-heart"),
      `${vp.label} Play demo button`
    );
    await expectMinTapHeight(
      moreDemosModal.getByTestId("more-demo-match-heart"),
      `${vp.label} Match link`
    );
    await page.screenshot({
      path: path.join(screenshotDir, `10-more-demos-${vp.label}.png`),
    });
    await page.keyboard.press("Escape");
    await expect(moreDemosModal).toBeHidden();

    // -------------------------------------------------------------------------
    // 2. COMPOSER MODAL + DASHBOARD CARDS
    // -------------------------------------------------------------------------
    await page.getByLabel(/what do you wonder about/i).click();
    const composerModal = page.getByTestId("composer-modal");
    await expect(composerModal).toBeVisible();
    await composerModal
      .getByLabel(/what do you want to learn/i)
      .fill("How does a heartbeat pump blood through the body?");
    await expectNoHorizontalScroll(page, `${vp.label} composer modal`);

    await expectMinTapHeight(
      composerModal.getByRole("button", { name: /close composer/i }),
      `${vp.label} Close composer`
    );
    await expectMinTapHeight(
      composerModal.getByTestId("composer-settings-trigger"),
      `${vp.label} Composer settings`
    );
    await expectMinTapHeight(
      composerModal.getByTestId("composer-language-trigger"),
      `${vp.label} Composer language`
    );
    await expectMinTapHeight(
      composerModal.getByRole("button", { name: /^create video$/i }),
      `${vp.label} Create video`
    );

    await page.screenshot({
      path: path.join(screenshotDir, `02-composer-${vp.label}.png`),
    });
    await page.keyboard.press("Escape");
    await expect(composerModal).toBeHidden();

    // Dashboard cards + inline composer
    await page.goto("/dashboard?demo=plates", { waitUntil: "networkidle" });
    await expect(page.getByTestId("field-guide-dashboard")).toBeVisible();
    const firstPlate = page.getByTestId("lesson-plate").first();
    await expect(firstPlate).toBeVisible();
    await firstPlate.scrollIntoViewIfNeeded();
    await expectNoHorizontalScroll(page, `${vp.label} dashboard`);
    await page.screenshot({
      path: path.join(screenshotDir, `09-dashboard-${vp.label}.png`),
    });

    // -------------------------------------------------------------------------
    // 3. JOIN FORM (/play/heart-demo)
    // -------------------------------------------------------------------------
    await page.goto("/play/heart-demo", { waitUntil: "networkidle" });
    await expect(page.locator('[data-stub="JoinGate"]')).toBeVisible();
    await expectNoHorizontalScroll(page, `${vp.label} join form`);
    await expectMinTapHeight(
      page.locator("#join-display-name"),
      `${vp.label} Join nickname input`
    );
    await expectMinTapHeight(
      page.getByRole("button", { name: /enter match/i }),
      `${vp.label} Enter Match button`
    );
    await expectMinTapHeight(
      page.getByRole("link", { name: /wonderdive/i }),
      `${vp.label} Play header home link`
    );
    await page.locator("#join-display-name").fill("CaptainATP");
    await page.screenshot({
      path: path.join(screenshotDir, `08-join-form-${vp.label}.png`),
    });

    // -------------------------------------------------------------------------
    // 4. BUILD VIEW (/lesson/demo-heart)
    // -------------------------------------------------------------------------
    await page.addInitScript(() => {
      window.localStorage.setItem("wonderdive:tour:done:v1", "1");
    });
    await page.goto("/lesson/demo-heart?buildSpeed=0.02", {
      waitUntil: "networkidle",
    });

    const buildProgress = page.getByTestId("build-progress");
    await expect(buildProgress).toBeVisible();
    await expect(page.getByTestId("build-first-drawing")).toBeVisible({
      timeout: 10_000,
    });
    await expect(buildProgress).toHaveAttribute("data-can-play", "true", {
      timeout: 10_000,
    });
    await expectNoHorizontalScroll(page, `${vp.label} build view`);

    // Verify TopBar & Bottom bar tap targets >= 44px
    await expectMinTapHeight(
      page.getByTestId("topbar-tour"),
      `${vp.label} TopBar tour button`
    );
    await expectMinTapHeight(
      page.getByTestId("topbar-menu"),
      `${vp.label} TopBar menu button`
    );
    await expectMinTapHeight(
      page.getByTestId("controls-sheet-handle"),
      `${vp.label} Controls sheet handle`
    );

    // Verify no stage Play button was re-added (#165)
    await expect(page.getByTestId("start-gate-play")).toHaveCount(0);

    // Verify zero overlap in BuildProgress (Owner report invariants!)
    const buildLayout = await page.evaluate(() => {
      const rectOf = (sel: string) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return {
          left: r.left,
          top: r.top,
          right: r.right,
          bottom: r.bottom,
          width: r.width,
          height: r.height,
        };
      };
      return {
        pill: rectOf('[data-testid="build-progress-pill"]'),
        step1: rectOf('[data-testid="build-step-researching"]'),
        tiles: rectOf('[data-testid="build-unit-tiles"]'),
        etaRow: rectOf('[data-testid="build-eta-summary"]'),
        preview: rectOf('[data-testid="build-drawing-preview"]'),
        footerNote: rectOf('[data-testid="build-progress"] p:last-of-type'),
        footerStatus: rectOf('[data-testid="build-footer-status"]'),
      };
    });

    expect(buildLayout.pill).not.toBeNull();
    expect(buildLayout.step1).not.toBeNull();
    expect(buildLayout.tiles).not.toBeNull();
    expect(buildLayout.etaRow).not.toBeNull();
    expect(buildLayout.preview).not.toBeNull();
    expect(buildLayout.footerNote).not.toBeNull();
    expect(buildLayout.footerStatus).not.toBeNull();

    // Single column vertical order on phones: status -> steps -> block tiles -> preview
    if (vp.isPhone) {
      expect(buildLayout.pill!.top).toBeLessThan(buildLayout.step1!.top);
      expect(buildLayout.step1!.top).toBeLessThan(buildLayout.tiles!.top);
      expect(buildLayout.tiles!.bottom).toBeLessThanOrEqual(
        buildLayout.preview!.top + 2
      );
    }

    expect(
      boxesOverlap(buildLayout.etaRow!, buildLayout.footerNote!),
      `${vp.label}: 'All units built / You're ready to go' must never overlap footer note`
    ).toBe(false);
    expect(
      boxesOverlap(buildLayout.etaRow!, buildLayout.footerStatus!),
      `${vp.label}: 'All units built / You're ready to go' must never overlap footer status`
    ).toBe(false);
    expect(
      boxesOverlap(buildLayout.preview!, buildLayout.footerNote!),
      `${vp.label}: Plate 01 preview must never overlap footer note`
    ).toBe(false);
    expect(
      boxesOverlap(buildLayout.preview!, buildLayout.footerStatus!),
      `${vp.label}: Plate 01 preview must never overlap footer status`
    ).toBe(false);

    await page.screenshot({
      path: path.join(screenshotDir, `03-build-view-${vp.label}.png`),
    });

    // Scroll to bottom of page and verify nothing hides under the fixed bottom bar
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForTimeout(150);
    const bottomClearance = await page.evaluate(() => {
      const plate = document
        .querySelector('[data-testid="stage-plate"]')!
        .getBoundingClientRect();
      const bar = document
        .querySelector('[data-testid="controls-bottom-sheet"]')!
        .getBoundingClientRect();
      return { plateBottom: plate.bottom, barTop: bar.top };
    });
    expect(
      bottomClearance.plateBottom,
      `${vp.label}: bottom of build view/stage plate must clear mobile bottom bar`
    ).toBeLessThanOrEqual(bottomClearance.barTop + 1);
    await page.evaluate(() => window.scrollTo(0, 0));

    // -------------------------------------------------------------------------
    // 5. PLAYING STAGE (plate fits width, captions don't cover parts, strip scrolls, Controls sheet)
    // -------------------------------------------------------------------------
    const stagePlayBtn = page.getByTestId("start-gate-play");
    if ((await stagePlayBtn.count()) > 0 && (await stagePlayBtn.isVisible())) {
      await stagePlayBtn.click();
    } else {
      await page
        .getByTestId("controls-bottom-sheet")
        .getByRole("button", { name: /play lesson/i })
        .click();
    }

    await expect(page.getByTestId("build-progress")).toBeHidden({
      timeout: 5_000,
    });
    const playerStage = page.getByTestId("player-stage");
    await expect(playerStage).toBeVisible();

    // Wait for F13 SVG drawing + D1/D2 badges & captions to settle
    await expect(
      page.locator('[data-testid^="dive-badge-"]').first()
    ).toBeVisible({ timeout: 8_000 });
    await expectNoHorizontalScroll(page, `${vp.label} playing stage`);

    const stageMetrics = await page.evaluate(() => {
      const plate = document
        .querySelector('[data-testid="stage-plate"]')!
        .getBoundingClientRect();
      const stage = document
        .querySelector('[data-testid="player-stage"]')!
        .getBoundingClientRect();
      const captions = document
        .querySelector('[data-testid="player-captions"]')
        ?.getBoundingClientRect();
      const track = document.querySelector<HTMLElement>(
        '[data-testid="chapters-strip-track"]'
      )!;
      return {
        plateLeft: plate.left,
        plateRight: plate.right,
        viewportWidth: window.innerWidth,
        stageBottom: stage.bottom,
        captionsTop: captions ? captions.top : null,
        stripScrollWidth: track.scrollWidth,
        stripClientWidth: track.clientWidth,
      };
    });

    expect(stageMetrics.plateLeft).toBeGreaterThanOrEqual(0);
    expect(stageMetrics.plateRight).toBeLessThanOrEqual(
      stageMetrics.viewportWidth
    );
    if (stageMetrics.captionsTop !== null) {
      expect(
        stageMetrics.captionsTop,
        `${vp.label}: captions sit below the 16:9 SVG stage and never cover parts`
      ).toBeGreaterThanOrEqual(stageMetrics.stageBottom - 1);
    }

    // ChaptersStrip scrolls horizontally
    expect(stageMetrics.stripScrollWidth).toBeGreaterThan(
      stageMetrics.stripClientWidth
    );
    const scrolledLeft = await page
      .getByTestId("chapters-strip-track")
      .evaluate((el) => {
        el.scrollLeft = 180;
        return el.scrollLeft;
      });
    expect(scrolledLeft).toBeGreaterThan(0);
    await page
      .getByTestId("chapters-strip-track")
      .evaluate((el) => (el.scrollLeft = 0));

    await page.screenshot({
      path: path.join(screenshotDir, `04-playing-stage-${vp.label}.png`),
    });

    // Mobile Controls sheet opens and closes without covering the Play control
    await page.getByTestId("controls-sheet-handle").click();
    const bottomSheet = page.getByTestId("controls-bottom-sheet");
    await expect(bottomSheet).toHaveAttribute("data-open", "true");
    const sheetPlayBtn = bottomSheet.getByTestId("controls-play-pause");
    await expectMinTapHeight(
      sheetPlayBtn,
      `${vp.label} Sheet Play/Pause button`
    );
    await page.getByTestId("controls-sheet-handle").click();
    await expect(bottomSheet).toHaveAttribute("data-open", "false");
    await expectMinTapHeight(
      bottomSheet.getByRole("button", { name: /play lesson|pause lesson/i }),
      `${vp.label} Bottom bar Play/Pause button`
    );

    // -------------------------------------------------------------------------
    // 6. INFOCARD (bottom sheet on phones, anchored card on tablet)
    // -------------------------------------------------------------------------
    await page.locator('[data-testid^="dive-badge-"]').first().click();
    const infoCard = page.getByTestId("info-card");
    await expect(infoCard).toBeVisible();
    await expectNoHorizontalScroll(page, `${vp.label} InfoCard`);

    if (vp.isPhone) {
      await expect(infoCard).toHaveAttribute("data-layout", "bottom-sheet");
      const cardBox = await infoCard.boundingBox();
      expect(cardBox).not.toBeNull();
      expect(Math.round(cardBox!.width)).toBe(vp.width);
      expect(Math.round(cardBox!.y + cardBox!.height)).toBe(vp.height);
    } else {
      await expect(infoCard).toHaveAttribute("data-layout", "anchored");
    }

    await expectMinTapHeight(
      infoCard.getByRole("button", { name: /close explanation and resume/i }),
      `${vp.label} InfoCard close`
    );
    await expectMinTapHeight(
      infoCard.getByTestId("info-listen-btn"),
      `${vp.label} InfoCard listen`
    );
    await expectMinTapHeight(
      infoCard.getByTestId("info-read-btn"),
      `${vp.label} InfoCard read`
    );

    await page.screenshot({
      path: path.join(screenshotDir, `05-infocard-${vp.label}.png`),
    });

    await infoCard
      .getByRole("button", { name: /close explanation and resume/i })
      .click();
    await expect(infoCard).toBeHidden();

    // -------------------------------------------------------------------------
    // 7. QUIZ CARD (10 s timer)
    // -------------------------------------------------------------------------
    const firstCheckpoint = page
      .locator('[data-testid^="chapter-checkpoint-"]')
      .first();
    await firstCheckpoint.scrollIntoViewIfNeeded();
    await firstCheckpoint.click();

    const quizDialog = page.getByTestId("quiz-dialog");
    await expect(quizDialog).toBeVisible();
    await expect(page.getByTestId("quiz-timer")).toBeVisible();
    await expectNoHorizontalScroll(page, `${vp.label} quiz card`);
    await expectMinTapHeight(
      page.getByTestId("quiz-option-0"),
      `${vp.label} Quiz option 1`
    );

    await page.screenshot({
      path: path.join(screenshotDir, `06-quiz-${vp.label}.png`),
    });

    // Pick a wrong option so EndScreen showcases Mistakes Recap + Leaderboard
    await page.getByTestId("quiz-option-3").click();
    const missContinue = page.getByTestId("quiz-miss-continue");
    if (await missContinue.isVisible().catch(() => false)) {
      await expectMinTapHeight(missContinue, `${vp.label} Quiz miss continue`);
      await missContinue.click();
    }

    // -------------------------------------------------------------------------
    // 8. END SCREEN (mistakes recap + leaderboard)
    // -------------------------------------------------------------------------
    const chapterPills = page.locator('[data-testid^="chapter-pill-"]');
    const chapterCount = await chapterPills.count();
    const lastChapterPill = chapterPills.nth(Math.max(0, chapterCount - 1));
    await lastChapterPill.scrollIntoViewIfNeeded();
    await lastChapterPill.click();

    const finishInBar = bottomSheet.getByRole("button", { name: /finish/i });
    await expect(finishInBar).toBeVisible();
    await expectMinTapHeight(finishInBar, `${vp.label} Bottom bar Finish`);
    await finishInBar.click();

    const endScreen = page.getByTestId("end-screen");
    await expect(endScreen).toBeVisible();
    await expect(page.getByTestId("end-screen-leaderboard")).toBeVisible();
    await expectNoHorizontalScroll(page, `${vp.label} end screen`);
    await expectMinTapHeight(
      page.getByTestId("end-screen-replay"),
      `${vp.label} EndScreen Replay`
    );
    await expectMinTapHeight(
      page.getByTestId("end-screen-share"),
      `${vp.label} EndScreen Share`
    );

    await page.screenshot({
      path: path.join(screenshotDir, `07-end-screen-${vp.label}.png`),
    });
  });
}
