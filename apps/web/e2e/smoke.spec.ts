import { expect, test } from "@playwright/test";

test("renders landing (/), lesson (/lesson/heart) with all stubs + leaderboard toggle, and /play/[slug] gate", async ({
  page,
}) => {
  // 1. Landing route (/)
  await page.goto("/");
  await expect(page.locator('[data-stub="CreatePanel"]')).toBeVisible();
  await expect(
    page.getByRole("heading", { name: /learning doesn't have to be boring/i })
  ).toBeVisible();

  // Navigate to /lesson/heart via Start Dive
  await page.getByRole("button", { name: /start dive/i }).click();
  await expect(page).toHaveURL(/\/lesson\/heart$/);

  // 2. Lesson route (/lesson/heart): verify all 5 stubs + leaderboard toggle
  await expect(page.locator('[data-stub="Hud"]')).toBeVisible();
  await expect(page.locator('[data-stub="Player"]')).toBeVisible();
  await expect(page.locator('[data-stub="VoiceLayer"]')).toBeVisible();
  await expect(page.locator('[data-stub="QuizLayer"]')).toBeVisible();
  await expect(page.locator('[data-stub="LeaderboardPanel"]')).toBeVisible();

  await page.getByTestId("toggle-leaderboard").click();
  await expect(page.locator('[data-stub="LeaderboardPanel"]')).toHaveCount(0);
  await page.getByTestId("toggle-leaderboard").click();
  await expect(page.locator('[data-stub="LeaderboardPanel"]')).toBeVisible();

  // 3. Shared lesson route (/play/heart-demo): JoinGate -> lesson
  await page.goto("/play/heart-demo");
  await expect(page.locator('[data-stub="JoinGate"]')).toBeVisible();
  await page.getByLabel(/your nickname/i).fill("ArcadeHero");
  await page.getByRole("button", { name: /enter match/i }).click();

  await expect(page.locator('[data-stub="Player"]')).toBeVisible();
  await expect(page.getByText(/playing as arcadehero/i)).toBeVisible();
});
