import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";

const screenshotDir = path.resolve(__dirname, "../__screenshots__");

test.beforeAll(() => {
  fs.mkdirSync(screenshotDir, { recursive: true });
});

test("fixture mode (/lesson/heart): wrong answer -> strike + right answer + continue; time out -> same; finish -> mistakes recap with Rewatch & Practice", async ({
  page,
}) => {
  await page.addInitScript(() => {
    try {
      window.localStorage.setItem("wonderdive:tour:done:v1", "1");
    } catch {
      // Ignore sandboxed iframe storage access
    }
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/lesson/heart", { waitUntil: "networkidle" });

  // Unlock StartGate
  const playGateBtn = page.getByTestId("start-gate-play");
  await expect(playGateBtn).toBeEnabled({ timeout: 20_000 });
  await playGateBtn.click();
  await expect(page.getByTestId("start-gate")).toHaveCount(0);

  // 1. Trigger Checkpoint 1 -> 10 s timer visible -> answer WRONG ("Right atrium")
  await page.getByTestId("chapter-checkpoint-quiz-heart-1").click();
  const dialog = page.getByTestId("quiz-dialog");
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId("quiz-timer")).toBeVisible();
  await expect(page.getByTestId("quiz-timer-seconds")).toContainText(/\d+s/);

  await page.screenshot({
    path: path.join(screenshotDir, "01-quiz-10s-timer-1440x900.png"),
  });

  // Choose wrong option ("Right atrium")
  await page.getByTestId("quiz-option-1").click();
  const missFeedback = page.getByTestId("quiz-miss-feedback");
  await expect(missFeedback).toBeVisible();
  await expect(page.getByTestId("quiz-miss-chosen")).toContainText(
    "Right atrium"
  );
  await expect(page.getByTestId("quiz-miss-right-answer")).toContainText(
    "Left atrium"
  );
  await expect(page.getByTestId("quiz-rewatch-part")).toBeVisible();

  await page.screenshot({
    path: path.join(screenshotDir, "02-quiz-strike-feedback-1440x900.png"),
  });

  // Wait ~2 s -> video continues automatically without re-asking; stage strike badge shows ✗ 1
  await expect(missFeedback).toHaveCount(0, { timeout: 5_000 });
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId("stage-hud-strikes")).toHaveAttribute(
    "data-strikes",
    "1"
  );
  await expect(page.getByTestId("topbar-points")).toHaveAttribute(
    "data-points",
    "0"
  );

  // 2. Trigger Checkpoint 2 -> let the 10 s timer expire -> Time up = strike + right answer + continue
  await page.getByTestId("chapter-checkpoint-quiz-heart-2").click();
  await expect(dialog).toBeVisible();

  // Wait for 10 s timer to expire into miss feedback
  await expect(missFeedback).toBeVisible({ timeout: 12_500 });
  await expect(page.getByTestId("quiz-miss-chosen")).toContainText(/time up/i);
  await expect(page.getByTestId("quiz-miss-right-answer")).toContainText(
    "Inner membrane"
  );

  // Wait ~2 s -> lesson continues / completes
  await expect(missFeedback).toHaveCount(0, { timeout: 5_000 });

  // 3. Finish lesson -> EndScreen lists "Your mistakes (2)" with Rewatch & Practice them again
  const finishGateBtn = page.getByTestId("finish-lesson-btn");
  const controlsFinishBtn = page.getByTestId("controls-finish-btn");
  if (await finishGateBtn.isVisible()) {
    await finishGateBtn.click();
  } else {
    await page.getByTestId("chapter-pill-5").click();
    await expect(controlsFinishBtn).toBeVisible({ timeout: 5_000 });
    await controlsFinishBtn.click();
  }

  await expect(page.getByTestId("end-screen")).toBeVisible();
  await expect(page.getByTestId("end-screen-mistakes-heading")).toHaveText(
    "Your mistakes (2)"
  );
  await expect(
    page.getByTestId("mistake-your-answer-quiz-heart-1")
  ).toContainText("Right atrium");
  await expect(
    page.getByTestId("mistake-right-answer-quiz-heart-1")
  ).toContainText("Left atrium");
  await expect(
    page.getByTestId("mistake-your-answer-quiz-heart-2")
  ).toContainText("time up");
  await expect(
    page.getByTestId("mistake-right-answer-quiz-heart-2")
  ).toContainText("Inner membrane");
  await expect(page.getByTestId("mistake-rewatch-quiz-heart-1")).toBeVisible();
  await expect(page.getByTestId("mistake-rewatch-quiz-heart-2")).toBeVisible();
  await expect(page.getByTestId("mistake-why-quiz-heart-1")).toContainText(
    "Hint: Lungs feed Left first"
  );
  await expect(page.getByTestId("end-screen-practice-btn")).toBeVisible();

  await page.screenshot({
    path: path.join(screenshotDir, "03-end-screen-mistakes-recap-1440x900.png"),
  });

  // Verify phone width (390x844) renders cleanly too
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(200);
  await expect(page.getByTestId("end-screen-mistakes-heading")).toBeVisible();
  await page.screenshot({
    path: path.join(screenshotDir, "04-end-screen-mistakes-mobile-390x844.png"),
  });

  // Verify Rewatch closes EndScreen and resumes lesson at the missed chapter
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByTestId("mistake-rewatch-quiz-heart-1").click();
  await expect(page.getByTestId("end-screen")).toHaveCount(0);
});
