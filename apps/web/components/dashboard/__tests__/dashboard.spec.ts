import fs from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

const screenshotDir = path.resolve(__dirname, "../__screenshots__");

test.beforeAll(() => {
  fs.mkdirSync(screenshotDir, { recursive: true });
});

async function expectZeroBrokenImages(page: Page) {
  const brokenImages = await page.evaluate(() => {
    const imgs = Array.from(document.querySelectorAll("img"));
    return imgs
      .filter((img) => {
        const style = window.getComputedStyle(img);
        if (style.display === "none" || style.visibility === "hidden") {
          return false;
        }
        return !img.complete || img.naturalWidth === 0;
      })
      .map((img) => img.getAttribute("src") ?? "<missing-src>");
  });
  expect(brokenImages).toEqual([]);
}

test("Field Guide dashboard (/dashboard) & landing modal (/): minimalist composer at 1440px and 390px, zero broken images, modal fits without scrolling (#66, #101)", async ({
  page,
}) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const externalRequests: string[] = [];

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

  // 1. Desktop /dashboard at 1440x900 (empty state with inline leaf SVG + explorer illustration + cached heart plate)
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/dashboard", { waitUntil: "networkidle" });

  await expect(page.getByTestId("field-guide-dashboard")).toBeVisible();
  await expect(page.locator('svg[data-testid="leaf-mark"]')).toBeVisible();
  await expect(
    page.getByRole("link", { name: /wonderdive home/i })
  ).toHaveAttribute("href", "/");
  const mainNav = page.getByRole("navigation", { name: "Main" });
  await expect(
    mainNav.getByRole("link", { name: "How it works" })
  ).toBeVisible();
  await expect(
    mainNav.getByRole("link", { name: "Play together" })
  ).toBeVisible();
  await expect(
    mainNav.getByRole("link", { name: "Dashboard" })
  ).toHaveAttribute("aria-current", "page");

  await expect(page.getByTestId("my-lessons-empty")).toBeVisible();
  await expect(
    page.locator('img[src="/landing/explorer-cutout.webp"]')
  ).toBeVisible();
  await expect(page.getByTestId("dashboard-demo-shelf")).toBeVisible();
  await expect(page.getByTestId("demo-card-heart")).toBeVisible();
  await expect(page.getByTestId("demo-card-volcano")).toBeVisible();
  await expect(page.getByTestId("demo-card-photosynthesis")).toBeVisible();
  await expectZeroBrokenImages(page);

  await page.screenshot({
    path: path.join(screenshotDir, "01-dashboard-desktop-empty-1440x900.png"),
    fullPage: true,
  });

  // 2. Desktop /dashboard?demo=plates
  await page.goto(
    "/dashboard?demo=plates&topic=Why%20does%20a%20shorter%20string%20sound%20higher%3F",
    { waitUntil: "networkidle" }
  );
  await expect(page.getByLabel(/what do you want to learn/i)).toHaveValue(
    "Why does a shorter string sound higher?"
  );
  await expect(page.getByTestId("lesson-plate")).toHaveCount(2);
  await expectZeroBrokenImages(page);

  await page.screenshot({
    path: path.join(screenshotDir, "02-dashboard-desktop-plates-1440x900.png"),
    fullPage: true,
  });

  // 3. Phone width /dashboard (390x844) with zero horizontal overflow & zero broken images
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/dashboard", { waitUntil: "networkidle" });
  const overflowPx = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth
  );
  expect(overflowPx).toBeLessThanOrEqual(0);
  await expectZeroBrokenImages(page);

  await page.screenshot({
    path: path.join(screenshotDir, "03-dashboard-mobile-390x844.png"),
    fullPage: true,
  });

  // 4. End-to-end composer flow: settings popover + language menu + attach PNG/PDF chips + Create video -> dark .theatre
  await page.setViewportSize({ width: 1280, height: 840 });
  await page.goto("/dashboard", { waitUntil: "networkidle" });

  await page.getByRole("button", { name: "Photosynthesis" }).click();
  await page.getByTestId("composer-settings-trigger").click();
  const settingsPopover = page.getByTestId("composer-settings-popover");
  await settingsPopover.getByRole("button", { name: "Adult" }).click();
  await settingsPopover.getByRole("button", { name: "Photo reveal" }).click();
  await page.keyboard.press("Escape");

  await page.getByTestId("composer-language-trigger").click();
  await page.getByRole("menuitemradio", { name: /Deutsch/ }).click();

  const fileInput = page.getByTestId("file-upload-input");
  await fileInput.setInputFiles([
    {
      name: "leaf-diagram.png",
      mimeType: "image/png",
      buffer: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64"
      ),
    },
    {
      name: "notes.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.from("%PDF-1.4\n%test\n"),
    },
  ]);

  const inputBox = page.getByTestId("composer-input-box");
  await expect(
    inputBox.getByAltText("Preview of leaf-diagram.png")
  ).toBeVisible();
  await expect(inputBox.getByText("notes.pdf", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: /^create video$/i }).click();
  await expect(page).toHaveURL(/\/lesson\/heart$/);
  await expect(page.locator(".theatre")).toBeVisible();

  // 5. Landing hero -> click question opens minimalist Composer modal at 1440px and 390px, fits without scrolling, zero broken images
  await page.evaluate(() => window.localStorage.removeItem("wonderdive:language"));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/", { waitUntil: "networkidle" });
  await page.getByLabel(/what do you wonder about/i).click();
  const modal = page.getByRole("dialog");
  await expect(modal).toBeVisible();
  await expect(modal.locator('svg[data-testid="leaf-mark"]')).toBeVisible();
  await modal
    .getByLabel(/what do you want to learn/i)
    .fill("Why does a shorter string sound higher?");

  await expectZeroBrokenImages(page);
  const desktopModalMetrics = await modal.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return {
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      top: rect.top,
      bottom: rect.bottom,
      viewportHeight: window.innerHeight,
    };
  });
  expect(desktopModalMetrics.scrollHeight).toBeLessThanOrEqual(
    desktopModalMetrics.clientHeight + 1
  );
  expect(desktopModalMetrics.top).toBeGreaterThanOrEqual(0);
  expect(desktopModalMetrics.bottom).toBeLessThanOrEqual(
    desktopModalMetrics.viewportHeight
  );

  await page.screenshot({
    path: path.join(
      screenshotDir,
      "04-landing-composer-modal-1440x900.png"
    ),
  });

  // Phone modal check at 390x844 (zero horizontal overflow + fits without scrolling + zero broken images)
  await page.setViewportSize({ width: 390, height: 844 });
  const modalOverflowPx = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth
  );
  expect(modalOverflowPx).toBeLessThanOrEqual(0);
  await expectZeroBrokenImages(page);

  const mobileModalMetrics = await modal.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return {
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      top: rect.top,
      bottom: rect.bottom,
      viewportHeight: window.innerHeight,
    };
  });
  expect(mobileModalMetrics.scrollHeight).toBeLessThanOrEqual(
    mobileModalMetrics.clientHeight + 1
  );
  expect(mobileModalMetrics.top).toBeGreaterThanOrEqual(0);
  expect(mobileModalMetrics.bottom).toBeLessThanOrEqual(
    mobileModalMetrics.viewportHeight
  );

  await page.screenshot({
    path: path.join(
      screenshotDir,
      "05-landing-composer-modal-mobile-390x844.png"
    ),
  });

  // Submit from modal navigates directly to /lesson/heart (never /dashboard)
  await modal.getByRole("button", { name: /^create video$/i }).click();
  await expect(page).toHaveURL(/\/lesson\/heart$/);
  await expect(page.locator(".theatre")).toBeVisible();

  expect(externalRequests).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
