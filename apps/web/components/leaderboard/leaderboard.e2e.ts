import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

const SCREENSHOTS_DIR = path.resolve(__dirname, "__screenshots__");

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function mintHs256Jwt(
  userId: string,
  isAnonymous: boolean,
  secret: string
): string {
  const header = base64UrlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = base64UrlEncode(
    JSON.stringify({
      sub: userId,
      aud: "authenticated",
      role: "authenticated",
      is_anonymous: isAnonymous,
      exp: Math.floor(Date.now() / 1000) + 3600,
    })
  );
  const sig = base64UrlEncode(
    crypto
      .createHmac("sha256", secret)
      .update(`${header}.${payload}`)
      .digest()
  );
  return `${header}.${payload}.${sig}`;
}

async function attachApiAuth(
  context: BrowserContext,
  apiBaseUrl: string,
  token: string
): Promise<void> {
  if (!apiBaseUrl) return;
  await context.route(`${apiBaseUrl}/v1/**`, async (route) => {
    const req = route.request();
    const type = req.resourceType();
    if (type === "fetch" || type === "xhr") {
      await route.continue({
        headers: {
          ...req.headers(),
          authorization: `Bearer ${token}`,
        },
      });
      return;
    }
    await route.continue();
  });
}

async function suppressSpotlightTour(page: Page): Promise<void> {
  await page.addInitScript(() => {
    try {
      window.localStorage.setItem("wonderdive:tour:done:v1", "1");
    } catch {
      // Ignore storage errors
    }
  });
}

