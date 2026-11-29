import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";

const screenshotDir = path.resolve(__dirname, "./screenshots");

test.beforeAll(() => {
  fs.mkdirSync(screenshotDir, { recursive: true });
});

async function assertRowVisibleInStrip(
  page: import("@playwright/test").Page,
  testId: string
) {
  const bounds = await page.evaluate((tid) => {
    const track = document.querySelector(
      '[data-testid="chapters-strip-track"]'
    );
    const row = document.querySelector(`[data-testid="${tid}"]`);
    if (!track || !row) return null;
    const trackRect = track.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    return {
      trackLeft: Math.round(trackRect.left),
      trackRight: Math.round(trackRect.right),
      rowLeft: Math.round(rowRect.left),
      rowRight: Math.round(rowRect.right),
      rowHeight: Math.round(rowRect.height),
    };
  }, testId);

  expect(bounds).not.toBeNull();
  expect(
    bounds!.rowLeft,
    `Expected ${testId} left (${bounds!.rowLeft}) >= strip left (${bounds!.trackLeft})`
  ).toBeGreaterThanOrEqual(bounds!.trackLeft - 2);
  expect(
    bounds!.rowRight,
    `Expected ${testId} right (${bounds!.rowRight}) <= strip right (${bounds!.trackRight})`
  ).toBeLessThanOrEqual(bounds!.trackRight + 2);
  expect(bounds!.rowHeight).toBeGreaterThanOrEqual(26);
  expect(bounds!.rowHeight).toBeLessThanOrEqual(30);
}

