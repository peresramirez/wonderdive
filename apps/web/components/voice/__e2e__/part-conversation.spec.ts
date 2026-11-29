import path from "node:path";
import { expect, test } from "@playwright/test";

const screenshotsDir = path.resolve(__dirname, "../__screenshots__");

test("Issue #53 on redesigned /lesson/heart (#61): StartGate -> stage-overlay part conversation (Dive in vs ✨ Create dive-in -> offer -> resume -> toast -> slotted) + area drag + screenshots", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/lesson/heart");

  // Dismiss 4-step first-visit tour once hydrated
  const skipTourBtn = page.getByRole("button", { name: /^skip$/i });
  await expect(skipTourBtn).toBeVisible({ timeout: 5_000 });
  await skipTourBtn.click();

  // Click ▶ Play on #61's StartGate (unlocks Web Audio + grants mic once via session-store)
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
  await expect(stage).toBeVisible();
  await expect(page.locator('[data-stub="VoiceLayer"]')).toBeVisible();

  // Verify zero page scroll & zero legacy bottom voice UI below the stage
  await expect(page.getByText(/Push to Talk/i)).toHaveCount(0);
  await expect(page.getByTestId("part-picker")).toHaveCount(0);
  await expect(page.getByText(/Try asking/i)).toHaveCount(0);

  // Wait for Scene 0 SVG (`b1-body.svg`, `data-stage-svg`) and labels to draw onto the stage
  const stageSvg = stage.locator("svg[data-stage-svg]");
  await expect(stageSvg).toBeAttached({ timeout: 15_000 });
  const heartPart = stage.locator('svg [data-label="heart"]');
  const lungPart = stage.locator('svg [data-label="lung"]');
  await expect(heartPart).toBeAttached({ timeout: 10_000 });
  await expect(lungPart).toBeAttached({ timeout: 10_000 });
  // Let stroke draw-on reveal the diagram cleanly for crisp screenshots
  await page.waitForTimeout(2600);

  // 1. Click `heart` (Scene 0's `dive_into` part)
  //    -> Player's built-in `part-info-card` MUST NOT appear (`showInfoCard={false}`)!
  //    -> VoiceLayer's `info-card` opens NEXT TO `heart` ON the stage!
  await heartPart.dispatchEvent("click", { bubbles: true });

  await expect(page.getByTestId("part-info-card")).toHaveCount(0);
  const infoCard = page.getByTestId("info-card");
  await expect(infoCard).toBeVisible();
  await expect(page.getByTestId("part-greeting")).toContainText(
    "Hmm, curious about the heart? Ask me anything about it."
  );
  await expect(page.getByTestId("info-deeper-text")).toContainText(
    /Muscular pump that pushes blood/i
  );
  // Wait ~250ms for canned greeting WAV to finish -> pulsing `🎙 I'm listening` badge active!
  await expect(infoCard.getByTestId("mic-state-badge")).toContainText(
    /I'm listening/i,
    { timeout: 4_000 }
  );
  await expect(page.getByTestId("info-dive-btn")).toContainText(/Dive in/i);

  const stageBox = await stage.boundingBox();
  const cardBox = await infoCard.boundingBox();
  expect(stageBox).not.toBeNull();
  expect(cardBox).not.toBeNull();
  expect(cardBox!.x).toBeGreaterThanOrEqual(stageBox!.x);
  expect(cardBox!.y).toBeGreaterThanOrEqual(stageBox!.y);
  expect(cardBox!.x + cardBox!.width).toBeLessThanOrEqual(
    stageBox!.x + stageBox!.width + 2
  );

  await page.screenshot({
    path: path.join(screenshotsDir, "01-part-card-dive-in.png"),
  });

  // 2. Click `lung` (part WITHOUT a prepared dive) -> shows `✨ Create dive-in`
  await lungPart.dispatchEvent("click", { bubbles: true });
  await expect(page.getByTestId("part-info-card")).toHaveCount(0);
  await expect(page.getByTestId("part-greeting")).toContainText(
    "Hmm, curious about the lung? Ask me anything about it."
  );
  await expect(page.getByTestId("info-deeper-text")).toContainText(
    /Adds fresh oxygen to the blood/i
  );
  const createDiveBtn = page.getByTestId("info-create-dive-btn");
  await expect(createDiveBtn).toHaveText("✨ Create dive-in");
  await expect(infoCard.getByTestId("mic-state-badge")).toContainText(
    /I'm listening/i,
    { timeout: 4_000 }
  );

  await page.screenshot({
    path: path.join(screenshotsDir, "02-part-card-create-dive-in.png"),
  });

  // Click `✨ Create dive-in` -> offer banner -> lesson continues -> toast -> slotted in timeline!
  await createDiveBtn.click();

  await expect(page.getByTestId("render-offer-banner")).toContainText(
    "Great pick! I'm drawing a dive into the lung. Let's keep watching meanwhile."
  );
  await expect(page.getByTestId("rendering-chip")).toBeVisible();

  await expect(page.getByTestId("bonus-ready-toast").first()).toBeVisible({
    timeout: 8_000,
  });
  await expect(
    page.locator('[data-testid="block-timeline"] [data-block-bonus="true"]')
  ).toHaveCount(2);

  await page.screenshot({
    path: path.join(screenshotsDir, "03-bonus-dive-ready-toast-slotted.png"),
  });

  // Wait for ~1.5 s preview to collapse into the notification bell dock next to the stage (#95)
  await page.waitForTimeout(1700);
  await expect(page.getByTestId("bonus-ready-toast")).toHaveCount(0);
  await expect(page.getByTestId("render-offer-banner")).toHaveCount(0);
  await expect(page.getByTestId("notification-bell-badge")).toBeVisible();

  // 3. Drag an area box across the stage -> opens `✨ Create dive-in for this area` next to area -> Esc clears!
  const dragStartX = stageBox!.x + stageBox!.width * 0.22;
  const dragStartY = stageBox!.y + stageBox!.height * 0.26;
  const dragEndX = stageBox!.x + stageBox!.width * 0.44;
  const dragEndY = stageBox!.y + stageBox!.height * 0.56;

  await page.mouse.move(dragStartX, dragStartY);
  await page.mouse.down();
  await page.mouse.move(dragEndX, dragEndY, { steps: 8 });
  await expect(page.getByTestId("area-selection-box")).toBeVisible();
  await page.mouse.up();

  await expect(page.getByTestId("area-selected-box")).toBeVisible();
  await expect(page.getByTestId("create-area-dive-btn")).toHaveText(
    "✨ Create dive-in for this area"
  );

  await page.screenshot({
    path: path.join(screenshotsDir, "04-area-select-create-dive-in.png"),
  });

  await page.keyboard.press("Escape");
  await expect(page.getByTestId("area-selected-box")).toHaveCount(0);
});
