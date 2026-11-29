import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineConfig, devices } from "@playwright/test";

const webRoot = __dirname;
const apiRoot = path.resolve(webRoot, "../api");
const apiPython = path.join(apiRoot, ".venv/bin/python");
const hasLocalApi = fs.existsSync(apiPython);

const webPort = Number(process.env.PLAYWRIGHT_WEB_PORT || 3197);
const apiPort = Number(process.env.PLAYWRIGHT_API_PORT || 8197);
const baseURL = `http://127.0.0.1:${webPort}`;
const apiBaseURL = `http://127.0.0.1:${apiPort}`;

const spokenWavPath = path.resolve(
  webRoot,
  "e2e/audio/fixtures/spoken-question.wav"
);
const startApiScript = path.resolve(webRoot, "e2e/audio/start-api.sh");

/**
 * On sandboxed macOS runners where `~/Library/Application Support/Firefox` is not
 * present or writable, Mozilla Firefox Nightly exits with `Could not find profile folder.`
 * unless `HOME` + `CFFIXED_USER_HOME` + `TMPDIR` point to a writable directory.
 */
const SAFE_BROWSER_ENV_KEYS = [
  "PATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "USER",
  "LOGNAME",
  "SHELL",
  "DISPLAY",
  "XAUTHORITY",
  "WAYLAND_DISPLAY",
  "XDG_RUNTIME_DIR",
  "PLAYWRIGHT_BROWSERS_PATH",
] as const;

function resolveFirefoxEnv(): Record<string, string> | undefined {
  if (process.platform !== "darwin") {
    return undefined;
  }

  const defaultFfSupport = path.join(
    os.homedir(),
    "Library/Application Support/Firefox"
  );
  if (fs.existsSync(defaultFfSupport)) {
    return undefined;
  }

  const baseEnv: Record<string, string> = {};
  for (const key of SAFE_BROWSER_ENV_KEYS) {
    const val = process.env[key];
    if (typeof val === "string") {
      baseEnv[key] = val;
    }
  }

  const sandboxRoot = path.join(webRoot, "test-results/.firefox-runtime");
  const ffHome = path.join(sandboxRoot, "home");
  const ffTmp = path.join(sandboxRoot, "tmp");
  fs.mkdirSync(
    path.join(ffHome, "Library/Application Support/Firefox/Profiles"),
    { recursive: true }
  );
  fs.mkdirSync(ffTmp, { recursive: true });

  return {
    ...baseEnv,
    HOME: ffHome,
    CFFIXED_USER_HOME: ffHome,
    TMPDIR: ffTmp,
  };
}

const webServers = hasLocalApi
  ? [
      {
        command: `PLAYWRIGHT_API_PORT="${apiPort}" PLAYWRIGHT_WEB_PORT="${webPort}" bash "${startApiScript}"`,
        cwd: apiRoot,
        url: `${apiBaseURL}/v1/health`,
        reuseExistingServer: !process.env.CI,
        timeout: 60_000,
      },
      {
        command: `NEXT_PUBLIC_API_BASE_URL="${apiBaseURL}" NEXT_PUBLIC_SUPABASE_URL="" NEXT_PUBLIC_SUPABASE_ANON_KEY="" npm run dev -- --hostname 127.0.0.1 --port ${webPort}`,
        cwd: webRoot,
        url: baseURL,
        reuseExistingServer: !process.env.CI,
        timeout: 90_000,
      },
    ]
  : [
      {
        command: `NEXT_PUBLIC_API_BASE_URL="" NEXT_PUBLIC_SUPABASE_URL="" NEXT_PUBLIC_SUPABASE_ANON_KEY="" npm run dev -- --hostname 127.0.0.1 --port ${webPort}`,
        cwd: webRoot,
        url: baseURL,
        reuseExistingServer: !process.env.CI,
        timeout: 90_000,
      },
    ];

export default defineConfig({
  testDir: "./e2e/audio",
  outputDir: path.join(webRoot, "test-results/audio"),
  timeout: 60_000,
  // Respect Gradium's 2-concurrent-session key limit during live STT/TTS checks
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
        permissions: ["microphone"],
        launchOptions: {
          args: [
            "--use-fake-ui-for-media-stream",
            "--use-fake-device-for-media-stream",
            `--use-file-for-fake-audio-capture=${spokenWavPath}`,
          ],
        },
      },
    },
    {
      name: "firefox",
      use: {
        ...devices["Desktop Firefox"],
        viewport: { width: 1440, height: 900 },
        launchOptions: {
          env: resolveFirefoxEnv(),
          firefoxUserPrefs: {
            "media.navigator.streams.fake": true,
            "media.navigator.permission.disabled": true,
            "media.volume_scale": "0.0",
          },
        },
      },
    },
    {
      name: "webkit",
      use: {
        ...devices["Desktop Safari"],
        viewport: { width: 1440, height: 900 },
      },
    },
  ],
  webServer: webServers,
});
