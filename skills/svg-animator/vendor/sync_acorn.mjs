#!/usr/bin/env node
/**
 * Deterministically syncs or verifies the vendored Acorn copies against `apps/web/package-lock.json`.
 *
 * Modes:
 *   node skills/svg-animator/vendor/sync_acorn.mjs --sync
 *     Reads `apps/web/package-lock.json` (`packages["node_modules/acorn"]`) and the installed
 *     `apps/web/node_modules/acorn/dist/{acorn.mjs,acorn.js}` files, writes
 *     `skills/svg-animator/vendor/acorn.mjs`, injects `acorn.js` between markers in
 *     `apps/web/public/sandbox.html`, and records SHA-256 digests in `acorn.sha256.json`.
 *
 *   node skills/svg-animator/vendor/sync_acorn.mjs --check [--require-node-modules]
 *     Verifies `acorn.sha256.json` matches `apps/web/package-lock.json` (`version` + `integrity`),
 *     verifies the SHA-256 of `skills/svg-animator/vendor/acorn.mjs` and the inline Acorn block in
 *     `apps/web/public/sandbox.html`, and (whenever `apps/web/node_modules/acorn` exists or
 *     `--require-node-modules` is set) verifies both match the installed lockfile package byte-for-byte.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");

const lockfilePath = path.join(repoRoot, "apps/web/package-lock.json");
const nodeModulesAcornDir = path.join(repoRoot, "apps/web/node_modules/acorn");
const vendorMjsPath = path.join(__dirname, "acorn.mjs");
const manifestPath = path.join(__dirname, "acorn.sha256.json");
const sandboxHtmlPath = path.join(repoRoot, "apps/web/public/sandbox.html");

const BEGIN_MARKER = "/* __BEGIN_VENDORED_ACORN__ */";
const END_MARKER = "/* __END_VENDORED_ACORN__ */";

function sha256Hex(text) {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

function readLockfileAcornEntry() {
  if (!existsSync(lockfilePath)) {
    throw new Error(`Missing lockfile at ${lockfilePath}`);
  }
  const lock = JSON.parse(readFileSync(lockfilePath, "utf8"));
  const entry = lock?.packages?.["node_modules/acorn"];
  if (!entry || typeof entry.version !== "string" || typeof entry.integrity !== "string") {
    throw new Error('Could not find packages["node_modules/acorn"] in apps/web/package-lock.json');
  }
  return { version: entry.version, integrity: entry.integrity };
}

function extractInlineAcornFromSandboxHtml(htmlText) {
  const startIdx = htmlText.indexOf(BEGIN_MARKER);
  const endIdx = htmlText.indexOf(END_MARKER);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
    throw new Error(
      `Missing ${BEGIN_MARKER} / ${END_MARKER} markers in apps/web/public/sandbox.html`
    );
  }
  const inner = htmlText.slice(startIdx + BEGIN_MARKER.length, endIdx);
  return inner.replace(/^\r?\n/, "").replace(/\r?\n[ \t]*$/, "");
}

function injectInlineAcornIntoSandboxHtml(htmlText, acornCjsText) {
  if (/<\s*\/\s*script/i.test(acornCjsText)) {
    throw new Error("Refusing to inline Acorn CJS containing a closing </script sequence");
  }
  const replacementBlock = `${BEGIN_MARKER}\n${acornCjsText}\n    ${END_MARKER}`;
  if (htmlText.includes(BEGIN_MARKER) && htmlText.includes(END_MARKER)) {
    const startIdx = htmlText.indexOf(BEGIN_MARKER);
    const endIdx = htmlText.indexOf(END_MARKER) + END_MARKER.length;
    return htmlText.slice(0, startIdx) + replacementBlock + htmlText.slice(endIdx);
  }
  const legacyPattern =
    /const acorn = \(function loadVendoredAcorn\(\) \{\s*const exports = \{\};\s*const module = \{ exports \};\s*[\s\S]*?\s*return module\.exports;\s*\}\)\(\);/;
  if (!legacyPattern.test(htmlText)) {
    throw new Error("Could not locate loadVendoredAcorn() block in apps/web/public/sandbox.html");
  }
  return htmlText.replace(legacyPattern, () => {
    return (
      "const acorn = (function loadVendoredAcorn() {\n" +
      "    const exports = {};\n" +
      "    const module = { exports };\n" +
      `    ${replacementBlock}\n` +
      "    return module.exports;\n" +
      "  })();"
    );
  });
}

