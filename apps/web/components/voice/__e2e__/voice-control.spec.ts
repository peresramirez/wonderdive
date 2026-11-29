import path from "node:path";
import { expect, test } from "@playwright/test";

const screenshotsDir = path.resolve(__dirname, "../__screenshots__");

test("Issue #62: D1/D2 dive badges (wave only on dive-able parts, zero label overlap), Talk to AI, 'dive into D2' confirm card in right panel, Start dive, and 'go back'", async ({
  page,
}) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/lesson/heart");

  // Dismiss 4-step tour once hydrated
  const skipTourBtn = page.getByTestId("tour-skip");
  await expect(skipTourBtn).toBeVisible({ timeout: 10_000 });
  await skipTourBtn.click();
  await expect(page.getByTestId("lesson-tour")).toHaveCount(0);

  // Unlock Web Audio + start lesson via StartGate
  const startGatePlay = page.getByTestId("start-gate-play");
  await expect(startGatePlay).toBeVisible({ timeout: 15_000 });
  await startGatePlay.click();
  await expect(page.getByTestId("start-gate")).toHaveCount(0);

  // If progressive build buffer hasn't auto-started yet, click ▶ Start Now
  const startNowBtn = page.getByRole("button", { name: /start now/i });
  if (await startNowBtn.isVisible({ timeout: 4_000 }).catch(() => false)) {
    await startNowBtn.click();
  }

  const stage = page.getByTestId("player-stage");
  await expect(stage.locator("svg[data-stage-svg]")).toBeAttached({
    timeout: 15_000,
  });

  // Wait for Chapter 2 block to be ready in progressive fixture mode, then jump to Chapter 2 ("The human heart")
  const block1 = page.locator('[data-block-id="seg-1"]');
  await expect(block1).toHaveAttribute("data-block-status", "ready", {
    timeout: 15_000,
  });
  // Also wait for seg-2 so diving out of Chapter 2 goes straight into Chapter 3!
  const block2 = page.locator('[data-block-id="seg-2"]');
  await expect(block2).toHaveAttribute("data-block-status", "ready", {
    timeout: 15_000,
  });

  await page.getByTestId("chapter-pill-1").click();
  await expect(page.getByTestId("chapter-pill-1")).toHaveAttribute(
    "data-active",
    "true"
  );

  // Wait for Chapter 2's stroke draw-on to settle so D1..D14 badges appear
  const badgesLayer = page.getByTestId("dive-badges-layer");
  await expect(badgesLayer).toBeVisible({ timeout: 10_000 });

  // Capture settled badges on Chapter 2 immediately, then pause via Talk to AI so Chapter 2 doesn't auto-advance while inspecting DOM
  await page.screenshot({
    path: path.join(screenshotsDir, "05-dive-badges-settled.png"),
  });

  // 2. Click 🎙 Talk to AI in right Controls panel -> pauses video + opens assistant
  const talkBtn = page.getByTestId("controls-talk-to-ai");
  await talkBtn.click();
  await expect(talkBtn).toHaveAttribute("data-listening", "true");
  await expect(page.getByTestId("chapter-pill-1")).toHaveAttribute(
    "data-active",
    "true"
  );

  const badgeButtons = badgesLayer.locator("button[data-badge-label]");
  const badgeCount = await badgeButtons.count();
  expect(badgeCount).toBe(14);

  // Pulsing wave appears ONLY on dive-able parts (`left-ventricle` on Chapter 2)
  const diveReadyCount = await badgesLayer
    .locator('button[data-has-dive="true"]')
    .count();
  const nonDiveCount = await badgesLayer
    .locator('button[data-has-dive="false"]')
    .count();
  expect(diveReadyCount).toBe(1);
  expect(nonDiveCount).toBe(13);

  const waveCount = await badgesLayer
    .locator('[data-testid^="dive-badge-wave-"]')
    .count();
  expect(waveCount).toBe(1);

  // Zero overlap between any badge and any SVG <text> label
  const overlapCheck = await page.evaluate(() => {
    const badgeEls = Array.from(
      document.querySelectorAll<HTMLElement>(
        '[data-testid="dive-badges-layer"] button[data-badge-label]'
      )
    );
    const textEls = Array.from(
      document.querySelectorAll<SVGTextElement>(
        '[data-testid="player-stage"] svg[data-stage-svg] g[data-label] text'
      )
    );
    const overlaps: string[] = [];
    for (const b of badgeEls) {
      const br = b.getBoundingClientRect();
      for (const t of textEls) {
        const tr = t.getBoundingClientRect();
        if (tr.width <= 0 || tr.height <= 0) continue;
        const intersects = !(
          br.right <= tr.left + 1 ||
          tr.right <= br.left + 1 ||
          br.bottom <= tr.top + 1 ||
          tr.bottom <= br.top + 1
        );
        if (intersects) {
          overlaps.push(
            `${b.dataset.badgeLabel} overlaps "${t.textContent?.trim()}"`
          );
        }
      }
    }
    return overlaps;
  });
  expect(overlapCheck).toEqual([]);

  const diveBadgeEl = badgesLayer.locator('button[data-has-dive="true"]').first();
  const diveBadgeLabel = await diveBadgeEl.getAttribute("data-badge-label");
  expect(diveBadgeLabel).toMatch(/^D\d+$/);

  const assistantPill = page.getByTestId("stage-listening-pill");
  await expect(assistantPill).toBeVisible();
  // Strictly one listening pill on stage at a time (no duplicate ListeningIndicator)
  await expect(page.getByTestId("listening-indicator")).toHaveCount(0);

  const toggleTypeBtn = page.getByTestId("voice-toggle-type-btn");
  if (await toggleTypeBtn.isVisible().catch(() => false)) {
    await toggleTypeBtn.click();
  }
  const cmdInput = page.getByTestId("voice-command-input");
  await expect(cmdInput).toBeVisible();

  // Type "please dive into <diveBadgeLabel>" -> spoken confirm + ConfirmCard in right panel
  await cmdInput.fill(`please dive into ${diveBadgeLabel}`);
  await page.getByTestId("voice-command-submit").click();

  await expect(page.getByTestId("voice-spoken-reply")).toContainText(
    /Sure, let me show you around!/i
  );
  // Selected part name is shown inside the single voice pill; ListeningIndicator stays hidden
  await expect(assistantPill).toContainText(/Left ventricle/i);
  await expect(page.getByTestId("listening-indicator")).toHaveCount(0);
  const confirmCard = page.getByTestId("confirm-card");
  await expect(confirmCard).toBeVisible();
  await expect(confirmCard).toContainText(
    new RegExp(`Dive into ${diveBadgeLabel}`, "i")
  );
  await expect(page.getByTestId("confirm-card-accept")).toContainText(
    /Start dive/i
  );

  // Moving pointer over stage and then off to the right panel keeps the lesson PAUSED!
  const stageBox = await stage.boundingBox();
  const confirmBox = await confirmCard.boundingBox();
  expect(stageBox).not.toBeNull();
  expect(confirmBox).not.toBeNull();
  await page.mouse.move(
    stageBox!.x + stageBox!.width * 0.25,
    stageBox!.y + stageBox!.height * 0.25
  );
  await page.mouse.move(
    confirmBox!.x + confirmBox!.width / 2,
    confirmBox!.y + confirmBox!.height / 2
  );
  await page.waitForTimeout(350);
  await expect(confirmCard).toBeVisible();
  await expect(page.getByTestId("controls-play-pause")).toContainText(/Play/i);

  await page.screenshot({
    path: path.join(screenshotsDir, "06-voice-dive-confirm-card.png"),
  });

  // 3. Click ▶ Start dive -> confirm card closes and dive plays into Chapter 3!
  await page.getByTestId("confirm-card-accept").click();
  await expect(confirmCard).toHaveCount(0);
  await expect(page.getByTestId("chapter-pill-2")).toHaveAttribute(
    "data-active",
    "true",
    { timeout: 10_000 }
  );

  // Wait for Chapter 3 to settle for a crisp screenshot
  await expect(badgesLayer).toBeVisible({ timeout: 10_000 });
  await page.screenshot({
    path: path.join(screenshotsDir, "07-after-start-dive.png"),
  });

  // 4. Talk to AI -> "go back" returns to Chapter 2!
  await talkBtn.click();
  if (await toggleTypeBtn.isVisible().catch(() => false)) {
    await toggleTypeBtn.click();
  }
  await expect(cmdInput).toBeVisible();
  await cmdInput.fill("go back");
  await page.getByTestId("voice-command-submit").click();

  await expect(page.getByTestId("chapter-pill-1")).toHaveAttribute(
    "data-active",
    "true",
    { timeout: 10_000 }
  );
  await expect(badgesLayer).toBeVisible({ timeout: 10_000 });

  // 5. Pause WITHOUT pressing Talk to AI (via Play/Pause + Mute mic) -> type "dive into D2" in the
  //    paused stage box (`listening-type-input`) -> still runs local command parse and opens ConfirmCard!
  await page.getByTestId("controls-play-pause").click();
  const micMuteBtn = page.getByTestId("listening-mute-btn");
  if (await micMuteBtn.isVisible({ timeout: 2_000 }).catch(() => false)) {
    await micMuteBtn.click();
  }
  const pausedStageInput = page.getByTestId("listening-type-input");
  await expect(pausedStageInput).toBeVisible();
  await expect(page.getByTestId("stage-listening-pill")).toHaveCount(0);

  await pausedStageInput.fill("dive into D2");
  await pausedStageInput.press("Enter");

  await expect(confirmCard).toBeVisible();
  await expect(confirmCard).toContainText(/Dive into D2/i);
  await expect(page.getByTestId("confirm-card-accept")).toContainText(
    /Create dive-in/i
  );
  // Voice pill takes over cleanly with selected part name and hides ListeningIndicator
  await expect(assistantPill).toBeVisible();
  await expect(assistantPill).toContainText(/Aorta/i);
  await expect(page.getByTestId("listening-indicator")).toHaveCount(0);

  await page.screenshot({
    path: path.join(screenshotsDir, "08-voice-create-dive-confirm-card.png"),
  });

  // Esc cancels the confirm card while staying paused
  await page.keyboard.press("Escape");
  await expect(confirmCard).toHaveCount(0);
});
