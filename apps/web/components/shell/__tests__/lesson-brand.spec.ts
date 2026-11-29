import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";

const screenshotDir = path.resolve(__dirname, "../__screenshots__");

test.beforeAll(() => {
  fs.mkdirSync(screenshotDir, { recursive: true });
});

async function assertNoPageScroll(page: import("@playwright/test").Page) {
  const metrics = await page.evaluate(() => ({
    scrollHeight: document.documentElement.scrollHeight,
    innerHeight: window.innerHeight,
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(
    metrics.scrollHeight,
    `Expected no vertical scroll (${metrics.scrollHeight} <= ${metrics.innerHeight})`
  ).toBeLessThanOrEqual(metrics.innerHeight);
  expect(
    metrics.scrollWidth,
    `Expected no horizontal scroll (${metrics.scrollWidth} <= ${metrics.innerWidth})`
  ).toBeLessThanOrEqual(metrics.innerWidth);
}

test("Lesson page (/lesson/heart) in Field Guide brand: zero scroll at 1440x900 & 1280x720, plate framing, notebook tabs, quiz, and finish leaderboard", async ({
  page,
}) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  page.on("console", (msg) => {
    if (msg.type() === "error") {
      consoleErrors.push(msg.text());
    }
  });
  page.on("pageerror", (err) => {
    pageErrors.push(err.message);
  });

  // Skip first-visit tour in the top-level frame (sandboxed iframes lack allow-same-origin)
  await page.addInitScript(() => {
    try {
      window.localStorage.setItem("wonderdive:tour:done:v1", "1");
    } catch {
      // Opaque-origin sandboxed iframe (/sandbox.html) intentionally blocks localStorage
    }
  });

  // 1. 1440x900 — Field Guide build-progress note before Play
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/lesson/heart", { waitUntil: "networkidle" });

  await expect(page.getByTestId("lesson-shell")).toHaveClass(/lesson-field-guide/);
  await expect(page.getByTestId("lesson-topbar")).toBeVisible();
  await expect(page.getByTestId("chapters-strip")).toBeVisible();
  await expect(page.getByTestId("stage-plate")).toBeVisible();
  await expect(page.getByTestId("controls-panel")).toBeVisible();

  // Wait for Play to unlock in ControlsPanel (3 blocks ready) — zero Play button on stage
  await expect(page.getByTestId("start-gate-play")).toHaveCount(0);
  const playGateBtn = page.getByTestId("controls-play-pause");
  await expect(playGateBtn).toBeEnabled({ timeout: 20_000 });
  await expect(page.getByTestId("build-progress")).toHaveAttribute(
    "data-surface",
    "inline-stage"
  );
  await expect(page.getByTestId("build-first-drawing")).toBeVisible();
  await assertNoPageScroll(page);

  const assertBalancedBuildPreview = async () => {
    const metrics = await page.evaluate(() => {
      const header = document
        .querySelector('[data-testid="build-progress"] h1')
        ?.closest("div")
        ?.parentElement?.getBoundingClientRect();
      const stepsList = document
        .querySelector('[data-testid="build-step-researching"]')
        ?.parentElement?.getBoundingClientRect();
      const col = document
        .querySelector('[data-testid="build-drawing-preview"]')
        ?.getBoundingClientRect();
      const img = document.querySelector('[data-testid="build-first-drawing"]');
      const box = img?.parentElement?.getBoundingClientRect();
      const cap = document
        .querySelector('[data-testid="build-drawing-preview"] figcaption')
        ?.getBoundingClientRect();
      if (!header || !stepsList || !col || !box || !cap) return null;
      const colCenterY = col.top + col.height / 2;
      const groupCenterY = (box.top + cap.bottom) / 2;
      return {
        colHeight: col.height,
        boxHeight: box.height,
        heightRatio: box.height / col.height,
        centerOffsetPx: Math.abs(groupCenterY - colCenterY),
        stepsTopGapPx: stepsList.top - header.bottom,
      };
    });
    expect(metrics).not.toBeNull();
    // Steps are top-aligned directly under the header/title (no tall empty band above them)
    expect(metrics!.stepsTopGapPx).toBeGreaterThanOrEqual(0);
    expect(metrics!.stepsTopGapPx).toBeLessThanOrEqual(24);
    // Plate preview stays vertically centered on the right
    expect(metrics!.centerOffsetPx).toBeLessThanOrEqual(16);
    expect(metrics!.heightRatio).toBeGreaterThanOrEqual(0.5);
    expect(metrics!.heightRatio).toBeLessThanOrEqual(0.65);
  };

  await assertBalancedBuildPreview();

  await page.screenshot({
    path: path.join(screenshotDir, "fg-01-build-ready-1440x900.png"),
  });

  // Verify build-progress inline stage surface at 1280x720 has zero scroll & balanced preview too
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.waitForTimeout(200);
  await assertNoPageScroll(page);
  await assertBalancedBuildPreview();
  await page.screenshot({
    path: path.join(
      __dirname,
      "../BuildProgress-screenshots/05-play-unlocked-1280x720.png"
    ),
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(150);
  await page.screenshot({
    path: path.join(
      __dirname,
      "../BuildProgress-screenshots/04-play-unlocked-1440x900.png"
    ),
  });

  // 2. Click Play -> active Field Guide plate + subtitles + notebook tabs + controls card
  await playGateBtn.click();
  await expect(page.getByTestId("start-gate")).toHaveCount(0);
  await expect(page.locator('[data-testid="player-stage"] svg[data-stage-svg="true"]')).toBeVisible({
    timeout: 15_000,
  });
  // Give draw-on a moment to reveal crisp F13 lines and captions
  await page.waitForTimeout(1600);
  await assertNoPageScroll(page);

  // Verify light Field Guide background (warm paper #f7f1df = rgb(247, 241, 223))
  const shellBg = await page.getByTestId("lesson-shell").evaluate((el) => {
    return window.getComputedStyle(el).backgroundColor;
  });
  expect(shellBg).toBe("rgb(247, 241, 223)");

  await page.screenshot({
    path: path.join(screenshotDir, "fg-02-lesson-playing-1440x900.png"),
  });

  // 3. 1280x720 — zero scroll check + screenshot
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.waitForTimeout(300);
  await assertNoPageScroll(page);

  await page.screenshot({
    path: path.join(screenshotDir, "fg-03-lesson-playing-1280x720.png"),
  });

  // 3b. Deliver a verified segment update via fixture BroadcastChannel ->
  // verify proof chip + compact "How it was made" panel NEXT to the stage (not over it) + Esc close
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(200);
  await page.evaluate(() => {
    const ch = new BroadcastChannel("wonderdive:fixture-events");
    ch.postMessage({
      type: "segment.ready",
      idx: 1,
      manifest: {
        id: "seg-1",
        idx: 1,
        scene: 1,
        start_ms: 7498,
        duration_ms: 8870,
        status: "ready",
        narration:
          "Four chambers and four one-way valves beat in rhythm over a hundred thousand times a day.",
        svg: "/fixtures/heart/b2-heart.svg",
        audio: "/fixtures/heart/seg-1.mp3",
        captions: [
          { w: "Four", t: 80, d: 210 },
          { w: "chambers", t: 300, d: 340 },
          { w: "beat", t: 680, d: 280 },
        ],
        camera: {
          hold: "full",
          push_to: "part:left-ventricle",
          dive_at_end: true,
          zoom: 1.22,
          transition: "zoom_dive",
        },
        animation: {
          status: "verified",
          model: "gemini-4-carbon",
          sandbox_ms: 142,
          checks_passed: 7,
        },
        animation_code:
          "const lv = api.byName('left-ventricle')[0];\napi.loop((t) => {\n  const sys = 0.5 + 0.5 * api.wave(t, 1.1);\n  if (lv) api.set(lv, { scaleX: 1 - 0.14 * sys, scaleY: 1 - 0.1 * sys });\n});",
        highlights: [{ part: "left-ventricle", at: 1800, duration_ms: 1500 }],
      },
    });
    ch.close();
  });

  // Jump to chapter 2 (seg-1 boundary) so verified proof chip activates
  await page.getByTestId("chapter-pill-1").click();
  const proofChip = page.getByTestId("plate-proof-chip");
  await expect(proofChip).toHaveText(
    "Animated by Gemini · checked in Google DeepMind sandbox ✓",
    { timeout: 5_000 }
  );

  await proofChip.click();
  const howPanel = page.getByTestId("how-it-was-made");
  await expect(howPanel).toBeVisible();
  await assertNoPageScroll(page);

  // Pause the lesson while HowItWasMade is open so the stage-top
  // 'Paused — type a question… Ask' pill is visible; verify ZERO overlap!
  await page.getByRole("button", { name: /Pause lesson/i }).click();
  const listeningPill = page.getByTestId("listening-indicator");
  await expect(listeningPill).toBeVisible({ timeout: 5_000 });

  const assertStageAndPillClearOfPanel = async () => {
    const boxes = await page.evaluate(() => {
      const stage = document
        .querySelector('[data-testid="player-stage"]')
        ?.getBoundingClientRect();
      const panel = document
        .querySelector('[data-testid="how-it-was-made"]')
        ?.getBoundingClientRect();
      const pill = document
        .querySelector('[data-testid="listening-indicator"]')
        ?.getBoundingClientRect();
      if (!stage || !panel || !pill) return null;
      return {
        stageLeft: Math.round(stage.left),
        stageRight: Math.round(stage.right),
        panelLeft: Math.round(panel.left),
        pillLeft: Math.round(pill.left),
        pillRight: Math.round(pill.right),
      };
    });
    expect(boxes).not.toBeNull();
    // Panel strictly next to stage
    expect(boxes!.stageRight).toBeLessThanOrEqual(boxes!.panelLeft + 1);
    // Paused pill moved to the left edge of the narrowed stage and never overlaps panel
    expect(boxes!.pillLeft - boxes!.stageLeft).toBeLessThanOrEqual(24);
    expect(boxes!.pillRight).toBeLessThanOrEqual(boxes!.panelLeft - 8);
  };

  await assertStageAndPillClearOfPanel();

  await page.screenshot({
    path: path.join(screenshotDir, "fg-06-how-it-was-made-1440x900.png"),
  });

  // Check zero scroll & zero pill overlap at 1280x720 with "How it was made" open too
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.waitForTimeout(200);
  await assertNoPageScroll(page);
  await assertStageAndPillClearOfPanel();
  await page.screenshot({
    path: path.join(screenshotDir, "fg-07-how-it-was-made-1280x720.png"),
  });

  // Press Escape -> closes HowItWasMade
  await page.keyboard.press("Escape");
  await expect(howPanel).toHaveCount(0);

  // Return to chapter 1 at 1440x900 for checkpoint test
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByTestId("chapter-pill-0").click();

  // 4. Checkpoint quiz in Field Guide style at 1440x900
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(200);
  await page.getByTestId("chapter-checkpoint-quiz-heart-1").click();
  await expect(page.getByTestId("quiz-dialog")).toBeVisible();
  await assertNoPageScroll(page);

  await page.screenshot({
    path: path.join(screenshotDir, "fg-04-quiz-checkpoint-1440x900.png"),
  });

  // Answer correctly to clear checkpoint and return to stage
  await page.getByTestId("quiz-option-0").click();
  await expect(page.getByTestId("quiz-points-burst")).toBeVisible();

  // 5. Jump to final chapter -> Finish Lesson -> EndScreen + Leaderboard in Field Guide style
  const lastChapter = page.getByTestId("chapter-pill-5");
  await lastChapter.click();
  const finishBtn = page.getByTestId("controls-finish-btn");
  await expect(finishBtn).toBeVisible({ timeout: 5_000 });
  await finishBtn.click();
  await expect(page.getByTestId("end-screen")).toBeVisible();
  await expect(page.getByTestId("end-screen-leaderboard")).toBeVisible();
  await assertNoPageScroll(page);

  await page.screenshot({
    path: path.join(screenshotDir, "fg-05-finish-leaderboard-1440x900.png"),
  });

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
