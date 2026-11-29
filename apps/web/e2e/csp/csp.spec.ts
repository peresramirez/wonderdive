import { expect, test, type BrowserContext, type Page } from "@playwright/test";

interface RecordedCspViolation {
  documentURI: string;
  blockedURI: string;
  violatedDirective: string;
  effectiveDirective: string;
  sourceFile: string;
  lineNumber: number;
}

const CSP_CONSOLE_PATTERN =
  /Content[- ]Security[- ]Policy|securitypolicyviolation|Refused to (execute|apply|load|connect|frame|create)/i;

function extractScriptNonce(csp: string): string | null {
  const scriptSrc = csp
    .split(";")
    .map((d) => d.trim())
    .find((d) => d.startsWith("script-src "));
  if (!scriptSrc) return null;
  const match = scriptSrc.match(/'nonce-([A-Za-z0-9+/]+=*)'/);
  return match?.[1] ?? null;
}

async function attachCspMonitors(context: BrowserContext, page: Page) {
  const violations: RecordedCspViolation[] = [];
  const consoleCspErrors: string[] = [];
  const pageErrors: string[] = [];

  await context.exposeBinding(
    "__recordCspViolation",
    (_source, violation: RecordedCspViolation) => {
      violations.push(violation);
    }
  );

  await context.addInitScript(() => {
    const record = (
      globalThis as unknown as {
        __recordCspViolation?: (v: RecordedCspViolation) => void;
      }
    ).__recordCspViolation;
    globalThis.addEventListener("securitypolicyviolation", (event) => {
      record?.({
        documentURI: event.documentURI,
        blockedURI: event.blockedURI,
        violatedDirective: event.violatedDirective,
        effectiveDirective: event.effectiveDirective,
        sourceFile: event.sourceFile,
        lineNumber: event.lineNumber,
      });
    });
  });

  page.on("console", (msg) => {
    const text = msg.text();
    if (msg.type() === "error" && CSP_CONSOLE_PATTERN.test(text)) {
      consoleCspErrors.push(text);
    }
  });

  page.on("pageerror", (err) => {
    // WebKit surfaces cancelled in-flight Next.js `<Link>` RSC prefetches during `page.goto`
    // teardown as `"/?_rsc=... due to access control checks."` (not a CSP violation).
    if (/\?_rsc=.*due to access control checks/i.test(err.message)) {
      return;
    }
    if (/player\.vimeo\.com.*Protocols must match/i.test(err.message)) {
      return;
    }
    pageErrors.push(err.message);
  });

  return { violations, consoleCspErrors, pageErrors };
}

