#!/usr/bin/env node
// Secret guard with no dependencies. Never prints a secret, only where it is and which kind.
//   node scripts/scan-secrets.mjs --staged   files staged for the next commit (pre-commit hook)
//   node scripts/scan-secrets.mjs --all      every tracked + untracked, not-ignored file
// Checks: (1) no .env / key files are tracked or staged, (2) known key formats,
// (3) the exact values of every key in the local .env (catches any format).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const mode = process.argv.includes("--all") ? "all" : "staged";
const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

const files = (mode === "staged"
  ? git("diff", "--cached", "--name-only", "--diff-filter=ACMR")
  : git("ls-files", "--cached", "--others", "--exclude-standard")
).split("\n").filter(Boolean);

const forbiddenFile = /(^|\/)(\.env(\.(?!example$)[^/]*)?|.*\.(pem|key|p12|pfx|keystore)|.*credentials.*\.json|.*service-account.*\.json)$/i;
const patterns = [
  ["F13 Espresso key", /f13_esp_[A-Za-z0-9_]{20,}/],
  ["Google AI Studio key (AQ.)", /\bAQ\.[A-Za-z0-9_\-]{30,}/],
  ["Google API key (AIza)", /AIza[0-9A-Za-z_\-]{35}/],
  ["OpenAI-style key", /\bsk-[A-Za-z0-9_\-]{20,}/],
  ["Tavily key", /tvly-[A-Za-z0-9_\-]{20,}/],
  ["Gradium key", /\bgsk_[A-Za-z0-9]{32,}/],
  ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{30,}/],
  ["Private key block", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["Supabase secret key", /\bsb_secret_[A-Za-z0-9_\-]{20,}/],
  ["Postgres URL with a password", /postgres(?:ql)?:\/\/[^:\s/]+:[^@\s]{8,}@/],
  ["Vercel / FastAPI Cloud token assignment", /(?:VERCEL|FASTAPI_CLOUD)_[A-Z_]*TOKEN\s*[:=]\s*["']?[A-Za-z0-9_\-]{20,}/],
];

// A JWT whose payload says role "service_role" is a Supabase admin key (anon JWTs are public and allowed).
const jwt = /eyJ[A-Za-z0-9_\-]{10,}\.(eyJ[A-Za-z0-9_\-]{10,})\.[A-Za-z0-9_\-]{10,}/g;
function hasServiceRoleJwt(text) {
  for (const m of text.matchAll(jwt)) {
    try { if (/"role"\s*:\s*"service_role"/.test(Buffer.from(m[1], "base64url").toString("utf8"))) return true; } catch {}
  }
  return false;
}

// Exact values of the secret-looking variables in the local .env (KEY, TOKEN, SECRET, PASSWORD, ...).
const secretName = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|PRIVATE/i;
const envValues = [];
if (existsSync(".env")) {
  for (const line of readFileSync(".env", "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*["']?([^"'\s#]+)/);
    if (m && secretName.test(m[1]) && m[2].length >= 12) envValues.push([m[1], m[2]]);
  }
}

const problems = [];
for (const file of files) {
  if (forbiddenFile.test(file)) { problems.push(`${file}: secret file must never be committed`); continue; }
  let text;
  try {
    text = mode === "staged" ? git("show", `:${file}`) : readFileSync(file, "utf8");
  } catch { continue; } // deleted or unreadable
  if (text.includes("\u0000")) continue; // binary
  for (const [name, re] of patterns) if (re.test(text)) problems.push(`${file}: looks like a ${name}`);
  if (hasServiceRoleJwt(text)) problems.push(`${file}: looks like a Supabase service-role key (JWT)`);
  for (const [name, value] of envValues) if (text.includes(value)) problems.push(`${file}: contains the value of ${name} from .env`);
}

if (problems.length) {
  console.error(`\n✗ Secret guard blocked this (${mode}):\n  - ${problems.join("\n  - ")}\n`);
  console.error("Remove the secret (keys belong only in .env, which is git-ignored), then try again.");
  console.error("If a real key was ever committed or pushed: rotate it now (F13: new key page; Gemini: aistudio.google.com/apikey; Supabase: project settings → API keys).\n");
  process.exit(1);
}
console.log(`✓ Secret guard: ${files.length} file(s) checked (${mode}), no secrets found.`);