test("creator shares -> second browser context joins as 'pepe' -> same Field Guide UI, asks agent, answers checkpoint, finishes -> leaderboard lists 'pepe'", async ({
  browser,
}) => {
  // Buffer screenshots in memory until the test finishes so writing inside `apps/web/components/`
  // never triggers a `next dev` file-watcher reload mid-test.
  const bufferedScreenshots: Array<{ filename: string; data: Buffer }> = [];

  const e2eHmac =
    process.env.PW_E2E_HMAC ||
    crypto.createHash("sha256").update(__dirname).digest("hex");
  const apiBaseUrl = process.env.PW_E2E_API_BASE_URL || "";

  const creatorJwt = mintHs256Jwt(
    "11111111-1111-4111-8111-111111111101",
    false,
    e2eHmac
  );
  const pepeJwt = mintHs256Jwt(
    "22222222-2222-4222-8222-222222222202",
    true,
    e2eHmac
  );

  // 1. Creator context opens /lesson/demo-heart and shares via TopBar ⋯ menu
  const creatorContext = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    permissions: ["clipboard-read", "clipboard-write"],
  });
  await attachApiAuth(creatorContext, apiBaseUrl, creatorJwt);
  const creatorPage = await creatorContext.newPage();
  await suppressSpotlightTour(creatorPage);

  await creatorPage.goto("/lesson/demo-heart");
  await expect(creatorPage.getByTestId("lesson-shell")).toHaveAttribute(
    "data-shell-mode",
    "creator"
  );
  await creatorPage.getByTestId("topbar-menu").click();
  const shareAction = creatorPage.getByTestId("topbar-share-action");
  await expect(shareAction).toBeVisible();
  await shareAction.click();
  const sharePathEl = creatorPage.getByTestId("topbar-share-path");
  await expect(sharePathEl).toContainText("/play/heart-demo");
  const sharedPath = (await sharePathEl.textContent())?.trim() || "/play/heart-demo";
  await creatorPage.keyboard.press("Escape");

  // 2. Separate browser context opens shared link and joins as "pepe"
  const pepeContext = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    permissions: ["microphone"],
  });
  await attachApiAuth(pepeContext, apiBaseUrl, pepeJwt);
  const pepePage = await pepeContext.newPage();
  await suppressSpotlightTour(pepePage);

  await pepePage.goto(sharedPath);
  await expect(
    pepePage.getByRole("heading", { name: /your name\?/i })
  ).toBeVisible();
  await pepePage.getByLabel(/your name/i).fill("pepe");
  bufferedScreenshots.push({
    filename: "01-join-gate.png",
    data: await pepePage.screenshot(),
  });
  await pepePage.getByRole("button", { name: /enter match/i }).click();

  // 3. Same Field Guide LessonShell in player mode: "Playing as pepe" in TopBar, NO sidebar leaderboard
  const pepeShell = pepePage.getByTestId("lesson-shell");
  await expect(pepeShell).toBeVisible();
  await expect(pepeShell).toHaveAttribute("data-shell-mode", "player");
  await expect(pepePage.getByTestId("topbar-player-badge")).toHaveText(
    "Playing as pepe"
  );
  await expect(pepePage.getByTestId("chapters-strip")).toBeVisible();
  await expect(pepePage.getByTestId("controls-panel")).toBeVisible();
  await expect(pepePage.locator('[data-stub="LeaderboardPanel"]')).toHaveCount(
    0
  );

  // Unlock stage via StartGate Play button and move pointer off stage
  const startGatePlay = pepePage.getByTestId("start-gate-play");
  await expect(startGatePlay).toBeEnabled({ timeout: 20_000 });
  await startGatePlay.click();
  await pepePage.mouse.move(12, 12);

  // 4. "pepe" asks the voice agent via ControlsPanel -> Talk to AI
  const micBtn = pepePage.getByTestId("controls-mic");
  if ((await micBtn.textContent())?.includes("Mic")) {
    await micBtn.click();
  }
  await pepePage.getByTestId("controls-talk-to-ai").click();

  const voiceInput = pepePage.getByTestId("voice-command-input");
  if (!(await voiceInput.isVisible())) {
    await pepePage.getByTestId("voice-toggle-type-btn").click();
  }
  await expect(voiceInput).toBeVisible();
  await voiceInput.fill("What does the aorta do?");
  await pepePage.getByTestId("voice-command-submit").click();

  await expect(
    pepePage.getByText(/Aorta: The body's largest artery/i)
  ).toBeVisible({
    timeout: 15_000,
  });
  bufferedScreenshots.push({
    filename: "02-pepe-voice-agent.png",
    data: await pepePage.screenshot(),
  });

  // Resume playback from voice pause
  await pepePage.getByTestId("controls-play-pause").click();

  // 5. "pepe" triggers & answers Checkpoint 1 ("Left atrium" -> +10 XP, 🔥 1)
  const checkpointBtn = pepePage
    .locator('[data-testid^="chapter-checkpoint-"]')
    .first();
  await checkpointBtn.scrollIntoViewIfNeeded();
  await checkpointBtn.click();

  await expect(
    pepePage.getByRole("button", { name: "Left atrium" })
  ).toBeVisible();
  await pepePage.getByRole("button", { name: "Left atrium" }).click();

  await expect(pepePage.getByTestId("topbar-points")).toHaveAttribute(
    "data-points",
    "10"
  );
  await expect(pepePage.getByTestId("topbar-streak")).toHaveAttribute(
    "data-streak",
    "1"
  );
  bufferedScreenshots.push({
    filename: "03-pepe-checkpoint-xp.png",
    data: await pepePage.screenshot(),
  });

  // 6. "pepe" jumps to the final chapter and clicks Finish Lesson -> EndScreen leaderboard lists "pepe"
  const finalChapterPill = pepePage.getByTestId("chapter-pill-5");
  await finalChapterPill.scrollIntoViewIfNeeded();
  await finalChapterPill.click();

  const finishBtn = pepePage.getByTestId("controls-finish-btn");
  await expect(finishBtn).toBeVisible();
  await finishBtn.click();

  const endLeaderboard = pepePage.getByTestId("end-screen-leaderboard");
  await expect(endLeaderboard).toBeVisible();

  const pepeRow = endLeaderboard.locator('li[data-player-name="pepe"]');
  await expect(pepeRow).toBeVisible();
  await expect(pepeRow).toHaveAttribute("data-is-me", "true");
  await expect(pepeRow).toContainText("You");
  await expect(pepeRow).toContainText("10 XP");

  bufferedScreenshots.push({
    filename: "04-pepe-end-screen-leaderboard.png",
    data: await pepePage.screenshot(),
  });

  // 7. Creator also sees "pepe" (10 XP) live via TopBar ⋯ -> 🏆 Leaderboard modal
  if (apiBaseUrl) {
    await creatorPage.getByTestId("topbar-menu").click();
    await creatorPage.getByTestId("topbar-leaderboard-action").click();
    const creatorLbModal = creatorPage.getByTestId("topbar-leaderboard-modal");
    await expect(creatorLbModal).toBeVisible();
    const pepeInCreator = creatorLbModal.locator('li[data-player-name="pepe"]');
    await expect(pepeInCreator).toBeVisible();
    await expect(pepeInCreator).toHaveAttribute("data-is-me", "false");
    await expect(pepeInCreator).toContainText("10 XP");
  }

  await pepeContext.close();
  await creatorContext.close();

  fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
  for (const shot of bufferedScreenshots) {
    fs.writeFileSync(path.join(SCREENSHOTS_DIR, shot.filename), shot.data);
  }
});