function runSync() {
  const lockEntry = readLockfileAcornEntry();
  const pkgJsonPath = path.join(nodeModulesAcornDir, "package.json");
  if (!existsSync(pkgJsonPath)) {
    throw new Error(
      `Missing ${pkgJsonPath}; run 'cd apps/web && npm ci' before syncing vendored Acorn.`
    );
  }
  const installedPkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
  if (installedPkg.version !== lockEntry.version) {
    throw new Error(
      `Installed acorn@${installedPkg.version} does not match lockfile acorn@${lockEntry.version}`
    );
  }

  const distMjs = readFileSync(path.join(nodeModulesAcornDir, "dist/acorn.mjs"), "utf8");
  const distCjs = readFileSync(path.join(nodeModulesAcornDir, "dist/acorn.js"), "utf8").trimEnd();

  writeFileSync(vendorMjsPath, distMjs, "utf8");

  const htmlBefore = readFileSync(sandboxHtmlPath, "utf8");
  const htmlAfter = injectInlineAcornIntoSandboxHtml(htmlBefore, distCjs);
  writeFileSync(sandboxHtmlPath, htmlAfter, "utf8");

  const manifest = {
    package: "acorn",
    version: lockEntry.version,
    lockfile_path: "apps/web/package-lock.json",
    lockfile_integrity: lockEntry.integrity,
    acorn_mjs_sha256: sha256Hex(distMjs),
    acorn_cjs_sha256: sha256Hex(distCjs),
  };
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  process.stdout.write(
    `Synced vendored acorn@${manifest.version} (mjs sha256=${manifest.acorn_mjs_sha256.slice(0, 12)}…, cjs sha256=${manifest.acorn_cjs_sha256.slice(0, 12)}…)\n`
  );
}

function runCheck(requireNodeModules) {
  const lockEntry = readLockfileAcornEntry();
  if (!existsSync(manifestPath)) {
    throw new Error(`Missing vendored Acorn manifest at ${manifestPath}`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (manifest.version !== lockEntry.version || manifest.lockfile_integrity !== lockEntry.integrity) {
    throw new Error(
      `acorn.sha256.json (${manifest.version}, ${manifest.lockfile_integrity}) is out of sync with apps/web/package-lock.json (${lockEntry.version}, ${lockEntry.integrity}). Run: node skills/svg-animator/vendor/sync_acorn.mjs --sync`
    );
  }

  const actualMjs = readFileSync(vendorMjsPath, "utf8");
  const actualMjsSha = sha256Hex(actualMjs);
  if (actualMjsSha !== manifest.acorn_mjs_sha256) {
    throw new Error(
      `SHA-256 mismatch for skills/svg-animator/vendor/acorn.mjs: expected ${manifest.acorn_mjs_sha256}, got ${actualMjsSha}`
    );
  }

  const sandboxHtml = readFileSync(sandboxHtmlPath, "utf8");
  const inlineCjs = extractInlineAcornFromSandboxHtml(sandboxHtml);
  const actualCjsSha = sha256Hex(inlineCjs);
  if (actualCjsSha !== manifest.acorn_cjs_sha256) {
    throw new Error(
      `SHA-256 mismatch for inline Acorn in apps/web/public/sandbox.html: expected ${manifest.acorn_cjs_sha256}, got ${actualCjsSha}`
    );
  }

  const pkgJsonPath = path.join(nodeModulesAcornDir, "package.json");
  if (requireNodeModules && !existsSync(pkgJsonPath)) {
    throw new Error(`--require-node-modules set, but ${pkgJsonPath} is not installed`);
  }
  if (existsSync(pkgJsonPath)) {
    const installedPkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
    if (installedPkg.version !== lockEntry.version) {
      throw new Error(
        `Installed acorn@${installedPkg.version} does not match lockfile acorn@${lockEntry.version}`
      );
    }
    const lockMjsSha = sha256Hex(readFileSync(path.join(nodeModulesAcornDir, "dist/acorn.mjs"), "utf8"));
    const lockCjsSha = sha256Hex(
      readFileSync(path.join(nodeModulesAcornDir, "dist/acorn.js"), "utf8").trimEnd()
    );
    if (actualMjsSha !== lockMjsSha) {
      throw new Error(
        `skills/svg-animator/vendor/acorn.mjs (${actualMjsSha}) does not match node_modules/acorn/dist/acorn.mjs (${lockMjsSha})`
      );
    }
    if (actualCjsSha !== lockCjsSha) {
      throw new Error(
        `sandbox.html inline Acorn (${actualCjsSha}) does not match node_modules/acorn/dist/acorn.js (${lockCjsSha})`
      );
    }
  }

  process.stdout.write(
    `✓ Vendored acorn@${manifest.version} verified against lockfile (mjs=${actualMjsSha.slice(0, 12)}…, cjs=${actualCjsSha.slice(0, 12)}…)\n`
  );
}

const args = new Set(process.argv.slice(2));
if (args.has("--sync")) {
  runSync();
} else if (args.has("--check") || args.size === 0) {
  runCheck(args.has("--require-node-modules"));
} else {
  process.stderr.write("Usage: sync_acorn.mjs [--sync | --check [--require-node-modules]]\n");
  process.exit(2);
}
