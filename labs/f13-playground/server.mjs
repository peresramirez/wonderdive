// F13 playground: type a wish, F13 draws it, the page animates it and shows the timing.
// Local only (127.0.0.1). Keys stay here: the browser never sees ESPRESSO_API_KEY or GEMINI_API_KEY.
// Run from big-hack-berlin/: npm run playground   → http://127.0.0.1:8792
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { runRole } from "../gemini-node/client.mjs";
import { animate } from "./animate.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PLAYGROUND_PORT ?? 8792);
const HOST = "127.0.0.1";
const BASE = process.env.ESPRESSO_BASE_URL ?? "https://ls-espresso-openai-yezmxbhcwq-ew.a.run.app/v1";
const MODEL = process.env.ESPRESSO_MODEL ?? "espresso";
const KEY = process.env.ESPRESSO_API_KEY;
if (!KEY) { console.error("ESPRESSO_API_KEY is missing: add it to .env (see .env.example)."); process.exit(1); }

// F13's 55 label languages (F13 Espresso API guide, "Limits").
const LANGS = new Set(("en fr de es it pt-PT pt-BR nl ca eu gl cy ga mt sv da nb fi is pl cs sk hu sl hr ro et lv lt bg sr " +
  "sr-Latn bs mk sq el tr uk ru be zh-Hans zh-Hant ja ko id ms fil vi th hi bn ar fa ur he").split(" "));
const FIELDS = new Set(["request", "labels", "language", "photo", "rewrite"]);
const MAX_BODY = 4096;
const history = []; // last 50 runs, no keys and no SVGs

// ── F13 allows 2 requests per second per key: start requests at least 550 ms apart ──
let nextSlot = 0;
async function slot() {
  const now = Date.now(), at = Math.max(now, nextSlot);
  nextSlot = at + 550;
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}

function validate(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "The body must be a JSON object.";
  for (const k of Object.keys(body)) if (!FIELDS.has(k)) return `Unknown field "${k}".`;
  if (typeof body.request !== "string") return '"request" must be a string.';
  const r = body.request.trim();
  if (!r) return '"request" is empty.';
  if (r.length > 500) return '"request" is longer than 500 characters.';
  for (const k of ["labels", "photo", "rewrite"]) if (body[k] !== undefined && typeof body[k] !== "boolean") return `"${k}" must be true or false.`;
  if (body.language !== undefined && !LANGS.has(body.language)) return '"language" is not one of F13\'s 55 language codes.';
  return null;
}

const unescape = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
function analyse(svg) {
  const components = (svg.match(/id="component-\d+"/g) || []).length;
  const names = [...new Set([...svg.matchAll(/<!--([\s\S]*?)-->/g)].map((m) => m[1].trim()).filter((n) => n && n.length < 60))];
  const labels = [...svg.matchAll(/<text[^>]*>([^<]+)<\/text>/g)].map((m) => unescape(m[1].trim())).filter(Boolean);
  const kind = /data-role="label"/.test(svg) ? "diagram" : /gp-clip/.test(svg) ? "map" : components ? "drawing" : "chart";
  return { kind, parts: { count: components, names: names.slice(0, 80) }, labels: labels.slice(0, 80) };
}

