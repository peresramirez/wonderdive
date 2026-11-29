import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";

const screenshotDir = path.resolve(__dirname, "../__screenshots__");

test.beforeAll(() => {
  fs.mkdirSync(screenshotDir, { recursive: true });
});

test("Field Guide landing (/): zero console errors, zero third-party requests, Space bar works in hero/composer, showcase demos + More demos modal, Join -> /play/<slug>", async ({
  page,
}) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const externalRequests: string[] = [];
  const responseWeights = new Map<
    string,
    { type: string; bytes: number }
  >();

  page.on("console", (msg) => {
    if (msg.type() === "error") {
      consoleErrors.push(msg.text());
    }
  });
  page.on("pageerror", (err) => {
    pageErrors.push(err.message);
  });
  page.on("request", (req) => {
    const url = req.url();
    if (url.startsWith("data:") || url.startsWith("blob:")) return;
    const host = new URL(url).hostname;
    if (host !== "127.0.0.1" && host !== "localhost") {
      externalRequests.push(url);
    }
  });
  page.on("response", async (res) => {
    try {
      const url = new URL(res.url());
      if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") return;
      const buf = await res.body();
      responseWeights.set(url.pathname + url.search, {
        type: res.request().resourceType(),
        bytes: buf.byteLength,
      });
    } catch {
      // Ignore redirected / aborted responses
    }
  });

  // 1. Desktop landing at /
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/", { waitUntil: "networkidle" });

  await expect(page.getByTestId("field-guide-landing")).toBeVisible();
  await expect(
    page.getByRole("heading", {
      level: 1,
      name: /learning doesn’t have to be boring/i,
    })
  ).toBeVisible();

  // Wait for self-drawing explorer SVG to mount inside hero button
  const portraitBtn = page.getByRole("button", {
    name: /draw the explorer illustration again/i,
  });
  await expect(portraitBtn.locator("svg")).toBeAttached();

  // Record initial landing page weight before navigating away
  let totalLandingBytes = 0;
  const byType: Record<string, number> = {};
  for (const { type, bytes } of responseWeights.values()) {
    totalLandingBytes += bytes;
    byType[type] = (byType[type] ?? 0) + bytes;
  }
  console.log(
    `[PAGE_WEIGHT] total=${totalLandingBytes} bytes (${(totalLandingBytes / 1024).toFixed(1)} KB) breakdown=${JSON.stringify(byType)}`
  );

  // Allow hero sketch animation to settle so screenshot shows rich color illustration
  await page.waitForTimeout(2600);
  await page.screenshot({
    path: path.join(screenshotDir, "01-landing-desktop-1440x900.png"),
    fullPage: true,
  });

  // Verify More demos modal on desktop (all 5 demos + Esc close)
  await page.getByTestId("more-demos-button").click();
  const moreDemosModal = page.getByTestId("more-demos-modal");
  await expect(moreDemosModal).toBeVisible();
  for (const slug of [
    "solar-system",
    "dinosaurs",
    "heart",
    "volcano",
    "photosynthesis",
  ]) {
    await expect(
      moreDemosModal.getByTestId(`more-demo-watch-${slug}`)
    ).toHaveAttribute("href", `/lesson/demo-${slug}`);
    await expect(
      moreDemosModal.getByTestId(`more-demo-match-${slug}`)
    ).toHaveAttribute("href", `/play/${slug}-demo`);
  }
  await page.screenshot({
    path: path.join(screenshotDir, "04-more-demos-modal-desktop-1440x900.png"),
  });
  await page.keyboard.press("Escape");
  await expect(moreDemosModal).toBeHidden();

  // Verify gear popover opens above tour and closes on Escape
  await page.getByRole("button", { name: /lesson settings/i }).click();
  const prefsSection = page.getByRole("region", { name: /lesson settings/i });
  await expect(prefsSection).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(prefsSection).toBeHidden();

  // 2. Mobile viewport check (zero horizontal overflow + More demos modal phone width)
  await page.setViewportSize({ width: 390, height: 844 });
  const overflowPx = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth
  );
  expect(overflowPx).toBeLessThanOrEqual(0);
  await page.screenshot({
    path: path.join(screenshotDir, "02-landing-mobile-390x844.png"),
    fullPage: true,
  });

  await page.getByTestId("more-demos-button").click();
  await expect(moreDemosModal).toBeVisible();
  const modalOverflowPx = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth
  );
  expect(modalOverflowPx).toBeLessThanOrEqual(0);
  await page.screenshot({
    path: path.join(screenshotDir, "05-more-demos-modal-mobile-390x844.png"),
  });
  await page.keyboard.press("Escape");
  await expect(moreDemosModal).toBeHidden();

  // 3. Hero question focus -> opens Composer modal -> real keyboard typing with spaces -> Create video -> /lesson/heart
  await page.setViewportSize({ width: 1440, height: 900 });
  const heroInput = page.getByLabel(/what do you wonder about/i);
  await heroInput.click();
  const composerModal = page.getByRole("dialog", { name: /lesson composer/i });
  await expect(composerModal).toBeVisible();
  const composerInput = composerModal.getByLabel(/what do you want to learn/i);
  await expect(composerInput).toBeFocused();
  await page.keyboard.type("how do bees fly");
  await expect(composerInput).toHaveValue("how do bees fly");

  // Closing Composer modal syncs spaced text back to hero textarea and allows typing more spaces directly
  await page.keyboard.press("Escape");
  await expect(composerModal).toBeHidden();
  await expect(heroInput).toBeFocused();
  await expect(heroInput).toHaveValue("how do bees fly");
  await page.keyboard.type(" in wind");
  await expect(heroInput).toHaveValue("how do bees fly in wind");

  // Reopen Composer modal and submit -> /lesson/heart directly
  await heroInput.click();
  await expect(composerModal).toBeVisible();
  await expect(composerInput).toHaveValue("how do bees fly in wind");
  await composerModal.getByRole("button", { name: /^create video$/i }).click();

  await expect(page).toHaveURL(/\/lesson\/heart$/);
  await expect(page.locator(".theatre")).toBeVisible();

  // 4. Watch demo cards -> /lesson/demo-solar-system, /lesson/demo-dinosaurs, /lesson/demo-heart
  await page.goto("/");
  await expect(page.getByTestId("demo-card-solar-system")).toHaveAttribute(
    "href",
    "/lesson/demo-solar-system"
  );
  await expect(page.getByTestId("demo-card-dinosaurs")).toHaveAttribute(
    "href",
    "/lesson/demo-dinosaurs"
  );
  await expect(page.getByTestId("demo-card-heart")).toHaveAttribute(
    "href",
    "/lesson/demo-heart"
  );
  await page.getByTestId("demo-card-heart").click();
  await expect(page).toHaveURL(/\/lesson\/demo-heart$/);
  await expect(page.locator(".theatre")).toBeVisible();

  // 5. Join a match -> slug field -> /play/<slug>
  await page.goto("/");
  await page.getByLabel(/join a match/i).fill("heart-demo");
  await page.getByRole("button", { name: /^join match$/i }).click();
  await expect(page).toHaveURL(/\/play\/heart-demo$/);
  await expect(page.locator('[data-stub="JoinGate"]')).toBeVisible();

  expect(externalRequests).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test("prefers-reduced-motion shows finished explorer illustration immediately and pauses tour", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/", { waitUntil: "networkidle" });

  const portraitBtn = page.getByRole("button", {
    name: /draw the explorer illustration again/i,
  });
  await expect(portraitBtn).toHaveAttribute("data-reduced-motion", "true");
  await expect(portraitBtn.locator("img")).toBeVisible();
  await expect(page.getByRole("button", { name: "Play tour" })).toBeVisible();
});

