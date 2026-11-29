import path from "node:path";
import { expect, test } from "@playwright/test";

const screenshotDir = process.env.PLAYWRIGHT_SCREENSHOT_DIR;

test("typing a topic on /dashboard lands on the lesson page (/lesson/heart in fixture mode)", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 840 });
  await page.goto("/dashboard");

  await expect(
    page.getByRole("heading", { name: /sketch your next field note/i })
  ).toBeVisible();

  await expect(page.locator('svg[data-testid="leaf-mark"]')).toBeVisible();

  // Verify exact example chips outside below the composer box
  await expect(
    page.getByRole("button", { name: "How does the heart pump blood?" })
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Photosynthesis" })
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "How do bike gears work?" })
  ).toBeVisible();

  if (screenshotDir) {
    await page.screenshot({
      path: path.join(screenshotDir, "dashboard-desktop.png"),
      fullPage: true,
    });
  }

  const promptInput = page.getByLabel(/what do you want to learn/i);
  await promptInput.fill("How do bike gears work?");

  await page.getByRole("button", { name: /^create video$/i }).click();
  await expect(page).toHaveURL(/\/lesson\/heart$/);
});

test("supports paper-clip uploads as compact chips, settings/language popovers, and phone width without overflow", async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 667 });
  await page.goto("/dashboard");

  // Ensure phone width has zero horizontal overflow
  const overflowPx = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth
  );
  expect(overflowPx).toBeLessThanOrEqual(0);

  // Select chip
  await page.getByRole("button", { name: "Photosynthesis" }).click();
  await expect(page.getByLabel(/what do you want to learn/i)).toHaveValue(
    "Photosynthesis"
  );

  // Open Settings popover -> pick Kid + Photo reveal -> close with Escape
  await page.getByTestId("composer-settings-trigger").click();
  const settingsPopover = page.getByTestId("composer-settings-popover");
  await settingsPopover.getByRole("button", { name: "Kid" }).click();
  await expect(
    settingsPopover.getByRole("button", { name: "Kid" })
  ).toHaveAttribute("aria-pressed", "true");

  await settingsPopover.getByRole("button", { name: "Photo reveal" }).click();
  await expect(
    settingsPopover.getByRole("button", { name: "Photo reveal" })
  ).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");
  await expect(settingsPopover).toBeHidden();

  // Open Language menu -> pick Español -> verifies code updates to ES
  await page.getByTestId("composer-language-trigger").click();
  await page.getByRole("menuitemradio", { name: /Español/ }).click();
  await expect(page.getByTestId("composer-language-trigger")).toContainText(
    "ES"
  );

  // Attach PNG and PDF via paper-clip input, check compact chips inside box, remove PDF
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

  if (screenshotDir) {
    await page.screenshot({
      path: path.join(screenshotDir, "dashboard-mobile.png"),
      fullPage: true,
    });
  }

  await inputBox.getByRole("button", { name: "Remove notes.pdf" }).click();
  await expect(inputBox.getByText("notes.pdf", { exact: true })).toHaveCount(0);

  // Submit via keyboard Enter in the chat box
  const promptInput = page.getByLabel(/what do you want to learn/i);
  await promptInput.focus();
  await page.keyboard.press("Enter");

  await expect(page).toHaveURL(/\/lesson\/heart$/);
});