test("/lesson/heart: creating a dive-in from part card and area select shows blinking under-construction row after current chapter, visible without scrolling, then becomes ✦ chip", async ({
  page,
}) => {
  await page.addInitScript(() => {
    try {
      window.localStorage.setItem("wonderdive:tour:done:v1", "1");
    } catch {
      // Ignore sandboxed iframe storage restrictions
    }
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/lesson/heart", { waitUntil: "networkidle" });

  const playGateBtn = page.getByTestId("controls-play-pause");
  await expect(playGateBtn).toBeEnabled({ timeout: 20_000 });
  await playGateBtn.click();
  await expect(page.getByTestId("start-gate")).toHaveCount(0);

  const stageSvg = page.locator(
    '[data-testid="player-stage"] svg[data-stage-svg="true"]'
  );
  await expect(stageSvg).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(800);

  // 1. Create a dive-in from the Part Card on Chapter 1 (non-dive part D3: Lung)
  const lungBadge = page.getByRole("button", { name: /D3:\s*Lung/i });
  await expect(lungBadge).toBeVisible({ timeout: 5_000 });
  await lungBadge.click();

  const infoCard = page.getByTestId("info-card");
  await expect(infoCard).toBeVisible({ timeout: 5_000 });
  const createPartDiveBtn = page.getByTestId("info-create-dive-btn");
  await expect(createPartDiveBtn).toBeVisible();
  await createPartDiveBtn.click();

  // Animated ✦ ochre-glow token immediately flies from D3: Lung up to the new strip row (~600 ms)
  const flightToken = page.getByTestId("dive-trigger-flight-token");
  await expect(flightToken).toBeVisible({ timeout: 2_000 });
  await expect(flightToken).toContainText("✦");

  // Blinking under-construction row immediately appears inside chapter-slot-0
  const slot0Building = page
    .getByTestId("chapter-slot-0")
    .locator('[data-state="building"]');
  await expect(slot0Building).toBeVisible({ timeout: 3_000 });
  await expect(slot0Building).toHaveAttribute("role", "status");
  await expect(slot0Building).toHaveAttribute("aria-busy", "true");
  await expect(slot0Building).toHaveAttribute(
    "title",
    "Under construction: it appears here when ready"
  );
  await expect(slot0Building).toContainText(/Building:\s*.+~20s/);

  const partBuildingTestId = await slot0Building.getAttribute("data-testid");
  expect(partBuildingTestId).toBeTruthy();
  await assertRowVisibleInStrip(page, partBuildingTestId!);

  // Segment bar under the plate also shows the blinking under-construction ✦ pill
  const segBarBuilding = page
    .getByTestId("block-timeline")
    .locator('[data-block-bonus="building"]');
  await expect(segBarBuilding).toBeVisible({ timeout: 3_000 });
  await expect(segBarBuilding).toContainText("✦");

  // Capture Building screenshot
  await page.screenshot({
    path: path.join(screenshotDir, "dive-building-01-building.png"),
  });

  // When explainer.ready fires (~1.8 s in fixture mode), it becomes the ✦ chip in chapter-slot-0
  // AND the "★ Bonus Level Ready" card appears in the right sidebar below Selected Part (0 px over stage!)
  const slot0Bonus = page
    .getByTestId("chapter-slot-0")
    .locator('[data-testid^="chapter-bonus-"]');
  await expect(slot0Bonus).toBeVisible({ timeout: 8_000 });
  await expect(slot0Bonus).toContainText("✦");
  await expect(slot0Building).toHaveCount(0);

  const controlsPanel = page.getByTestId("controls-panel");
  const sidebarBonusSlot = controlsPanel.getByTestId(
    "controls-bonus-ready-slot"
  );
  const sidebarBonusCard = sidebarBonusSlot.getByTestId("bonus-ready-toast");
  await expect(sidebarBonusCard).toBeVisible({ timeout: 3_000 });
  await expect(sidebarBonusCard).toContainText("Bonus Level Ready");
  await expect(sidebarBonusCard).toContainText("Dive into Lung");
  await expect(
    sidebarBonusCard.getByTestId("bonus-watch-now-btn")
  ).toBeVisible();
  await expect(
    sidebarBonusCard.getByTestId("bonus-keep-watching-btn")
  ).toBeVisible();
  await expect(page.getByTestId("notification-preview")).toHaveCount(0);
  await expect(page.getByTestId("notification-bell-badge")).toHaveText("1");

  // Verify card is strictly below Selected Part inside ControlsPanel and 0 px over player-stage
  const layoutCheck = await page.evaluate(() => {
    const stage = document
      .querySelector('[data-testid="player-stage"]')
      ?.getBoundingClientRect();
    const partSec = document
      .querySelector(
        '[data-testid="controls-panel"] [data-testid="controls-part-section"]'
      )
      ?.getBoundingClientRect();
    const bonusCard = document
      .querySelector(
        '[data-testid="controls-panel"] [data-testid="bonus-ready-toast"]'
      )
      ?.getBoundingClientRect();
    const stageToast = document.querySelector(
      '[data-testid="player-stage"] [data-testid="bonus-ready-toast"]'
    );
    const stageToastDisplay = stageToast
      ? window.getComputedStyle(stageToast).display
      : "none";
    if (!stage || !partSec || !bonusCard) return null;
    return {
      stageRight: Math.round(stage.right),
      bonusLeft: Math.round(bonusCard.left),
      partBottom: Math.round(partSec.bottom),
      bonusTop: Math.round(bonusCard.top),
      stageToastDisplay,
    };
  });
  expect(layoutCheck).not.toBeNull();
  expect(layoutCheck!.bonusLeft).toBeGreaterThanOrEqual(
    layoutCheck!.stageRight
  );
  expect(layoutCheck!.bonusTop).toBeGreaterThanOrEqual(
    layoutCheck!.partBottom - 2
  );
  expect(layoutCheck!.stageToastDisplay).toBe("none");

  // Segment bar under the plate now shows warm ochre/amber ✦ pills with 'Your dive-in: Dive into Lung'
  const onDemandPills = page
    .getByTestId("block-timeline")
    .locator('button[data-block-on-demand="true"]');
  await expect(onDemandPills).toHaveCount(2);
  await expect(onDemandPills.first()).toHaveAttribute(
    "title",
    "Your dive-in: Dive into Lung"
  );
  await expect(onDemandPills.first()).toContainText("✦");

  // Capture Ready screenshot (showing ✦ Dive into Lung in strip + Bonus Level Ready card in right sidebar)
  await page.screenshot({
    path: path.join(screenshotDir, "dive-building-02-ready.png"),
  });

  // Keep watching dismisses sidebar card while bell keeps count = 1
  await sidebarBonusCard.getByTestId("bonus-keep-watching-btn").click();
  await expect(sidebarBonusCard).toHaveCount(0);
  await expect(page.getByTestId("notification-bell-badge")).toHaveText("1");

  // 2. Jump to Chapter 5 (sceneIndex = 4, far right), collapse sidebar, and create a dive-in from Area Select
  await page.getByTestId("chapter-pill-4").click();
  await page.waitForTimeout(400);
  await page.getByTestId("controls-panel-toggle").click();
  await expect(controlsPanel).toHaveAttribute("data-open", "false");

  const stageBox = await page.getByTestId("player-stage").boundingBox();
  expect(stageBox).not.toBeNull();
  const startX = Math.round(stageBox!.x + stageBox!.width * 0.32);
  const startY = Math.round(stageBox!.y + stageBox!.height * 0.32);
  const endX = Math.round(stageBox!.x + stageBox!.width * 0.56);
  const endY = Math.round(stageBox!.y + stageBox!.height * 0.58);

  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(endX, endY, { steps: 6 });
  await page.mouse.up();

  const createAreaBtn = page.getByTestId("create-area-dive-btn");
  await expect(createAreaBtn).toBeVisible({ timeout: 5_000 });
  await createAreaBtn.click();

  // Blinking row appears after Chapter 5 (chapter-slot-4), auto-scrolled into view!
  const slot4Building = page
    .getByTestId("chapter-slot-4")
    .locator('[data-state="building"]');
  await expect(slot4Building).toBeVisible({ timeout: 3_000 });
  await expect(slot4Building).toContainText("Building: Selected area");

  const areaBuildingTestId = await slot4Building.getAttribute("data-testid");
  expect(areaBuildingTestId).toBeTruthy();
  // Wait briefly for smooth horizontal auto-scroll to settle, then verify visible in strip
  await page.waitForTimeout(450);
  await assertRowVisibleInStrip(page, areaBuildingTestId!);

  // Wait for area dive-in to become ✦ chip in the exact same slot (chapter-slot-4);
  // with sidebar collapsed, ONLY the bell badge increments (no card over the stage!)
  const slot4Bonus = page
    .getByTestId("chapter-slot-4")
    .locator('[data-testid^="chapter-bonus-"]');
  await expect(slot4Bonus).toBeVisible({ timeout: 8_000 });
  await expect(slot4Bonus).toContainText(/✦.*Inside the Selected Region/);
  await expect(slot4Building).toHaveCount(0);
  await expect(page.getByTestId("notification-preview")).toHaveCount(0);
  await expect(controlsPanel.getByTestId("bonus-ready-toast")).toHaveCount(0);
  await expect(page.getByTestId("notification-bell-badge")).toBeVisible();

  // 3. Phone width check (390x844): strip & chips remain clean and visible without page overflow
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(250);
  const mobileOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth + 1
  );
  expect(mobileOverflow).toBe(true);
});
