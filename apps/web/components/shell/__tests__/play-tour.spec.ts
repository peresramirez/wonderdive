import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";

const screenshotDir = path.resolve(__dirname, "../__screenshots__");

test.beforeAll(() => {
  fs.mkdirSync(screenshotDir, { recursive: true });
});

test("Issue #165: Play lives only in Controls sidebar, Tour Step 1 points at it on /lesson and /play/<slug>, and starting never self-pauses", async ({
  browser,
}) => {
  // 1. Fresh browser on /lesson/heart: Tour opens at Step 1 pointing at Controls Play; zero stage Play button
  const creatorCtx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  const creatorPage = await creatorCtx.newPage();

  await creatorPage.goto("/lesson/heart?buildSpeed=0.05", {
    waitUntil: "networkidle",
  });

  await expect(creatorPage.getByTestId("start-gate-play")).toHaveCount(0);
  await expect(creatorPage.getByTestId("start-gate-play-anyway")).toHaveCount(0);

  const sidebarPlay = creatorPage.getByTestId("controls-play-pause");
  await expect(sidebarPlay).toBeEnabled({ timeout: 20_000 });
  await expect(creatorPage.getByTestId("build-ready-callout")).toContainText(
    "press Play in Controls"
  );

  const creatorTour = creatorPage.getByTestId("lesson-tour");
  await expect(creatorTour).toBeVisible();
  await expect(creatorTour).toHaveAttribute("data-tour-step", "1");
  await expect(creatorTour).toHaveAttribute("data-tour-anchor", "controls-play");
  await expect(creatorPage.getByTestId("tour-arrow")).toHaveAttribute(
    "data-arrow-side",
    "right"
  );

  await creatorPage.screenshot({
    path: path.join(
      screenshotDir,
      "tour-step1-controls-play-lesson-1440x900.png"
    ),
  });

  // Skip tour, click sidebar Play, and verify playback stays playing > 1 s
  await creatorPage.getByTestId("tour-skip").click();
  await expect(creatorTour).toHaveCount(0);

  await sidebarPlay.click();
  await expect(creatorPage.getByTestId("start-gate")).toHaveCount(0);
  await creatorPage.waitForTimeout(1100);
  await expect(sidebarPlay).toContainText("Pause");
  await creatorCtx.close();

  // 2. Fresh browser on /play/heart-demo: Tour opens AFTER nickname step at Step 1 pointing at Controls Play
  const sharedCtx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  const sharedPage = await sharedCtx.newPage();

  await sharedPage.goto("/play/heart-demo", { waitUntil: "networkidle" });
  await expect(sharedPage.getByTestId("lesson-tour")).toHaveCount(0);

  await sharedPage.getByLabel(/your name/i).fill("Nova");
  await sharedPage.getByRole("button", { name: /enter match/i }).click();

  await expect(sharedPage.getByTestId("lesson-shell")).toHaveAttribute(
    "data-shell-mode",
    "player"
  );
  await expect(sharedPage.getByTestId("start-gate-play")).toHaveCount(0);

  const sharedPlay = sharedPage.getByTestId("controls-play-pause");
  await expect(sharedPlay).toBeEnabled({ timeout: 20_000 });

  const sharedTour = sharedPage.getByTestId("lesson-tour");
  await expect(sharedTour).toBeVisible();
  await expect(sharedTour).toHaveAttribute("data-tour-step", "1");
  await expect(sharedTour).toHaveAttribute("data-tour-anchor", "controls-play");
  await expect(sharedPage.getByTestId("tour-arrow")).toHaveAttribute(
    "data-arrow-side",
    "right"
  );

  await sharedPage.screenshot({
    path: path.join(
      screenshotDir,
      "tour-step1-controls-play-shared-1440x900.png"
    ),
  });

  // Skip/close works and once-per-browser prevents reopening on reload
  await sharedPage.getByTestId("tour-skip").click();
  await expect(sharedTour).toHaveCount(0);

  await sharedPage.reload({ waitUntil: "networkidle" });
  await sharedPage.getByLabel(/your name/i).fill("Nova");
  await sharedPage.getByRole("button", { name: /enter match/i }).click();
  await expect(sharedPage.getByTestId("lesson-shell")).toBeVisible();
  await expect(sharedPage.getByTestId("lesson-tour")).toHaveCount(0);

  await sharedCtx.close();
});