async function callF13(request, extra) {
  await slot();
  const t0 = performance.now();
  let res, body;
  try {
    res = await fetch(`${BASE}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: request }], ...extra }),
      signal: AbortSignal.timeout(300_000),
    });
    body = await res.json().catch(() => ({}));
  } catch (e) {
    const ms = Math.round(performance.now() - t0);
    const timeout = e?.name === "TimeoutError";
    return { ok: false, ms, status: timeout ? 504 : 502, code: timeout ? "timeout" : "network_error",
      message: timeout ? "F13 took longer than 300 s." : "Could not reach F13." };
  }
  const ms = Math.round(performance.now() - t0);
  if (!res.ok) {
    return { ok: false, ms, status: res.status, code: String(body?.error?.code ?? "f13_error").slice(0, 60),
      message: String(body?.error?.message ?? `F13 answered ${res.status}.`).slice(0, 300) };
  }
  const svg = body?.choices?.[0]?.message?.content ?? "";
  if (!/^\s*<svg[\s>]/.test(svg)) return { ok: false, ms, status: 502, code: "not_svg", message: "F13 did not return an SVG." };
  return { ok: true, ms, svg, photo: body?.generated_image?.image?.b64_json ?? null };
}

function send(res, status, data, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers });
  res.end(JSON.stringify(data));
}
const PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
};

// The animation sandbox: no network at all, forced into a sandbox even if opened directly.
const SANDBOX_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts",
};
const sandboxPage = () => readFileSync(join(HERE, "sandbox.html"));

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", (c) => { size += c.length; if (size > limit) { reject(Object.assign(new Error("too large"), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function draw(req, res) {
  const t0 = performance.now();
  let body;
  try { body = JSON.parse(await readBody(req)); }
  catch (e) { return send(res, e.status ?? 400, { error: { code: e.status === 413 ? "too_large" : "invalid_json", message: e.status === 413 ? "The body is too large." : "The body is not valid JSON." } }); }
  const problem = validate(body);
  if (problem) return send(res, 400, { error: { code: "invalid_request", message: problem } });

  const wish = body.request.trim();
  let request = wish, animation = "draw", why = null, gemini = null;
  if (body.rewrite) {
    try {
      const r = await runRole("f13request", { wish });
      request = String(r.data.request ?? "").trim().slice(0, 200) || wish;
      animation = ["draw", "bounce", "spin", "pulse", "none"].includes(r.data.animation) ? r.data.animation : "draw";
      why = String(r.data.why ?? "").slice(0, 160);
      gemini = { ms: r.ms, model: r.model };
    } catch {
      const serverMs = Math.round(performance.now() - t0);
      record({ wish, request: wish, status: 502, code: "gemini_failed", serverMs, rewrite: true });
      return send(res, 502, { error: { code: "gemini_failed", message: "Gemini could not rewrite the wish. Try again, or turn rewriting off." }, timings: { serverMs } });
    }
  }

  const extra = {};
  if (body.labels) extra.labels = true;
  if (body.language && body.language !== "en") extra.language = body.language;
  if (body.photo) extra.photo = true;

  const f = await callF13(request, extra);
  const serverMs = Math.round(performance.now() - t0);
  const timings = { geminiMs: gemini?.ms ?? null, f13Ms: f.ms, serverMs };
  if (!f.ok) {
    record({ wish, request, status: f.status, code: f.code, f13Ms: f.ms, geminiMs: gemini?.ms ?? null, serverMs, rewrite: !!body.rewrite, ...extra });
    return send(res, f.status >= 400 && f.status < 600 ? f.status : 502, { error: { code: f.code, message: f.message }, request, timings });
  }
  const info = analyse(f.svg);
  const bytes = Buffer.byteLength(f.svg);
  record({ wish, request, status: 200, kind: info.kind, bytes, f13Ms: f.ms, geminiMs: gemini?.ms ?? null, serverMs, rewrite: !!body.rewrite, ...extra });
  send(res, 200, { svg: f.svg, photo: f.photo, request, wish, why, animation, ...info, bytes, timings, geminiModel: gemini?.model ?? null });
}

function record(run) {
  history.unshift({ at: new Date().toISOString(), wish: run.wish.slice(0, 120), request: run.request.slice(0, 200), status: run.status,
    code: run.code ?? null, kind: run.kind ?? null, bytes: run.bytes ?? null, f13Ms: run.f13Ms ?? null, geminiMs: run.geminiMs ?? null,
    serverMs: run.serverMs, rewrite: !!run.rewrite, labels: !!run.labels, photo: !!run.photo, language: run.language ?? "en" });
  history.length = Math.min(history.length, 50);
}

const page = () => readFileSync(join(HERE, "index.html"));
const allowedHosts = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);

const server = createServer(async (req, res) => {
  const t0 = performance.now();
  res.on("finish", () => console.log(`${req.method} ${req.url.split("?")[0]} ${res.statusCode} ${Math.round(performance.now() - t0)}ms`));
  // Only answer for our own host name (blocks DNS-rebinding pages from driving the API).
  if (!allowedHosts.has(req.headers.host ?? "")) return send(res, 421, { error: { code: "wrong_host", message: "Use http://127.0.0.1:" + PORT } });
  const path = new URL(req.url, `http://${req.headers.host}`).pathname;
  try {
    if (req.method === "GET" && (path === "/" || path === "/index.html")) { res.writeHead(200, PAGE_HEADERS); return res.end(page()); }
    if (req.method === "GET" && path === "/api/history") return send(res, 200, { runs: history });
    if (req.method === "GET" && path === "/sandbox.html") { res.writeHead(200, SANDBOX_HEADERS); return res.end(sandboxPage()); }
    if (path === "/api/animate" || path === "/api/draw") {
      if (req.method !== "POST") return send(res, 405, { error: { code: "method_not_allowed", message: "Use POST." } }, { Allow: "POST" });
      const origin = req.headers.origin;
      if (origin && !allowedHosts.has(origin.replace(/^https?:\/\//, ""))) return send(res, 403, { error: { code: "bad_origin", message: "Cross-origin requests are not allowed." } });
      if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) return send(res, 415, { error: { code: "unsupported_media_type", message: "Send Content-Type: application/json." } });
      return path === "/api/draw" ? await draw(req, res) : await animate(req, res, { readBody, send, record });
    }
    send(res, 404, { error: { code: "not_found", message: "Not found." } });
  } catch {
    if (!res.headersSent) send(res, 500, { error: { code: "server_error", message: "Something went wrong." } });
  }
});
server.listen(PORT, HOST, () => console.log(`F13 playground on http://${HOST}:${PORT}`));