test("2-min demo video modal opens 16:9 lazy Vimeo iframe with zero CSP violations, fits 390px phone width, and closes on Escape (#171)", async ({
  page,
}) => {
  const cspViolations: string[] = [];
  await page.addInitScript(() => {
    window.addEventListener("securitypolicyviolation", (event) => {
      (window as unknown as { __cspViolations?: string[] }).__cspViolations ??=
        [];
      (window as unknown as { __cspViolations: string[] }).__cspViolations.push(
        `${event.effectiveDirective}:${event.blockedURI}`
      );
    });
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/", { waitUntil: "domcontentloaded" });

  const watchBtn = page.getByTestId("watch-demo-video-button");
  await expect(watchBtn).toBeVisible();
  await watchBtn.click();

  const modal = page.getByTestId("demo-video-modal");
  await expect(modal).toBeVisible();
  const iframe = modal.getByTestId("demo-video-iframe");
  await expect(iframe).toHaveAttribute(
    "src",
    "https://player.vimeo.com/video/1250995306?dnt=1"
  );
  await expect(iframe).toHaveAttribute(
    "title",
    "Wonderdive — 2-minute demo video"
  );
  await expect(iframe).toHaveAttribute("loading", "lazy");

  const overflowPx = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth
  );
  expect(overflowPx).toBeLessThanOrEqual(0);

  const recorded = await page.evaluate(
    () =>
      (window as unknown as { __cspViolations?: string[] }).__cspViolations ??
      []
  );
  cspViolations.push(...recorded);
  expect(cspViolations).toEqual([]);

  await page.keyboard.press("Escape");
  await expect(modal).toBeHidden();
  await expect(watchBtn).toBeFocused();
});