test("enforces per-request nonce CSP with zero violations across /, /create, /dashboard, /lesson/heart, /play/heart-demo, and /pitch, plus AudioWorklet and sandbox iframe", async ({
  context,
  page,
  request,
}) => {
  const { violations, consoleCspErrors, pageErrors } = await attachCspMonitors(
    context,
    page
  );

  // 1. Direct HEAD / GET header check on / and /?slug=ZAP (Aikido findings 1, 2, 3, 4)
  const headHome = await request.head("/");
  expect(headHome.ok()).toBe(true);
  const headCsp = headHome.headers()["content-security-policy"] ?? "";
  const headNonce = extractScriptNonce(headCsp);
  expect(headNonce).toBeTruthy();
  expect(
    headCsp
      .split(";")
      .map((d) => d.trim())
      .find((d) => d.startsWith("script-src "))
  ).not.toContain("'unsafe-inline'");
  expect(
    headCsp
      .split(";")
      .map((d) => d.trim())
      .find((d) => d.startsWith("style-src "))
  ).not.toContain("'unsafe-inline'");
  expect(headHome.headers()["strict-transport-security"]).toBe(
    "max-age=63072000; includeSubDomains; preload"
  );

  const zapRes = await request.get("/?slug=ZAP");
  const zapNonce = extractScriptNonce(
    zapRes.headers()["content-security-policy"] ?? ""
  );
  expect(zapNonce).toBeTruthy();
  expect(zapNonce).not.toBe(headNonce);

  const seenDocumentNonces = new Set<string>([headNonce!, zapNonce!]);

  // 2. Visit /, /create, /dashboard, /lesson/heart (fixture), /play/heart-demo
  const appRoutes = [
    { path: "/", waitSelector: '[data-testid="field-guide-landing"]' },
    { path: "/create", waitSelector: "h1" },
    { path: "/dashboard", waitSelector: "main, [data-theme-scope]" },
    { path: "/lesson/heart", waitSelector: ".theatre" },
    { path: "/play/heart-demo", waitSelector: '[data-stub="JoinGate"]' },
  ] as const;

  for (const route of appRoutes) {
    const response = await page.goto(route.path, {
      waitUntil: "domcontentloaded",
    });
    expect(response, `No response for ${route.path}`).not.toBeNull();
    const csp = response!.headers()["content-security-policy"] ?? "";
    const nonce = extractScriptNonce(csp);
    expect(nonce, `Missing script nonce on ${route.path}: ${csp}`).toBeTruthy();
    expect(seenDocumentNonces.has(nonce!)).toBe(false);
    seenDocumentNonces.add(nonce!);

    expect(response!.headers()["strict-transport-security"]).toBe(
      "max-age=63072000; includeSubDomains; preload"
    );

    await expect(page.locator(route.waitSelector).first()).toBeVisible();

    if (route.path === "/") {
      // Verify the 2-minute Vimeo demo modal frames https://player.vimeo.com/video/1250995306?dnt=1
      // cleanly with zero CSP violations on desktop and phone viewports (#171).
      const watchDemoBtn = page.getByTestId("watch-demo-video-button");
      await expect(watchDemoBtn).toBeVisible();
      await watchDemoBtn.click();

      const videoModal = page.getByTestId("demo-video-modal");
      await expect(videoModal).toBeVisible();
      const vimeoIframe = videoModal.getByTestId("demo-video-iframe");
      await expect(vimeoIframe).toHaveAttribute(
        "src",
        "https://player.vimeo.com/video/1250995306?dnt=1"
      );
      await expect(vimeoIframe).toHaveAttribute(
        "title",
        "Wonderdive — 2-minute demo video"
      );
      await expect(vimeoIframe).toHaveAttribute("loading", "lazy");

      const desktopBox = await vimeoIframe.boundingBox();
      expect(desktopBox).not.toBeNull();
      expect(desktopBox!.width / desktopBox!.height).toBeCloseTo(16 / 9, 1);

      await page.setViewportSize({ width: 390, height: 844 });
      const phoneOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth
      );
      expect(phoneOverflow).toBeLessThanOrEqual(0);
      const phoneBox = await vimeoIframe.boundingBox();
      expect(phoneBox).not.toBeNull();
      expect(phoneBox!.width).toBeGreaterThan(260);
      expect(phoneBox!.width).toBeLessThanOrEqual(390);
      expect(phoneBox!.width / phoneBox!.height).toBeCloseTo(16 / 9, 1);

      await page.waitForTimeout(400);
      await page.keyboard.press("Escape");
      await expect(videoModal).toBeHidden();
      await page.setViewportSize({ width: 1440, height: 900 });
    }

    if (route.path === "/lesson/heart") {
      // Verify AudioWorklet module loads cleanly under the nonce CSP
      const workletLoaded = await page.evaluate(async () => {
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext })
            .webkitAudioContext;
        const ctx = new AudioCtx();
        try {
          await ctx.audioWorklet.addModule("/worklets/pcm-processor.js");
          const node = new AudioWorkletNode(ctx, "pcm-processor");
          node.disconnect();
          return true;
        } finally {
          await ctx.close().catch(() => {});
        }
      });
      expect(workletLoaded).toBe(true);

      // Verify /sandbox.html frames cleanly under frame-src <origin>/sandbox.html + frame-ancestors 'self'
      // and executes a verified animation loop over MessageChannel with zero CSP violations.
      const sandboxResult = await page.evaluate(
        () =>
          new Promise<{ status: string; partsCount?: number }>((resolve, reject) => {
            const iframe = document.createElement("iframe");
            iframe.setAttribute("sandbox", "allow-scripts");
            iframe.setAttribute("referrerpolicy", "no-referrer");
            iframe.style.width = "160px";
            iframe.style.height = "120px";
            iframe.style.opacity = "0";
            iframe.style.pointerEvents = "none";

            const channelId = `csp-test-${Date.now()}`;
            const mc = new MessageChannel();
            let loadedParts = 0;

            const cleanup = () => {
              window.removeEventListener("message", onWinMessage);
              mc.port1.onmessage = null;
              try {
                mc.port1.close();
              } catch {
                // Ignore
              }
              iframe.remove();
            };

            const timer = window.setTimeout(() => {
              cleanup();
              reject(new Error("Timed out waiting for /sandbox.html animation loop"));
            }, 8_000);

            mc.port1.onmessage = (ev) => {
              const data = ev.data as {
                src?: string;
                type?: string;
                partsCount?: number;
                message?: string;
              };
              if (!data || data.src !== "f13-sandbox") return;
              if (data.type === "loaded") {
                loadedParts = data.partsCount ?? 0;
              } else if (data.type === "running") {
                window.clearTimeout(timer);
                cleanup();
                resolve({ status: "running", partsCount: loadedParts });
              } else if (data.type === "error") {
                window.clearTimeout(timer);
                cleanup();
                reject(new Error(`Sandbox error: ${data.message ?? "unknown"}`));
              }
            };

            function onWinMessage(ev: MessageEvent) {
              if (ev.source !== iframe.contentWindow) return;
              const data = ev.data as { src?: string; type?: string };
              if (!data || data.src !== "f13-sandbox") return;
              if (data.type === "ready") {
                iframe.contentWindow?.postMessage(
                  {
                    type: "run",
                    channelId,
                    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><g id="component-heart"><circle cx="50" cy="50" r="24" fill="#c8553d"/></g></svg>',
                    code: "api.loop((t) => { api.set(api.root, { scale: 1 + 0.04 * api.wave(t, 2) }); });",
                    autoplay: true,
                    verifyMs: 80,
                  },
                  "*",
                  [mc.port2]
                );
              }
            }

            window.addEventListener("message", onWinMessage);
            iframe.src = "/sandbox.html";
            document.body.appendChild(iframe);
          })
      );
      expect(sandboxResult.status).toBe("running");
      expect(sandboxResult.partsCount).toBe(1);

      // Start the lesson if StartGate is shown and verify playback runs cleanly
      const startBtn = page
        .locator(
          'button:has-text("Start lesson"), button:has-text("Play lesson"), [data-testid="start-gate-play"]'
        )
        .first();
      if (await startBtn.isVisible().catch(() => false)) {
        await startBtn.click();
      }
      await page.waitForTimeout(500);
    }

    if (route.path === "/play/heart-demo") {
      const nameInput = page.getByLabel(/your name|your nickname/i).first();
      if (await nameInput.isVisible().catch(() => false)) {
        await nameInput.fill("CspExplorer");
        await page
          .getByRole("button", { name: /join|enter/i })
          .first()
          .click();
      }
      await page.waitForLoadState("networkidle");

      // Also verify client-side Next.js <Link> RSC navigation back to / under nonce CSP
      const homeLink = page.getByRole("link", { name: /wonderdive home/i }).first();
      if (await homeLink.isVisible().catch(() => false)) {
        await homeLink.click();
        await expect(page.getByTestId("field-guide-landing")).toBeVisible();
        await page.waitForLoadState("networkidle");
      }
    }
  }

  // 3. Visit /pitch (standalone static pitch deck covered by SHA-256 script & style hashes)
  const pitchRes = await page.goto("/pitch", { waitUntil: "domcontentloaded" });
  expect(pitchRes?.ok()).toBe(true);
  const pitchCsp = pitchRes!.headers()["content-security-policy"] ?? "";
  expect(
    pitchCsp
      .split(";")
      .map((d) => d.trim())
      .find((d) => d.startsWith("script-src "))
  ).not.toContain("'unsafe-inline'");
  expect(
    pitchCsp
      .split(";")
      .map((d) => d.trim())
      .find((d) => d.startsWith("style-src "))
  ).not.toContain("'unsafe-inline'");
  await expect(page.locator("#folio")).toHaveText("1 / 17");
  await page.locator("#next").click();
  await expect(page.locator("#folio")).toHaveText("2 / 17");

  // Jump to slide 13 (#demo), click 'Play 45 s', verify #board hides and <video id="movie">
  // plays /pitch/wonderdive-demo-45s.mp4 cleanly under media-src 'self' blob: with zero CSP
  // violations, and verify ArrowRight keyboard nav still advances slides (#171).
  await page.goto("/pitch#13", { waitUntil: "domcontentloaded" });
  await expect(page.locator("#folio")).toHaveText("13 / 17");
  const board = page.locator("#board");
  const movie = page.locator("#movie");
  await expect(board).toBeVisible();
  await expect(movie).toBeHidden();
  await expect(movie).toHaveAttribute("src", "/pitch/wonderdive-demo-45s.mp4");
  await expect(movie).toHaveAttribute(
    "poster",
    "/pitch/wonderdive-demo-45s-poster.jpg"
  );
  await expect(movie).toHaveAttribute("preload", "metadata");

  await page.evaluate(() => {
    const v = document.getElementById("movie") as HTMLVideoElement | null;
    if (v) v.muted = true;
  });
  await page.locator("#play").click();
  await expect(board).toBeHidden();
  await expect(movie).toBeVisible();

  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const v = document.getElementById("movie") as HTMLVideoElement | null;
          return v
            ? {
                paused: v.paused,
                readyState: v.readyState,
                currentTime: v.currentTime,
                error: v.error ? v.error.code : null,
              }
            : null;
        }),
      { timeout: 10_000 }
    )
    .toMatchObject({
      paused: false,
      error: null,
    });

  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const v = document.getElementById("movie") as HTMLVideoElement | null;
          return v ? v.currentTime : 0;
        }),
      { timeout: 10_000 }
    )
    .toBeGreaterThan(0.05);

  await page.keyboard.press("ArrowRight");
  await expect(page.locator("#folio")).toHaveText("14 / 17");
  const pausedAfterNav = await page.evaluate(() => {
    const v = document.getElementById("movie") as HTMLVideoElement | null;
    return v?.paused ?? true;
  });
  expect(pausedAfterNav).toBe(true);

  // Also verify clicking the storyboard #board directly hides #board and reveals #movie
  await page.goto("/pitch#13", { waitUntil: "domcontentloaded" });
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.locator("#folio")).toHaveText("13 / 17");
  await expect(board).toBeVisible();
  await expect(movie).toBeHidden();
  await page.evaluate(() => {
    const v = document.getElementById("movie") as HTMLVideoElement | null;
    if (v) v.muted = true;
  });
  await page.locator("#board .screen").click();
  await expect(board).toBeHidden();
  await expect(movie).toBeVisible();

  expect(violations).toEqual([]);
  expect(consoleCspErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test("actively blocks injected inline <script> without the per-request nonce", async ({
  page,
}) => {
  await page.goto("/", { waitUntil: "domcontentloaded" });

  const blocked = await page.evaluate(
    () =>
      new Promise<{
        executed: boolean;
        effectiveDirective: string | null;
      }>((resolve) => {
        const win = window as unknown as { __cspInlineRan?: boolean };
        win.__cspInlineRan = false;

        const timer = window.setTimeout(() => {
          resolve({
            executed: Boolean(win.__cspInlineRan),
            effectiveDirective: null,
          });
        }, 1500);

        window.addEventListener(
          "securitypolicyviolation",
          (ev) => {
            window.clearTimeout(timer);
            resolve({
              executed: Boolean(win.__cspInlineRan),
              effectiveDirective: ev.effectiveDirective,
            });
          },
          { once: true }
        );

        const injected = document.createElement("script");
        injected.textContent = "window.__cspInlineRan = true;";
        document.body.appendChild(injected);
      })
  );

  expect(blocked.executed).toBe(false);
  expect(blocked.effectiveDirective).toMatch(/^script-src/);
});
