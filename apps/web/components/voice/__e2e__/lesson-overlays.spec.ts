import path from "node:path";
import { expect, test } from "@playwright/test";

const screenshotsDir = path.resolve(__dirname, "../__screenshots__");

test("Issue #95: notification bell dock next to stage (clear after 2s, red badge, expand, Esc/outside, Watch now), 4-corner cursor part popups, and Field Guide overlays", async ({
  page,
}) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/lesson/heart");

  // Dismiss 4-step tour
  const skipTourBtn = page.getByTestId("tour-skip");
  await expect(skipTourBtn).toBeVisible({ timeout: 10_000 });
  await skipTourBtn.click();
  await expect(page.getByTestId("lesson-tour")).toHaveCount(0);

  // Unlock audio + start lesson via StartGate
  const startGatePlay = page.getByTestId("start-gate-play");
  await expect(startGatePlay).toBeVisible({ timeout: 15_000 });
  await startGatePlay.click();
  await expect(page.getByTestId("start-gate")).toHaveCount(0);

  const startNowBtn = page.getByRole("button", { name: /start now/i });
  if (await startNowBtn.isVisible({ timeout: 4_000 }).catch(() => false)) {
    await startNowBtn.click();
  }

  const stage = page.getByTestId("player-stage");
  await expect(stage.locator("svg[data-stage-svg]")).toBeAttached({
    timeout: 15_000,
  });

  // Verify zero page scroll with the new bell dock gutter at 1440x900
  const scrollMetrics = await page.evaluate(() => ({
    scrollHeight: document.documentElement.scrollHeight,
    innerHeight: window.innerHeight,
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(scrollMetrics.scrollHeight).toBeLessThanOrEqual(
    scrollMetrics.innerHeight
  );
  expect(scrollMetrics.scrollWidth).toBeLessThanOrEqual(
    scrollMetrics.innerWidth
  );

  // Verify the bell button sits NEXT to the stage (not inside player-stage)
  const bellBtn = page.getByTestId("notification-bell-button");
  await expect(bellBtn).toBeVisible();
  const initialStageBox = await stage.boundingBox();
  const initialBellBox = await bellBtn.boundingBox();
  expect(initialStageBox).not.toBeNull();
  expect(initialBellBox).not.toBeNull();
  expect(initialBellBox!.x).toBeGreaterThanOrEqual(
    initialStageBox!.x + initialStageBox!.width
  );

  // Wait for Scene 0 labels & badges to settle, then pause so Scene 0 doesn't auto-dive mid-test
  const badgesLayer = page.getByTestId("dive-badges-layer");
  await expect(badgesLayer).toBeVisible({ timeout: 10_000 });
  await page.getByTestId("controls-play-pause").click();
  await expect(badgesLayer).toBeVisible();

  // ── 1. Part click at all 4 stage corners: card fully visible next to cursor, never under cursor, Dive in reachable without crossing other parts ──
  const stageBox = (await stage.boundingBox())!;
  const cornerDefs = [
    {
      partKey: "heart",
      corner: "top-left",
      left: 16,
      top: 16,
    },
    {
      partKey: "lung",
      corner: "top-right",
      left: Math.round(stageBox.width - 46),
      top: 16,
    },
    {
      partKey: "heart",
      corner: "bottom-left",
      left: 16,
      top: Math.round(stageBox.height - 38),
    },
    {
      partKey: "lung",
      corner: "bottom-right",
      left: Math.round(stageBox.width - 46),
      top: Math.round(stageBox.height - 38),
    },
  ];

  await page.evaluate((defs) => {
    const layer = document.querySelector<HTMLElement>(
      '[data-testid="dive-badges-layer"]'
    );
    if (!layer) return;
    for (const c of defs) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.setAttribute("data-part-key", c.partKey);
      btn.setAttribute("data-badge-label", c.partKey === "heart" ? "D5" : "D3");
      btn.setAttribute("data-corner-probe", c.corner);
      btn.setAttribute("data-player-ui", "true");
      btn.style.position = "absolute";
      btn.style.left = `${c.left}px`;
      btn.style.top = `${c.top}px`;
      btn.style.width = "30px";
      btn.style.height = "22px";
      btn.style.pointerEvents = "auto";
      btn.style.opacity = "0.01";
      btn.addEventListener("click", (ev) => ev.stopPropagation());
      layer.appendChild(btn);
    }
  }, cornerDefs);

  for (const target of cornerDefs) {
    const probeLoc = stage.locator(`button[data-corner-probe="${target.corner}"]`);
    const probeBox = (await probeLoc.boundingBox())!;
    const clickX = probeBox.x + probeBox.width / 2;
    const clickY = probeBox.y + probeBox.height / 2;

    await page.mouse.click(clickX, clickY);
    const infoCard = page.getByTestId("info-card");
    await expect(infoCard).toBeVisible();

    const expectedTitle = target.partKey === "heart" ? /Heart/i : /Lung/i;
    await expect(infoCard).toContainText(expectedTitle);

    const cardBox = (await infoCard.boundingBox())!;
    // Card is 100% inside the stage bounds
    expect(cardBox.x, `${target.corner} x >= stage.x`).toBeGreaterThanOrEqual(
      stageBox.x - 1
    );
    expect(cardBox.y, `${target.corner} y >= stage.y`).toBeGreaterThanOrEqual(
      stageBox.y - 1
    );
    expect(
      cardBox.x + cardBox.width,
      `${target.corner} right <= stage.right`
    ).toBeLessThanOrEqual(stageBox.x + stageBox.width + 2);
    expect(
      cardBox.y + cardBox.height,
      `${target.corner} bottom <= stage.bottom`
    ).toBeLessThanOrEqual(stageBox.y + stageBox.height + 2);

    // Card is NEVER under the cursor
    const underCursor =
      clickX >= cardBox.x &&
      clickX <= cardBox.x + cardBox.width &&
      clickY >= cardBox.y &&
      clickY <= cardBox.y + cardBox.height;
    expect(underCursor, `${target.corner} not under cursor`).toBe(false);

    // Move mouse straight from cursor to Dive in / ✨ Create dive-in button -> never switches to another part!
    const diveActionBtn =
      target.partKey === "heart"
        ? page.getByTestId("info-dive-btn")
        : page.getByTestId("info-create-dive-btn");
    await expect(diveActionBtn).toBeVisible();
    const btnBox = (await diveActionBtn.boundingBox())!;
    await page.mouse.move(
      btnBox.x + btnBox.width / 2,
      btnBox.y + btnBox.height / 2,
      { steps: 6 }
    );
    await page.waitForTimeout(160);
    await expect(infoCard).toContainText(expectedTitle);

    if (target.corner === "top-right") {
      await page.screenshot({
        path: path.join(screenshotsDir, "09-part-popup-corner-top-right.png"),
      });
    }
    if (target.corner === "bottom-left") {
      await page.screenshot({
        path: path.join(screenshotsDir, "10-part-popup-corner-bottom-left.png"),
      });
    }

    // Clear part selection (keeping Scene 0 paused on Plate 01) before testing the next corner
    await page.getByTestId("controls-part-clear").click();
    await expect(infoCard).toHaveCount(0);
  }

  // Remove synthetic corner probes before capturing clean bonus notification screenshots
  await page.evaluate(() => {
    document
      .querySelectorAll("[data-corner-probe]")
      .forEach((el) => el.remove());
  });

  // ── 2. Bonus level ready -> preview shows ~1.5 s -> stage 100% clear 2 s later + red badge on bell -> click expands -> Esc/outside collapses -> Watch now works ──
  const lungBadgeOrPart = stage.locator('svg [data-label="lung"]').first();
  const lungBox = await lungBadgeOrPart.boundingBox();
  if (lungBox) {
    await page.mouse.click(
      lungBox.x + lungBox.width / 2,
      lungBox.y + lungBox.height / 2
    );
  } else {
    await lungBadgeOrPart.dispatchEvent("click", { bubbles: true });
  }

  const createDiveBtn = page.getByTestId("info-create-dive-btn");
  await expect(createDiveBtn).toBeVisible();
  await createDiveBtn.click();

  // Wait for fixture explainer.ready (~1.8 s) to arrive so the bonus-ready preview fires
  await expect(page.getByTestId("bonus-ready-toast").first()).toBeVisible({
    timeout: 8_000,
  });

  // Wait 2.0 s after bonus-ready arrived -> preview MUST collapse; stage MUST be 100% unobstructed!
  await page.waitForTimeout(2000);
  await expect(page.getByTestId("notification-preview")).toHaveCount(0);
  await expect(page.getByTestId("bonus-ready-toast")).toHaveCount(0);
  await expect(page.getByTestId("render-offer-banner")).toHaveCount(0);

  // Bell shows the red badge count next to the stage
  const bellBadge = page.getByTestId("notification-bell-badge");
  await expect(bellBadge).toBeVisible();
  const badgeCountNum = Number(await bellBadge.textContent());
  expect(badgeCountNum).toBeGreaterThanOrEqual(1);

  await page.screenshot({
    path: path.join(screenshotsDir, "11-bell-dock-stage-clear-after-2s.png"),
  });

  // Click bell -> notification list expands
  await bellBtn.click();
  const bellPanel = page.getByTestId("notification-bell-panel");
  await expect(bellPanel).toBeVisible();
  await expect(bellPanel.getByTestId("bonus-watch-now-btn").first()).toBeVisible();

  await page.screenshot({
    path: path.join(screenshotsDir, "12-bell-dock-expanded-notifications.png"),
  });

  // Press Escape -> collapses
  await page.keyboard.press("Escape");
  await expect(bellPanel).toHaveCount(0);

  // Click bell -> click outside on stage -> collapses
  await bellBtn.click();
  await expect(bellPanel).toBeVisible();
  await page.mouse.click(stageBox.x + 60, stageBox.y + 60);
  await expect(bellPanel).toHaveCount(0);

  // Click bell -> click Watch now -> launches the bonus level!
  await bellBtn.click();
  await expect(bellPanel).toBeVisible();
  await bellPanel.getByTestId("bonus-watch-now-btn").first().click();
  await expect(bellPanel).toHaveCount(0);
  await expect(page.locator('[data-stage-level-badge="bonus"]')).toBeVisible({
    timeout: 8_000,
  });
});
