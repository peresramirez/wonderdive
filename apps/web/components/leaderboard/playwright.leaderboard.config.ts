import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  defineConfig,
  devices,
  type PlaywrightTestConfig,
} from "@playwright/test";

const webRoot = path.resolve(__dirname, "../..");
const apiRoot = path.resolve(webRoot, "../api");
const apiPython = path.join(apiRoot, ".venv/bin/python");
const hasLocalApi = fs.existsSync(apiPython);

const webPort = Number(process.env.PLAYWRIGHT_LEADERBOARD_WEB_PORT || 3198);
const apiPort = Number(process.env.PLAYWRIGHT_LEADERBOARD_API_PORT || 8198);
const baseURL = `http://127.0.0.1:${webPort}`;
const apiBaseURL = `http://127.0.0.1:${apiPort}`;

const e2eHmac =
  process.env.PW_E2E_HMAC ||
  crypto.createHash("sha256").update(__dirname).digest("hex");
process.env.PW_E2E_HMAC = e2eHmac;
process.env.PW_E2E_API_BASE_URL = hasLocalApi ? apiBaseURL : "";

const inheritedEnv: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) {
  if (typeof v === "string") {
    inheritedEnv[k] = v;
  }
}

const startApiScript = path.join(webRoot, "e2e/leaderboard/start-api.sh");

const webServers: PlaywrightTestConfig["webServer"] = hasLocalApi
  ? [
      {
        command: `bash "${startApiScript}"`,
        cwd: webRoot,
        url: `${apiBaseURL}/v1/health`,
        reuseExistingServer: false,
        timeout: 60_000,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: process.env.HOME ?? "",
          PLAYWRIGHT_LEADERBOARD_API_PORT: String(apiPort),
          PLAYWRIGHT_LEADERBOARD_WEB_PORT: String(webPort),
          PW_E2E_HMAC: e2eHmac,
        },
      },
      {
        command: `npm run dev -- --hostname 127.0.0.1 --port ${webPort}`,
        cwd: webRoot,
        url: baseURL,
        reuseExistingServer: false,
        timeout: 90_000,
        env: {
          ...inheritedEnv,
          NEXT_PUBLIC_API_BASE_URL: apiBaseURL,
          NEXT_PUBLIC_SUPABASE_URL: "",
          NEXT_PUBLIC_SUPABASE_ANON_KEY: "",
        },
      },
    ]
  : [
      {
        command: `npm run dev -- --hostname 127.0.0.1 --port ${webPort}`,
        cwd: webRoot,
        url: baseURL,
        reuseExistingServer: !process.env.CI,
        timeout: 90_000,
        env: {
          ...inheritedEnv,
          NEXT_PUBLIC_API_BASE_URL: "",
          NEXT_PUBLIC_SUPABASE_URL: "",
          NEXT_PUBLIC_SUPABASE_ANON_KEY: "",
        },
      },
    ];

export default defineConfig({
  testDir: __dirname,
  testMatch: ["**/*.e2e.ts"],
  outputDir: path.join(webRoot, "test-results/leaderboard"),
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: "list",
  use: {
    baseURL,
    viewport: { width: 1440, height: 900 },
    trace: "on-first-retry",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1440, height: 900 },
        launchOptions: {
          args: [
            "--use-fake-ui-for-media-stream",
            "--use-fake-device-for-media-stream",
          ],
        },
      },
    },
  ],
  webServer: webServers,
});
