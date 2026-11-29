import path from "node:path";
import { defineConfig, devices } from "@playwright/test";

const webRoot = path.resolve(__dirname, "../..");
const port = 3053;
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: "./__e2e__",
  outputDir: path.join(webRoot, "test-results"),
  timeout: 60_000,
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: "list",
  use: {
    baseURL,
    viewport: { width: 1440, height: 900 },
    permissions: ["microphone"],
    launchOptions: {
      args: [
        "--use-fake-ui-for-media-stream",
        "--use-fake-device-for-media-stream",
      ],
    },
    trace: "on-first-retry",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"], hasTouch: true },
    },
  ],
  webServer: {
    command: `NEXT_PUBLIC_API_BASE_URL="" npm run dev -- --hostname 127.0.0.1 --port ${port}`,
    cwd: webRoot,
    url: `${baseURL}/lesson/heart`,
    reuseExistingServer: false,
    timeout: 90_000,
  },
});
