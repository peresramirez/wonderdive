import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineConfig, devices } from "@playwright/test";

const webRoot = path.resolve(__dirname, "../..");
const port = Number(process.env.PLAYWRIGHT_CSP_PORT || 3184);
const baseURL = `http://127.0.0.1:${port}`;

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

export default defineConfig({
  testDir: __dirname,
  testMatch: "**/*.spec.ts",
  outputDir: path.join(webRoot, "test-results/csp"),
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
      },
    },
    {
      name: "firefox",
      use: {
        ...devices["Desktop Firefox"],
        viewport: { width: 1440, height: 900 },
        launchOptions: {
          env: resolveFirefoxEnv(),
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
  webServer: {
    command: `NEXT_PUBLIC_API_BASE_URL="${process.env.NEXT_PUBLIC_API_BASE_URL ?? ""}" NEXT_PUBLIC_SUPABASE_URL="${process.env.NEXT_PUBLIC_SUPABASE_URL ?? ""}" NEXT_PUBLIC_SUPABASE_ANON_KEY="${process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? ""}" npm run start -- --hostname 127.0.0.1 --port ${port}`,
    cwd: webRoot,
    url: baseURL,
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
