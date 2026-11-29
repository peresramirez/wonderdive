"""Animation route (`POST /v1/animate`), motion-plan execution, AST safety screen, and batched sandbox verifier."""
from __future__ import annotations

import asyncio
import atexit
import functools
import json
import logging
import os
import re
import selectors
import subprocess
import tempfile
import threading
import time
import uuid
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, Response

from app.core.config import REPO_ROOT, Settings, get_settings, redact_secrets
from app.core.errors import ApiError
from app.core.security import AuthUser, current_user, rate_limit
from app.jobs.verify_animation import extract_svg_parts_and_viewbox, parse_motion_plan
from app.models.animate import (
    AnimatePrevious,
    AnimateRequest,
    AnimateResponse,
    AnimateTimings,
    AnimPart,
    MotionPlanItem,
    ViewBox,
)
from app.services.gemini import sandbox as gemini_sandbox
from app.services.gemini.client import GeminiError
from app.services.supabase import (
    SupabaseError,
    download_asset,
    get_async_service_client,
    is_supabase_configured,
)
from app.skills import SkillError, SkillExecutionError, SkillValidationError, run_skill
from app.skills.loader import SKILLS_DIR

logger = logging.getLogger("app.routers.animate")

router = APIRouter(tags=["animate"])

ANIMATE_RPM = 30
ANIMATE_BURST = 10
MAX_FIX_ATTEMPTS = 2
MAX_CODE_CHARS = 12_000
DEFAULT_SHARED_SANDBOX_LESSON_ID = "animate-shared"
DEFAULT_COALESCE_WINDOW_S = 0.04

_SAFE_JS_INTRINSICS = frozenset(
    {
        "Object",
        "Array",
        "Number",
        "String",
        "Boolean",
        "Symbol",
        "BigInt",
        "Math",
        "Date",
        "JSON",
        "Map",
        "Set",
        "WeakMap",
        "WeakSet",
        "ArrayBuffer",
        "DataView",
        "Int8Array",
        "Uint8Array",
        "Uint8ClampedArray",
        "Int16Array",
        "Uint16Array",
        "Int32Array",
        "Uint32Array",
        "Float32Array",
        "Float64Array",
        "Error",
        "RangeError",
        "ReferenceError",
        "SyntaxError",
        "TypeError",
        "URIError",
        "NaN",
        "Infinity",
        "undefined",
        "isFinite",
        "isNaN",
        "parseFloat",
        "parseInt",
        "decodeURI",
        "decodeURIComponent",
        "encodeURI",
        "encodeURIComponent",
        "svg",
        "parts",
        "api",
    }
)

_EXTRA_RUNTIME_IDENTIFIERS = frozenset(
    {
        "import",
        "export",
        "require",
        "process",
        "Deno",
        "Bun",
        "eval",
        "Function",
        "AsyncFunction",
        "GeneratorFunction",
        "EvalError",
        "RegExp",
        "Proxy",
        "Reflect",
        "WebAssembly",
        "this",
        "arguments",
        "__h",
        "__wdTakeRun",
    }
)

_JS_IDENT_EXACT_RE = re.compile(r"\A[A-Za-z_$][A-Za-z0-9_$]*\Z")

_SKILL_DIR = SKILLS_DIR / "svg-animator"
_WINDOW_GLOBALS_JSON_PATH = _SKILL_DIR / "window_globals.json"
_ACORN_VENDOR_PATH = _SKILL_DIR / "vendor" / "acorn.mjs"
_AST_SCREEN_MJS_PATH = _SKILL_DIR / "ast_screen.mjs"
DEFAULT_ACORN_READ_TIMEOUT_S = 2.0


def _minimal_node_env() -> dict[str, str]:
    """Minimal environment for Node helper subprocesses — never inherits API keys or secrets."""
    env: dict[str, str] = {
        "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
        "LANG": os.environ.get("LANG", "C.UTF-8"),
        "LC_ALL": os.environ.get("LC_ALL", "C.UTF-8"),
        "NO_COLOR": "1",
    }
    if os.name == "nt":  # pragma: no cover - Windows compatibility
        for win_key in ("SYSTEMROOT", "COMSPEC", "PATHEXT"):
            if win_key in os.environ:
                env[win_key] = os.environ[win_key]
    return env


_NODE_WINDOW_PROBE = r"""
import { builtinModules, createRequire } from "node:module";
import path from "node:path";
import { existsSync } from "node:fs";

const nodeBuiltins = new Set(builtinModules.map((m) => m.replace(/^node:/, "").split("/")[0]));
const props = new Set();
const identRe = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function walk(root) {
  let cur = root;
  while (cur && cur !== Object.prototype && Object.getPrototypeOf(cur) !== null) {
    for (const k of Object.getOwnPropertyNames(cur)) {
      if (identRe.test(k) && !nodeBuiltins.has(k)) props.add(k);
    }
    cur = Object.getPrototypeOf(cur);
  }
}

walk(globalThis);
const webPkg = path.join(process.cwd(), "apps", "web", "package.json");
if (existsSync(webPkg)) {
  try {
    const req = createRequire(webPkg);
    const { JSDOM } = req("jsdom");
    const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://localhost/" });
    walk(dom.window);
  } catch {
    // JSDOM optional in standalone API environments
  }
}
process.stdout.write(JSON.stringify([...props]));
"""


@functools.lru_cache(maxsize=1)
def _get_computed_window_properties() -> frozenset[str]:
    """Compute the forbidden `window` property set from live JS/DOM introspection + Window catalog."""
    discovered: set[str] = set(_EXTRA_RUNTIME_IDENTIFIERS)
    if _WINDOW_GLOBALS_JSON_PATH.is_file():
        try:
            raw_list = json.loads(_WINDOW_GLOBALS_JSON_PATH.read_text(encoding="utf-8"))
            if isinstance(raw_list, list):
                for item in raw_list:
                    if isinstance(item, str) and _JS_IDENT_EXACT_RE.match(item):
                        discovered.add(item)
        except Exception as exc:  # pragma: no cover - defensive fallback
            logger.warning("Failed reading %s: %s", _WINDOW_GLOBALS_JSON_PATH, exc)

    try:
        proc = subprocess.run(
            ["node", "--input-type=module", "-e", _NODE_WINDOW_PROBE],
            cwd=str(REPO_ROOT),
            env=_minimal_node_env(),
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        if proc.returncode == 0 and proc.stdout.strip():
            live_props = json.loads(proc.stdout)
            if isinstance(live_props, list):
                for item in live_props:
                    if isinstance(item, str) and _JS_IDENT_EXACT_RE.match(item):
                        discovered.add(item)
    except Exception as exc:  # pragma: no cover - node absent fallback
        logger.warning("Node window property probe skipped: %s", exc)

    return frozenset(discovered - _SAFE_JS_INTRINSICS)


@functools.lru_cache(maxsize=1)
def _load_sandbox_support_files() -> dict[str, str]:
    """Load vendored `acorn.mjs`, `ast_screen.mjs`, and computed `window_globals.json` for sandbox runs."""
    return {
        "acorn.mjs": _ACORN_VENDOR_PATH.read_text(encoding="utf-8"),
        "ast_screen.mjs": _AST_SCREEN_MJS_PATH.read_text(encoding="utf-8"),
        "window_globals.json": json.dumps(sorted(_get_computed_window_properties())),
    }


_NODE_ACORN_DAEMON_SCRIPT = r"""
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const [acornPath, screenPath, globalsJson] = process.argv.slice(1);
const { parse } = await import(pathToFileURL(acornPath).href);
const { validateAnimationAst } = await import(pathToFileURL(screenPath).href);
const forbidden = new Set(JSON.parse(globalsJson));

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  let seq = 0;
  try {
    const parsedLine = JSON.parse(line);
    seq = parsedLine.seq || 0;
    const error = validateAnimationAst(parsedLine.code, parse, forbidden);
    process.stdout.write(JSON.stringify({ seq, error }) + "\n");
  } catch (err) {
    process.stdout.write(
      JSON.stringify({ seq, error: String(err && err.message ? err.message : err) }) + "\n"
    );
  }
}
"""


class _AcornScreenWorker:
    """Persistent thread-safe Node Acorn AST validator (~0.2 ms per check after 1st boot)."""

    def __init__(self, *, cmd_override: Sequence[str] | None = None) -> None:
        self._lock = threading.Lock()
        self._proc: subprocess.Popen[bytes] | None = None
        self._rx_buf = bytearray()
        self._seq = 0
        self._cmd_override = list(cmd_override) if cmd_override is not None else None
        atexit.register(self.close)

    def _ensure_proc(self) -> subprocess.Popen[bytes]:
        if self._proc is not None and self._proc.poll() is None:
            return self._proc
        self._rx_buf.clear()
        if self._cmd_override is not None:
            cmd = list(self._cmd_override)
        else:
            globals_json = json.dumps(sorted(_get_computed_window_properties()))
            cmd = [
                "node",
                "--input-type=module",
                "-e",
                _NODE_ACORN_DAEMON_SCRIPT,
                str(_ACORN_VENDOR_PATH),
                str(_AST_SCREEN_MJS_PATH),
                globals_json,
            ]
        self._proc = subprocess.Popen(
            cmd,
            cwd=str(REPO_ROOT),
            env=_minimal_node_env(),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=False,
        )
        return self._proc

    def _readline_with_timeout(self, proc: subprocess.Popen[bytes], timeout_s: float) -> bytes:
        assert proc.stdout is not None
        fd = proc.stdout.fileno()
        deadline = time.monotonic() + max(0.02, timeout_s)
        with selectors.DefaultSelector() as sel:
            sel.register(fd, selectors.EVENT_READ)
            while b"\n" not in self._rx_buf:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError("Acorn worker read timed out.")
                events = sel.select(timeout=remaining)
                if not events:
                    raise TimeoutError("Acorn worker read timed out.")
                chunk = os.read(fd, 8192)
                if not chunk:
                    return b""
                self._rx_buf.extend(chunk)
                if len(self._rx_buf) > 65_536:
                    raise RuntimeError("Acorn worker reply exceeded 64 KB.")
        nl_idx = self._rx_buf.index(b"\n")
        line = bytes(self._rx_buf[:nl_idx])
        del self._rx_buf[: nl_idx + 1]
        return line

    def validate(self, code: str, *, timeout_s: float = DEFAULT_ACORN_READ_TIMEOUT_S) -> str | None:
        with self._lock:
            timed_out = False
            for _attempt in range(2):
                self._seq += 1
                req_seq = self._seq
                payload_bytes = (
                    json.dumps({"seq": req_seq, "code": code}, ensure_ascii=True) + "\n"
                ).encode("utf-8")
                proc = self._ensure_proc()
                try:
                    assert proc.stdin is not None
                    proc.stdin.write(payload_bytes)
                    proc.stdin.flush()
                    reply_bytes = self._readline_with_timeout(proc, timeout_s)
                    if not reply_bytes:
                        self._kill_locked()
                        continue
                    parsed = json.loads(reply_bytes.decode("utf-8"))
                    if parsed.get("seq") != req_seq:
                        self._kill_locked()
                        continue
                    err = parsed.get("error")
                    return str(err) if err is not None else None
                except TimeoutError:
                    timed_out = True
                    self._kill_locked()
                except Exception:
                    self._kill_locked()
            if timed_out:
                return "failed Acorn AST safety validation (worker timed out)"
            return "failed Acorn AST safety validation"

    def _kill_locked(self) -> None:
        self._rx_buf.clear()
        if self._proc is not None:
            try:
                self._proc.kill()
                self._proc.wait(timeout=1)
            except Exception:
                pass
            self._proc = None

    def close(self) -> None:
        with self._lock:
            self._kill_locked()


_acorn_worker = _AcornScreenWorker()

_OUTER_FN_RE = re.compile(
    r"\A\s*(?:export\s+default\s+)?function\s*[A-Za-z0-9_$]*\s*\(\s*svg\s*,\s*parts\s*,\s*api\s*\)\s*\{([\s\S]*)\}\s*\Z"
)

# Hardened Node.js batch animation verifier run inside the warm Google DeepMind Managed-Agent sandbox (and local Node).
# Evaluates an entire array of animations in one `node check_batch.mjs batch.json` call:
# - Always enforces Acorn AST validation, isolated `vm.runInContext`, finite bounded transforms, in-frame visibility,
#   and 8s/12s unwrapped drift checks.
# - When `plan` or `strictCoherence` is active on an item, ALSO runs the 0.1s fake-clock loop sampler (`t = 0.0..4.0s`)
#   enforcing whole-image immobility (`api.root` + backdrops + moved-area share), label/arrow/annotation immobility,
#   planned-parts-only motion, anti-shaking direction-flip caps, drawing-bbox margin bounds, and seamless 4.0s loop!
_BATCH_CHECK_MJS = """\
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { parse as acornParse } from "./acorn.mjs";
import { EXTRA_RUNTIME_IDENTIFIERS, validateAnimationAst } from "./ast_screen.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const forbiddenWindowProps = new Set([
  ...JSON.parse(readFileSync(path.join(__dirname, "window_globals.json"), "utf8")),
  ...EXTRA_RUNTIME_IDENTIFIERS,
]);

const [batchPath] = process.argv.slice(2);
if (!batchPath) {
  process.stderr.write("Usage: node check_batch.mjs <batch.json>\\n");
  process.exit(2);
}

const items = JSON.parse(readFileSync(batchPath, "utf8"));
if (!Array.isArray(items)) {
  process.stderr.write("batch.json must contain a JSON array.\\n");
  process.exit(2);
}

function buildItemScript(item) {
  const vb = item.viewBox;
  const rawParts = item.parts || [];
  const plan = Array.isArray(item.plan) && item.plan.length ? item.plan : null;
  const strict = Boolean(item.strictCoherence || plan);
  const codeText = String(item.code || "");
  return `
"use strict";
delete globalThis.console;
Object.defineProperty(Function.prototype, "constructor", { value: undefined, writable: false, configurable: false });
const vb = Object.freeze(Object.assign(Object.create(null), ${JSON.stringify(vb)}));
const inputParts = ${JSON.stringify(rawParts)};
const plan = ${JSON.stringify(plan)};
const strictCoherence = ${JSON.stringify(strict)};

const stateById = new Map();
function makeNullObj(props) {
  return Object.freeze(Object.assign(Object.create(null), props));
}
function resetState(id) {
  stateById.set(id, { x: 0, y: 0, rotate: 0, px: null, py: null, sx: 1, sy: 1, opacity: 1 });
}

const parts = inputParts.map((p) => {
  const bx = Number(p.box.x), by = Number(p.box.y), bw = Number(p.box.width), bh = Number(p.box.height);
  const cx = Number.isFinite(p.cx) ? Number(p.cx) : bx + bw / 2;
  const cy = Number.isFinite(p.cy) ? Number(p.cy) : by + bh / 2;
  const slug = p.part_key ? String(p.part_key) : String(p.name || ("part-" + p.id)).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const role = p.role ? String(p.role) : (slug.startsWith("flow-dot-") ? "carrier" : (slug.startsWith("d-support-") ? "support" : "part"));
  resetState(p.id);
  return makeNullObj({
    id: p.id,
    name: String(p.name || ""),
    part_key: slug || ("part-" + p.id),
    role,
    box: makeNullObj({ x: bx, y: by, width: bw, height: bh }),
    cx,
    cy,
  });
});

resetState(0);
const root = makeNullObj({
  id: 0,
  name: "all",
  part_key: "all",
  role: "backdrop",
  box: vb,
  cx: vb.x + vb.width / 2,
  cy: vb.y + vb.height / 2,
});

const nonCarrier = parts.filter((p) => p.role !== "carrier");
const biggest = nonCarrier.reduce(
  (best, p) => (!best || p.box.width * p.box.height > best.box.width * best.box.height ? p : best),
  null
);
const body = makeNullObj(biggest ? { cx: biggest.cx, cy: biggest.cy } : { cx: root.cx, cy: root.cy });

const loops = [];
let mutations = 0;
const touchedIds = new Set();

const list = (t) => (Array.isArray(t) ? t.flatMap(list) : t && t.parts ? list(t.parts) : t ? [t] : []);

function set(target, o = {}) {
  if (!o || typeof o !== "object") throw new Error("api.set options must be an object.");
  for (const p of list(target)) {
    if (!p || typeof p.id !== "number" || !stateById.has(p.id)) continue;
    const about = o.about ?? [p.cx, p.cy];
    if (!Array.isArray(about) || about.length < 2) {
      throw new Error("api.set 'about' must be a [px, py] pair.");
    }
    const px = Number(about[0]), py = Number(about[1]);
    const tx = o.x !== undefined ? Number(o.x) : 0;
    const ty = o.y !== undefined ? Number(o.y) : 0;
    const rot = o.rotate !== undefined ? Number(o.rotate) : 0;
    const sx = o.scaleX !== undefined ? Number(o.scaleX) : (o.scale !== undefined ? Number(o.scale) : 1);
    const sy = o.scaleY !== undefined ? Number(o.scaleY) : (o.scale !== undefined ? Number(o.scale) : 1);
    const op = o.opacity !== undefined ? Number(o.opacity) : 1;
    for (const v of [tx, ty, rot, px, py, sx, sy, op]) {
      if (!Number.isFinite(v)) {
        throw new Error("Non-finite transform value (NaN or Infinity) passed to api.set.");
      }
    }
    if (Math.abs(sx) > 12 || Math.abs(sy) > 12) {
      throw new Error("Transform scale exceeds 12x viewBox bounds in api.set.");
    }
    stateById.set(p.id, {
      x: tx,
      y: ty,
      rotate: rot,
      px,
      py,
      sx,
      sy,
      opacity: Math.max(0, Math.min(1, op)),
    });
    touchedIds.add(p.id);
    mutations++;
  }
}

function clusters(ps) {
  const out = [];
  const sorted = [...list(ps)].filter((p) => p && p.box).sort(
    (a, b) => b.box.width * b.box.height - a.box.width * a.box.height
  );
  for (const p of sorted) {
    const c = out.find((item) => Math.hypot(item.cx - p.cx, item.cy - p.cy) < item.r * 0.55);
    if (c) c.parts.push(p);
    else out.push({ parts: [p], cx: p.cx, cy: p.cy, r: Math.max(p.box.width, p.box.height) / 2 });
  }
  return out.sort((a, b) => a.cx - b.cx);
}

const pivot = (p, to = body) => {
  if (!p || !p.box) throw new Error("api.pivot expects a single part object, not an array or undefined.");
  const target = to && Number.isFinite(to.cx) && Number.isFinite(to.cy) ? to : body;
  return [
    Math.max(p.box.x, Math.min(target.cx, p.box.x + p.box.width)),
    Math.max(p.box.y, Math.min(target.cy, p.box.y + p.box.height)),
  ];
};

const byName = (text) => {
  const needle = String(text).toLowerCase();
  return parts.filter(
    (p) => p.name.toLowerCase().includes(needle) || (p.part_key && p.part_key.toLowerCase().includes(needle))
  );
};

const wrap = (v, min, max) => {
  const span = max - min;
  if (!Number.isFinite(span) || span === 0) return min;
  return ((((v - min) % span) + span) % span) + min;
};

const api = makeNullObj({
  root,
  body,
  x: vb.x,
  y: vb.y,
  width: vb.width,
  height: vb.height,
  set,
  clusters,
  pivot,
  byName,
  wrap,
  loop: (fn) => { if (typeof fn === "function") loops.push(fn); },
  wave: (t, period = 1) => Math.sin((t / (period || 1)) * Math.PI * 2),
  ease: makeNullObj({
    inOut: (u) => (u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2),
    out: (u) => 1 - Math.pow(1 - u, 3),
  }),
});

const svgProxy = makeNullObj({ viewBox: vb });

(function (svg, parts, api) {
${codeText}
})(svgProxy, Object.freeze(parts), api);

if (!loops.length) {
  throw new Error("The code never called api.loop, so nothing moves.");
}

function applyStatePoint(st, x, y, defaultPx, defaultPy) {
  const px = st.px === null ? defaultPx : st.px;
  const py = st.py === null ? defaultPy : st.py;
  let dx = (x - px) * st.sx;
  let dy = (y - py) * st.sy;
  if (st.rotate !== 0) {
    const rad = (st.rotate * Math.PI) / 180;
    const c = Math.cos(rad), s = Math.sin(rad);
    const rx = dx * c - dy * s;
    const ry = dx * s + dy * c;
    dx = rx;
    dy = ry;
  }
  return [px + dx + st.x, py + dy + st.y];
}

function transformedBox(p) {
  const stPart = stateById.get(p.id);
  const stRoot = stateById.get(0);
  const corners = [
    [p.box.x, p.box.y],
    [p.box.x + p.box.width, p.box.y],
    [p.box.x, p.box.y + p.box.height],
    [p.box.x + p.box.width, p.box.y + p.box.height],
  ];
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [cx0, cy0] of corners) {
    const [px1, py1] = p.id === 0 ? [cx0, cy0] : applyStatePoint(stPart, cx0, cy0, p.cx, p.cy);
    const [px2, py2] = applyStatePoint(stRoot, px1, py1, root.cx, root.cy);
    if (px2 < minX) minX = px2;
    if (py2 < minY) minY = py2;
    if (px2 > maxX) maxX = px2;
    if (py2 > maxY) maxY = py2;
  }
  const op = (p.id === 0 ? 1 : stPart.opacity) * stRoot.opacity;
  return { minX, minY, maxX, maxY, cx: (minX + maxX) / 2, cy: (minY + maxY) / 2, opacity: op };
}

function intersects(b, minX, minY, maxX, maxY) {
  return b.maxX >= minX && b.minX <= maxX && b.maxY >= minY && b.minY <= maxY;
}

const vbMinX = vb.x, vbMinY = vb.y, vbMaxX = vb.x + vb.width, vbMaxY = vb.y + vb.height;
const padX = vb.width * 0.85, padY = vb.height * 0.85;
const subjects = parts.length ? parts : [root];
const inFrameCounts = new Map(subjects.map((p) => [p.id, 0]));
let visibleFrames = 0;
const clipFrames = 240;

for (let i = 0; i < clipFrames; i++) {
  const t = i / 60;
  for (const fn of loops) fn(t, 1 / 60);
  let anyVisible = false;
  for (const p of subjects) {
    const tb = transformedBox(p);
    if (!intersects(tb, vbMinX - padX, vbMinY - padY, vbMaxX + padX, vbMaxY + padY)) {
      throw new Error(
        "Part '" + (p.name || p.id) + "' moved far outside the viewBox (" +
        Math.round(tb.cx) + ", " + Math.round(tb.cy) + "). Remember api.set x/y are relative offsets."
      );
    }
    if (tb.opacity > 0.05 && intersects(tb, vbMinX, vbMinY, vbMaxX, vbMaxY)) {
      anyVisible = true;
      inFrameCounts.set(p.id, (inFrameCounts.get(p.id) || 0) + 1);
    }
  }
  if (anyVisible) visibleFrames++;
}

if (mutations === 0) {
  throw new Error("Animation ran frames without mutating any part via api.set.");
}

if (visibleFrames < Math.floor(clipFrames * 0.85)) {
  throw new Error(
    "The drawing leaves the viewBox (" + vbMinX + ".." + vbMaxX + ", " + vbMinY + ".." + vbMaxY +
    ") during the clip. Keep parts inside the frame."
  );
}

for (const p of subjects) {
  if (p.role === "carrier") continue;
  if (!touchedIds.has(p.id) && !touchedIds.has(0)) continue;
  const count = inFrameCounts.get(p.id) || 0;
  if (count < Math.floor(clipFrames * 0.45)) {
    throw new Error(
      "Part '" + (p.name || p.id) + "' stays outside the viewBox for most of the clip. " +
      "Keep motion bounded and remember api.set x/y are relative offsets."
    );
  }
}

function sampleAt(tSec) {
  for (const k of stateById.keys()) resetState(k);
  for (const fn of loops) fn(tSec, 1 / 60);
  const snapBoxes = new Map(subjects.map((p) => [p.id, transformedBox(p)]));
  const snapStates = new Map();
  for (const [k, v] of stateById.entries()) snapStates.set(k, { ...v });
  return { boxes: snapBoxes, states: snapStates };
}
const snap8 = sampleAt(8.0).boxes;
const snap12 = sampleAt(12.0).boxes;
const vbCx = vb.x + vb.width / 2, vbCy = vb.y + vb.height / 2;
for (const p of subjects) {
  const b8 = snap8.get(p.id);
  const b12 = snap12.get(p.id);
  const out8 = !intersects(b8, vbMinX, vbMinY, vbMaxX, vbMaxY);
  const out12 = !intersects(b12, vbMinX, vbMinY, vbMaxX, vbMaxY);
  if (out8 && out12) {
    const d8 = Math.hypot(b8.cx - vbCx, b8.cy - vbCy);
    const d12 = Math.hypot(b12.cx - vbCx, b12.cy - vbCy);
    if (d12 > d8 + 5) {
      throw new Error(
        "Part '" + (p.name || p.id) + "' drifts permanently out of the viewBox over time; use periodic waves so parts loop in frame."
      );
    }
  }
}

// Coherent plate checks (0.1s fake-clock sampler over 4.0s loop + 4.1s seam check)
if (strictCoherence) {
  const trace = [];
  for (let step = 0; step <= 41; step++) {
    trace.push({ t: +(step * 0.1).toFixed(1), ...sampleAt(step * 0.1) });
  }
  if (parts.length > 0) {
    for (const entry of trace) {
      const r = entry.states.get(0);
      if (
        Math.abs(r.x) > 0.02 || Math.abs(r.y) > 0.02 || Math.abs(r.rotate) > 0.02 ||
        Math.abs(r.sx - 1) > 0.002 || Math.abs(r.sy - 1) > 0.002 || Math.abs(r.opacity - 1) > 0.005
      ) {
        throw new Error("Whole drawing (api.root) moved/scaled/rotated at t=" + entry.t + "s. Never move the whole image; animate only planned critical parts.");
      }
    }
  }

  const normSlug = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const activePlan = plan ? plan.filter((it) => it && it.part_key && it.motion && it.motion !== "none" && it.motion !== "draw-on") : null;
  const plannedKeys = activePlan ? new Set(activePlan.map((it) => normSlug(it.part_key))) : null;
  const hasFlowPlan = activePlan ? activePlan.some((it) => it.motion === "flow-along-path" || it.motion === "rise-fall") : false;
  const isPlanned = (p) => {
    if (!plannedKeys) return true;
    if (p.role === "carrier" && hasFlowPlan) return true;
    if (plannedKeys.has(p.part_key) || plannedKeys.has(normSlug(p.name))) return true;
    for (const pk of plannedKeys) {
      if (pk.length >= 4 && (p.part_key === pk || p.part_key === pk + "s" || pk === p.part_key + "s")) return true;
    }
    return false;
  };
  const shortestAngle = (a, b) => ((b - a) % 360 + 540) % 360 - 180;

  const nonCarrierParts = parts.filter((p) => p.role !== "carrier");
  const dMinX = nonCarrierParts.length ? Math.max(vbMinX, Math.min(...nonCarrierParts.map((p) => p.box.x))) : vbMinX;
  const dMinY = nonCarrierParts.length ? Math.max(vbMinY, Math.min(...nonCarrierParts.map((p) => p.box.y))) : vbMinY;
  const dMaxX = nonCarrierParts.length ? Math.min(vbMaxX, Math.max(...nonCarrierParts.map((p) => p.box.x + p.box.width))) : vbMaxX;
  const dMaxY = nonCarrierParts.length ? Math.min(vbMaxY, Math.max(...nonCarrierParts.map((p) => p.box.y + p.box.height))) : vbMaxY;
  const drawArea = Math.max(1, Math.max(4, dMaxX - dMinX) * Math.max(4, dMaxY - dMinY));
  const marginX = Math.max(14, vb.width * 0.07);
  const marginY = Math.max(14, vb.height * 0.07);

  let geomMovedArea = 0;
  for (const p of parts) {
    if (!touchedIds.has(p.id)) continue;
    let maxX = 0, maxY = 0, maxR = 0, maxS = 0, maxOp = 0;
    for (const entry of trace) {
      const st = entry.states.get(p.id);
      maxX = Math.max(maxX, Math.abs(st.x));
      maxY = Math.max(maxY, Math.abs(st.y));
      maxR = Math.max(maxR, Math.abs(st.rotate));
      maxS = Math.max(maxS, Math.abs(st.sx - 1), Math.abs(st.sy - 1));
      maxOp = Math.max(maxOp, Math.abs(st.opacity - 1));
    }
    const movedGeom = maxX > 0.05 || maxY > 0.05 || maxR > 0.05 || maxS > 0.003;
    const changedOp = maxOp > 0.01 || (p.role === "carrier" && trace.some((e) => e.states.get(p.id).opacity > 0.05));
    if (!movedGeom && !changedOp) continue;

    if (p.role === "label" || p.role === "annotation") {
      throw new Error("Part '" + p.name + "' (role=" + p.role + ") moved; labels and equations must never move.");
    }
    if (p.role === "arrow" && movedGeom) {
      throw new Error("Part '" + p.name + "' (role=arrow) moved; static arrows must stay still — use flow-dot-N carriers instead.");
    }
    if (p.role === "backdrop" && movedGeom) {
      throw new Error("Backdrop part '" + p.name + "' moved; never move background/backdrop layers.");
    }
    if (!isPlanned(p)) {
      throw new Error("Part '" + p.part_key + "' moved in code but is not listed with an active motion in plan.");
    }
    if (movedGeom && p.role !== "carrier" && p.role !== "support") {
      const pArea = p.box.width * p.box.height;
      if (nonCarrierParts.length >= 3 && pArea > drawArea * 0.52) {
        throw new Error("Part '" + p.part_key + "' covers >52% of drawing and moved geometrically; use opacity-only 'glow' instead.");
      }
      if (maxX > 0.3 || maxY > 0.3 || maxR > 0.5) {
        geomMovedArea += pArea;
      }
    }

    let flipsX = 0, flipsY = 0, flipsR = 0, prevSX = 0, prevSY = 0, prevSR = 0;
    for (let k = 0; k <= 40; k++) {
      const st = trace[k].states.get(p.id);
      const tb = trace[k].boxes.get(p.id);
      if (p.role !== "carrier" || st.opacity > 0.05) {
        if (tb.minX < Math.min(vbMinX, dMinX) - marginX || tb.maxX > Math.max(vbMaxX, dMaxX) + marginX ||
            tb.minY < Math.min(vbMinY, dMinY) - marginY || tb.maxY > Math.max(vbMaxY, dMaxY) + marginY) {
          throw new Error("Part '" + p.part_key + "' leaves the drawing bounding box at t=" + trace[k].t + "s.");
        }
      }
      if (k > 0) {
        const pv = trace[k - 1].states.get(p.id);
        const dx = st.x - pv.x, dy = st.y - pv.y, dr = shortestAngle(pv.rotate, st.rotate);
        if (Math.abs(dx) > 0.08) { const s = dx > 0 ? 1 : -1; if (prevSX && s !== prevSX) flipsX++; prevSX = s; }
        if (Math.abs(dy) > 0.08) { const s = dy > 0 ? 1 : -1; if (prevSY && s !== prevSY) flipsY++; prevSY = s; }
        if (Math.abs(dr) > 0.2) { const s = dr > 0 ? 1 : -1; if (prevSR && s !== prevSR) flipsR++; prevSR = s; }
      }
    }
    if (Math.max(flipsX, flipsY, flipsR) > 9) {
      throw new Error("Part '" + p.part_key + "' shakes/jitters (>9 flips in 4.0s); use calm 2.0s or 4.0s periods.");
    }

    for (const [iA, iB] of [[0, 40], [1, 41]]) {
      const st0 = trace[iA].states.get(p.id), stN = trace[iB].states.get(p.id);
      const hiddenCarrier = p.role === "carrier" && st0.opacity <= 0.06 && stN.opacity <= 0.06;
      if (!hiddenCarrier) {
        if (Math.hypot(stN.x - st0.x, stN.y - st0.y) > 1.8 || Math.abs(shortestAngle(st0.rotate, stN.rotate)) > 3.0 ||
            Math.max(Math.abs(stN.sx - st0.sx), Math.abs(stN.sy - st0.sy)) > 0.025 || Math.abs(stN.opacity - st0.opacity) > 0.05) {
          throw new Error("Part '" + p.part_key + "' does not loop seamlessly between t=0.0s and t=4.0s.");
        }
      }
    }
  }

  const nonSupportParts = nonCarrierParts.filter((p) => p.role !== "support");
  if (nonSupportParts.length >= 4 && geomMovedArea > drawArea * 0.62) {
    throw new Error("Moved parts cover >62% of the drawing area; only animate planned critical parts.");
  }
}

JSON.stringify({ ok: true, frames: clipFrames, mutations, parts: parts.length });
`;
}

const results = [];
for (const item of items) {
  const t0 = performance.now();
  try {
    const codeText = String(item.code || "");
    const astViolation = validateAnimationAst(codeText, acornParse, forbiddenWindowProps);
    if (astViolation) {
      throw new Error("AST safety check failed: " + astViolation);
    }
    const script = buildItemScript(item);
    const ctx = vm.createContext(Object.create(null), {
      codeGeneration: { strings: false, wasm: false },
    });
    const raw = vm.runInContext(script, ctx, {
      timeout: 1800,
    });
    const parsed = JSON.parse(String(raw));
    results.push({
      id: item.id,
      ok: true,
      frames: parsed.frames,
      mutations: parsed.mutations,
      exec_ms: Math.max(1, Math.round(performance.now() - t0)),
    });
  } catch (err) {
    results.push({
      id: item.id,
      ok: false,
      error: String(err && err.message ? err.message : err).slice(0, 500),
      exec_ms: Math.max(1, Math.round(performance.now() - t0)),
    });
  }
}

process.stdout.write(JSON.stringify(results) + "\\n");
"""


@dataclass(frozen=True)
class AnimationCheckItem:
    """One animation candidate to verify in a batch run."""

    id: str
    code: str
    view_box: ViewBox
    parts: list[AnimPart] = field(default_factory=list)
    plan: list[MotionPlanItem] | None = None
    strict_coherence: bool = False


@dataclass(frozen=True)
class AnimationCheckOutcome:
    """Verification outcome for one `AnimationCheckItem`."""

    id: str
    ok: bool
    error: str | None = None
    exec_ms: int = 0
    batch_ms: int = 0
    batch_size: int = 1
    amortised_ms: int = 0


def normalize_generated_code(raw_code: str) -> str:
    """Strip accidental outer markdown fences or `function (svg, parts, api) { ... }` wrappers."""
    text = raw_code.strip()
    if text.startswith("```"):
        text = re.sub(r"\A```(?:javascript|js)?\s*", "", text, flags=re.IGNORECASE)
        text = re.sub(r"\s*```\Z", "", text)
        text = text.strip()
    outer = _OUTER_FN_RE.match(text)
    if outer:
        text = outer.group(1).strip()
    return text


def screen_animation_code(
    code: str,
    *,
    timeout_s: float = DEFAULT_ACORN_READ_TIMEOUT_S,
) -> str | None:
    """Parse `code` with Acorn (`acorn.parse`) as a single function body and walk its ESTree AST."""
    if not isinstance(code, str) or not code.strip():
        return "is empty"
    if len(code) > MAX_CODE_CHARS:
        return "is too long"
    return _acorn_worker.validate(code, timeout_s=timeout_s)


async def screen_animation_code_async(
    code: str,
    *,
    timeout_s: float = DEFAULT_ACORN_READ_TIMEOUT_S,
) -> str | None:
    """Non-blocking async wrapper around `screen_animation_code` for FastAPI routes."""
    if not isinstance(code, str) or not code.strip():
        return "is empty"
    if len(code) > MAX_CODE_CHARS:
        return "is too long"
    try:
        return await asyncio.wait_for(
            asyncio.to_thread(_acorn_worker.validate, code, timeout_s=timeout_s),
            timeout=max(0.2, timeout_s * 2 + 1.0),
        )
    except TimeoutError:
        return "failed Acorn AST safety validation (worker timed out)"


screen = screen_animation_code


def extract_parts_and_viewbox_from_svg(svg_text: str) -> tuple[list[AnimPart], ViewBox]:
    """Parse `viewBox` and role-classified `<g id='component-N'>` bounding boxes from raw F13 SVG markup."""
    vb, parts = extract_svg_parts_and_viewbox(svg_text)
    return parts, vb


async def _resolve_scene_parts_and_viewbox(
    body: AnimateRequest,
    user: AuthUser,
) -> tuple[list[AnimPart], ViewBox, str | None]:
    """Resolve `(parts, viewBox, lesson_id)` from inline request fields or stored `scene_id`."""
    if body.parts is not None and body.viewBox is not None:
        return list(body.parts), body.viewBox, body.lesson_id

    if not body.scene_id:
        raise ApiError("validation_error", "Provide either scene_id or both parts and viewBox.", 422)

    if not is_supabase_configured():
        raise ApiError(
            "supabase_not_configured",
            "Supabase is not configured to look up scene_id; provide parts and viewBox inline.",
            503,
        )

    try:
        supa = await get_async_service_client()
        scene_res = await supa.table("scenes").select("*").eq("id", body.scene_id).limit(1).execute()
        rows = getattr(scene_res, "data", None) or []
        scene_row = rows[0] if isinstance(rows, list) and rows else None
        if not isinstance(scene_row, Mapping):
            raise ApiError("scene_not_found", f"Scene {body.scene_id!r} was not found.", 404)

        resolved_lesson_id = str(scene_row.get("lesson_id") or body.lesson_id or "") or None
        if resolved_lesson_id and not user.is_dev:
            lesson_res = (
                await supa.table("lessons")
                .select("id,owner_id,visibility")
                .eq("id", resolved_lesson_id)
                .limit(1)
                .execute()
            )
            lrows = getattr(lesson_res, "data", None) or []
            lrow = lrows[0] if isinstance(lrows, list) and lrows else None
            if (
                isinstance(lrow, Mapping)
                and lrow.get("visibility") == "private"
                and lrow.get("owner_id")
                and str(lrow["owner_id"]) != user.id
            ):
                raise ApiError("forbidden", "You do not have access to this scene.", 403)

        svg_path = str(scene_row.get("svg_path") or "").strip()
        if not svg_path:
            raise ApiError("scene_svg_missing", f"Scene {body.scene_id!r} does not have an SVG yet.", 409)

        svg_bytes = await download_asset(svg_path, client=supa)
        svg_text = svg_bytes.decode("utf-8", errors="replace")
        parts, view_box = extract_parts_and_viewbox_from_svg(svg_text)
        return parts, view_box, resolved_lesson_id
    except ApiError:
        raise
    except SupabaseError as exc:
        raise ApiError(exc.code, exc.message, exc.status) from None


def _serialize_check_items(items: Sequence[AnimationCheckItem]) -> str:
    payload = [
        {
            "id": item.id,
            "code": item.code,
            "strictCoherence": bool(item.strict_coherence or item.plan),
            **({"plan": [pl.model_dump(mode="json") for pl in item.plan]} if item.plan else {}),
            "viewBox": {
                "x": item.view_box.x,
                "y": item.view_box.y,
                "width": item.view_box.width,
                "height": item.view_box.height,
            },
            "parts": [
                {
                    "id": p.id,
                    "name": p.name[:60],
                    "part_key": p.part_key,
                    **({"role": p.role} if p.role else {}),
                    "box": {
                        "x": p.box.x,
                        "y": p.box.y,
                        "width": p.box.width,
                        "height": p.box.height,
                    },
                    "cx": p.cx if p.cx is not None else round(p.box.x + p.box.width / 2.0, 2),
                    "cy": p.cy if p.cy is not None else round(p.box.y + p.box.height / 2.0, 2),
                }
                for p in item.parts[:400]
            ],
        }
        for item in items
    ]
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":"))


async def verify_animations_local_node(
    items: Sequence[AnimationCheckItem],
    *,
    timeout_s: float = 10.0,
) -> list[AnimationCheckOutcome]:
    """Run `_BATCH_CHECK_MJS` locally in Node (`node:vm`) for fast offline tests & evals."""
    if not items:
        return []
    batch_json = _serialize_check_items(items)
    t0 = time.perf_counter()

    def _run_sync() -> tuple[int, str, str]:
        support_files = _load_sandbox_support_files()
        with tempfile.TemporaryDirectory(prefix="wd_anim_check_") as tmp_dir:
            tmp_path = Path(tmp_dir)
            for fname, content in support_files.items():
                (tmp_path / fname).write_text(content, encoding="utf-8")
            checker_file = tmp_path / "check_batch.mjs"
            batch_file = tmp_path / "batch.json"
            checker_file.write_text(_BATCH_CHECK_MJS, encoding="utf-8")
            batch_file.write_text(batch_json, encoding="utf-8")
            proc = subprocess.run(
                ["node", str(checker_file), str(batch_file)],
                env=_minimal_node_env(),
                capture_output=True,
                text=True,
                timeout=timeout_s,
                check=False,
            )
            return proc.returncode, proc.stdout, proc.stderr

    rc, stdout, stderr = await asyncio.to_thread(_run_sync)
    batch_ms = max(1, round((time.perf_counter() - t0) * 1000))
    return _parse_batch_outcomes(items, rc=rc, stdout=stdout, stderr=stderr, batch_ms=batch_ms)


def _parse_batch_outcomes(
    items: Sequence[AnimationCheckItem],
    *,
    rc: int,
    stdout: str,
    stderr: str,
    batch_ms: int,
) -> list[AnimationCheckOutcome]:
    batch_size = max(1, len(items))
    amortised = max(1, round(batch_ms / batch_size))

    if rc != 0:
        detail = (stderr or stdout or f"Sandbox verifier exited with code {rc}.").strip()[:300]
        return [
            AnimationCheckOutcome(
                id=item.id,
                ok=False,
                error=detail,
                exec_ms=0,
                batch_ms=batch_ms,
                batch_size=batch_size,
                amortised_ms=amortised,
            )
            for item in items
        ]

    parsed_list: list[Any] | None = None
    for line in reversed(stdout.splitlines()):
        candidate = line.strip()
        if candidate.startswith("[") and candidate.endswith("]"):
            try:
                val = json.loads(candidate)
                if isinstance(val, list):
                    parsed_list = val
                    break
            except json.JSONDecodeError:
                continue

    if parsed_list is None:
        return [
            AnimationCheckOutcome(
                id=item.id,
                ok=False,
                error="Sandbox verifier did not return a valid JSON verdict.",
                exec_ms=0,
                batch_ms=batch_ms,
                batch_size=batch_size,
                amortised_ms=amortised,
            )
            for item in items
        ]

    by_id = {str(entry.get("id")): entry for entry in parsed_list if isinstance(entry, Mapping)}
    outcomes: list[AnimationCheckOutcome] = []
    for item in items:
        entry = by_id.get(item.id)
        if entry is None:
            outcomes.append(
                AnimationCheckOutcome(
                    id=item.id,
                    ok=False,
                    error="Missing verdict for animation item.",
                    exec_ms=0,
                    batch_ms=batch_ms,
                    batch_size=batch_size,
                    amortised_ms=amortised,
                )
            )
        else:
            ok = bool(entry.get("ok") is True)
            outcomes.append(
                AnimationCheckOutcome(
                    id=item.id,
                    ok=ok,
                    error=None if ok else str(entry.get("error") or "Animation verification failed.")[:400],
                    exec_ms=max(0, int(entry.get("exec_ms") or 0)),
                    batch_ms=batch_ms,
                    batch_size=batch_size,
                    amortised_ms=amortised,
                )
            )
    return outcomes


async def verify_animations_batch(
    items: Sequence[AnimationCheckItem],
    *,
    lesson_id: str | None = None,
    timeout_s: float = 25.0,
) -> list[AnimationCheckOutcome]:
    """Verify a batch of animations in ONE warm Google DeepMind Managed-Agent sandbox run."""
    if not items:
        return []

    effective_lesson_id = (lesson_id or "").strip() or DEFAULT_SHARED_SANDBOX_LESSON_ID
    batch_json = _serialize_check_items(items)
    support_files = _load_sandbox_support_files()

    t0 = time.perf_counter()
    try:
        run_res = await gemini_sandbox.run(
            effective_lesson_id,
            files={
                **support_files,
                "check_batch.mjs": _BATCH_CHECK_MJS,
                "batch.json": batch_json,
            },
            cmd=["node", "check_batch.mjs", "batch.json"],
            timeout=timeout_s,
        )
    except GeminiError as exc:
        status = exc.status if exc.status and 400 <= exc.status < 600 else 502
        raise ApiError(
            "sandbox_failed",
            f"Google DeepMind sandbox verification failed: {exc.message}",
            status,
        ) from None
    except Exception as exc:
        safe_msg = redact_secrets(str(exc))
        raise ApiError(
            "sandbox_failed",
            f"Google DeepMind sandbox verification failed: {safe_msg}",
            502,
        ) from None

    batch_ms = max(1, int(getattr(run_res, "ms", 0) or round((time.perf_counter() - t0) * 1000)))
    if run_res.exit_code == -1:
        raise ApiError(
            "sandbox_failed",
            run_res.stderr or "Google DeepMind sandbox returned an invalid execution marker.",
            502,
        )

    return _parse_batch_outcomes(
        items,
        rc=run_res.exit_code,
        stdout=run_res.stdout,
        stderr=run_res.stderr,
        batch_ms=batch_ms,
    )


class _LessonSandboxCoalescer:
    """Coalesces concurrent single-animation checks per `lesson_id` into one batched `sandbox.run`."""

    def __init__(self, *, window_s: float = DEFAULT_COALESCE_WINDOW_S) -> None:
        self._window_s = max(0.0, window_s)
        self._lock = asyncio.Lock()
        self._pending: dict[str, list[tuple[AnimationCheckItem, asyncio.Future[AnimationCheckOutcome]]]] = {}
        self._workers: dict[str, asyncio.Task[None]] = {}

    async def check_one(
        self,
        item: AnimationCheckItem,
        *,
        lesson_id: str | None = None,
    ) -> AnimationCheckOutcome:
        lid = (lesson_id or "").strip() or DEFAULT_SHARED_SANDBOX_LESSON_ID
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[AnimationCheckOutcome] = loop.create_future()

        async with self._lock:
            self._pending.setdefault(lid, []).append((item, fut))
            worker = self._workers.get(lid)
            if worker is None or worker.done():
                self._workers[lid] = asyncio.create_task(self._drain_lesson(lid))

        return await fut

    async def _drain_lesson(self, lid: str) -> None:
        try:
            if self._window_s > 0:
                await asyncio.sleep(self._window_s)

            while True:
                async with self._lock:
                    batch = self._pending.pop(lid, [])
                    if not batch:
                        self._workers.pop(lid, None)
                        return

                items = [pair[0] for pair in batch]
                futures = [pair[1] for pair in batch]
                try:
                    outcomes = await verify_animations_batch(items, lesson_id=lid)
                    for fut, outcome in zip(futures, outcomes, strict=True):
                        if not fut.done():
                            fut.set_result(outcome)
                except BaseException as exc:
                    for fut in futures:
                        if not fut.done():
                            fut.set_exception(exc)
        finally:
            async with self._lock:
                if not self._pending.get(lid):
                    self._workers.pop(lid, None)


_sandbox_coalescer = _LessonSandboxCoalescer()


def _build_skill_payload(
    *,
    wish: str,
    narration: str | None,
    parts: Sequence[AnimPart],
    view_box: ViewBox,
    previous: AnimatePrevious | None,
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "wish": wish,
        **({"narration": narration.strip()[:500]} if narration and narration.strip() else {}),
        "viewBox": {
            "x": view_box.x,
            "y": view_box.y,
            "width": view_box.width,
            "height": view_box.height,
        },
        "parts": [
            {
                "id": p.id,
                "name": p.name[:60],
                **({"part_key": p.part_key} if p.part_key else {}),
                **({"role": p.role} if p.role else {}),
                "box": {
                    "x": p.box.x,
                    "y": p.box.y,
                    "width": p.box.width,
                    "height": p.box.height,
                },
                "cx": p.cx if p.cx is not None else round(p.box.x + p.box.width / 2.0, 1),
                "cy": p.cy if p.cy is not None else round(p.box.y + p.box.height / 2.0, 1),
            }
            for p in parts[:400]
        ],
    }
    if previous is not None:
        payload["previous"] = {
            "code": previous.code[:MAX_CODE_CHARS],
            "error": previous.error[:600],
        }
    return payload


async def _ask_svg_animator(
    payload: Mapping[str, Any],
    *,
    model: str | None = None,
) -> tuple[list[MotionPlanItem], str, str, int, str]:
    """Invoke `skills/svg-animator` and return `(plan, summary, normalized_code, ms, used_model)`."""
    thinking = "medium" if (model and "carbon" in model.lower()) else "low"
    try:
        res = await run_skill(
            "svg-animator",
            payload,
            model=model,
            thinking=thinking,
        )
    except SkillValidationError as exc:
        raise ApiError(
            "gemini_failed",
            f"Gemini returned invalid animation schema: {redact_secrets(str(exc))}",
            502,
        ) from None
    except (SkillExecutionError, SkillError, GeminiError) as exc:
        msg = redact_secrets(str(exc))
        lower = msg.lower()
        if "timed out" in lower or "timeout" in lower:
            raise ApiError("gemini_timeout", "Gemini timed out while writing the animation.", 504) from None
        if "429" in lower or "rate_limit" in lower or "rate limit" in lower:
            raise ApiError("rate_limited", "Gemini rate limit reached. Try again shortly.", 429) from None
        raise ApiError(
            "gemini_failed",
            "Gemini could not write the animation. Try again or pick another model.",
            502,
        ) from None

    plan_items = parse_motion_plan(res.data.get("plan"))
    summary = str(res.data.get("summary") or "Animated scene parts.").strip()[:300]
    code = normalize_generated_code(str(res.data.get("code") or ""))
    return plan_items, summary, code, max(0, int(res.ms)), res.model


async def animate_drawing(
    body: AnimateRequest,
    *,
    parts: Sequence[AnimPart],
    view_box: ViewBox,
    lesson_id: str | None = None,
    settings: Settings | None = None,
) -> AnimateResponse:
    """Generate, screen, and (when `FLAG_REMOTE_SANDBOX` is on) sandbox-verify one F13 animation."""
    cfg = settings or get_settings()
    t_server_start = time.perf_counter()

    attempts_ms: list[int] = []
    sandbox_total_ms = 0
    remote_enabled = bool(cfg.FLAG_REMOTE_SANDBOX)
    current_previous = body.previous

    last_screen_reason: str | None = None
    last_sandbox_error: str | None = None
    plan_items: list[MotionPlanItem] = []
    summary = ""
    code = ""
    used_model = body.model or cfg.GEMINI_MODEL_LIVE

    for fix_idx in range(MAX_FIX_ATTEMPTS + 1):
        skill_payload = _build_skill_payload(
            wish=body.wish,
            narration=body.narration,
            parts=parts,
            view_box=view_box,
            previous=current_previous,
        )
        plan_items, summary, code, call_ms, used_model = await _ask_svg_animator(
            skill_payload,
            model=body.model,
        )
        attempts_ms.append(call_ms)

        screen_reason = await screen_animation_code_async(code)
        if screen_reason is not None:
            last_screen_reason = screen_reason
            last_sandbox_error = None
            if fix_idx < MAX_FIX_ATTEMPTS:
                current_previous = AnimatePrevious(
                    code=code[:MAX_CODE_CHARS] if code else "// empty",
                    error=f"The code {screen_reason}. Use only svg, parts, api and Math."[:600],
                )
                continue
            raise ApiError("unsafe_code", f"Gemini's code {screen_reason}.", 422)

        last_screen_reason = None

        if not remote_enabled:
            server_ms = max(1, round((time.perf_counter() - t_server_start) * 1000))
            screened_note = " (screened only; remote sandbox disabled)"
            noted_summary = (
                summary
                if "screened only" in summary.lower()
                else f"{summary[: 300 - len(screened_note)]}{screened_note}"
            )
            return AnimateResponse(
                code=code,
                summary=noted_summary,
                plan=plan_items,
                model=used_model,
                lines=max(1, len(code.splitlines())),
                verified=False,
                timings=AnimateTimings(
                    gemini_ms=sum(attempts_ms),
                    server_ms=server_ms,
                    sandbox_ms=None,
                    attempts=attempts_ms,
                ),
            )

        check_item = AnimationCheckItem(
            id=f"anim-{uuid.uuid4().hex[:8]}",
            code=code,
            view_box=view_box,
            parts=list(parts),
            plan=plan_items if plan_items else None,
            strict_coherence=bool(plan_items),
        )
        outcome = await _sandbox_coalescer.check_one(check_item, lesson_id=lesson_id)
        sandbox_total_ms += outcome.amortised_ms if outcome.batch_size > 1 else outcome.batch_ms

        if outcome.ok:
            server_ms = max(1, round((time.perf_counter() - t_server_start) * 1000))
            return AnimateResponse(
                code=code,
                summary=summary,
                plan=plan_items,
                model=used_model,
                lines=max(1, len(code.splitlines())),
                verified=True,
                timings=AnimateTimings(
                    gemini_ms=sum(attempts_ms),
                    server_ms=server_ms,
                    sandbox_ms=sandbox_total_ms,
                    attempts=attempts_ms,
                ),
            )

        last_sandbox_error = outcome.error or "Animation failed headless verification."
        if fix_idx < MAX_FIX_ATTEMPTS:
            current_previous = AnimatePrevious(
                code=code[:MAX_CODE_CHARS],
                error=f"Runtime/frame check failed: {last_sandbox_error}"[:600],
            )
            continue

    if last_screen_reason:
        raise ApiError("unsafe_code", f"Gemini's code {last_screen_reason}.", 422)
    raise ApiError(
        "animation_check_failed",
        f"Animation failed sandbox verification after {MAX_FIX_ATTEMPTS} fixes: {last_sandbox_error}",
        422,
    )


async def animate_batch(
    requests: Sequence[AnimateRequest],
    *,
    lesson_id: str | None = None,
    concurrency: int = 6,
    settings: Settings | None = None,
) -> list[AnimateResponse]:
    """Generate and verify a block of animations in parallel, using ONE sandbox run per pass."""
    if not requests:
        return []
    cfg = settings or get_settings()
    sem = asyncio.Semaphore(max(1, concurrency))
    remote_enabled = bool(cfg.FLAG_REMOTE_SANDBOX)
    effective_lid = lesson_id or next((r.lesson_id for r in requests if r.lesson_id), None)

    t_start = time.perf_counter()
    n = len(requests)
    attempts_by_idx: list[list[int]] = [[] for _ in range(n)]
    sandbox_ms_by_idx: list[int] = [0 for _ in range(n)]
    previous_by_idx: list[AnimatePrevious | None] = [r.previous for r in requests]
    plan_by_idx: list[list[MotionPlanItem]] = [[] for _ in range(n)]
    summary_by_idx: list[str] = ["" for _ in range(n)]
    code_by_idx: list[str] = ["" for _ in range(n)]
    model_by_idx: list[str] = [r.model or cfg.GEMINI_MODEL_LIVE for r in requests]
    verified_by_idx: list[bool] = [False for _ in range(n)]
    last_err_by_idx: list[tuple[str, str] | None] = [None for _ in range(n)]

    pending_indices = list(range(n))

    async def _gen_one(idx: int) -> None:
        req = requests[idx]
        assert req.parts is not None and req.viewBox is not None, (
            "animate_batch requires inline parts and viewBox on each request"
        )
        payload = _build_skill_payload(
            wish=req.wish,
            narration=req.narration,
            parts=req.parts,
            view_box=req.viewBox,
            previous=previous_by_idx[idx],
        )
        async with sem:
            pl, s, c, ms, used_m = await _ask_svg_animator(payload, model=req.model)
        plan_by_idx[idx] = pl
        summary_by_idx[idx] = s
        code_by_idx[idx] = c
        attempts_by_idx[idx].append(ms)
        model_by_idx[idx] = used_m

    for fix_idx in range(MAX_FIX_ATTEMPTS + 1):
        if not pending_indices:
            break

        await asyncio.gather(*(_gen_one(i) for i in pending_indices))

        to_sandbox: list[int] = []
        next_pending: list[int] = []

        screen_reasons = await asyncio.gather(
            *(screen_animation_code_async(code_by_idx[idx]) for idx in pending_indices)
        )
        for idx, reason in zip(pending_indices, screen_reasons, strict=True):
            if reason is not None:
                last_err_by_idx[idx] = ("unsafe_code", f"Gemini's code {reason}.")
                if fix_idx < MAX_FIX_ATTEMPTS:
                    previous_by_idx[idx] = AnimatePrevious(
                        code=code_by_idx[idx][:MAX_CODE_CHARS] if code_by_idx[idx] else "// empty",
                        error=f"The code {reason}. Use only svg, parts, api and Math."[:600],
                    )
                    next_pending.append(idx)
            elif not remote_enabled:
                last_err_by_idx[idx] = None
                verified_by_idx[idx] = False
            else:
                to_sandbox.append(idx)

        if to_sandbox and remote_enabled:
            check_items = [
                AnimationCheckItem(
                    id=f"item-{idx}",
                    code=code_by_idx[idx],
                    view_box=requests[idx].viewBox,  # type: ignore[arg-type]
                    parts=list(requests[idx].parts or ()),
                    plan=plan_by_idx[idx] if plan_by_idx[idx] else None,
                    strict_coherence=bool(plan_by_idx[idx]),
                )
                for idx in to_sandbox
            ]
            outcomes = await verify_animations_batch(check_items, lesson_id=effective_lid)
            for idx, out in zip(to_sandbox, outcomes, strict=True):
                sandbox_ms_by_idx[idx] += out.amortised_ms
                if out.ok:
                    verified_by_idx[idx] = True
                    last_err_by_idx[idx] = None
                else:
                    err_msg = out.error or "Animation failed headless verification."
                    last_err_by_idx[idx] = (
                        "animation_check_failed",
                        f"Animation failed sandbox verification after {MAX_FIX_ATTEMPTS} fixes: {err_msg}",
                    )
                    if fix_idx < MAX_FIX_ATTEMPTS:
                        previous_by_idx[idx] = AnimatePrevious(
                            code=code_by_idx[idx][:MAX_CODE_CHARS],
                            error=f"Runtime/frame check failed: {err_msg}"[:600],
                        )
                        next_pending.append(idx)

        pending_indices = next_pending

    for idx in range(n):
        failure = last_err_by_idx[idx]
        if failure is not None:
            raise ApiError(failure[0], failure[1], 422)

    elapsed_ms = max(1, round((time.perf_counter() - t_start) * 1000))
    screened_note = " (screened only; remote sandbox disabled)"
    return [
        AnimateResponse(
            code=code_by_idx[idx],
            summary=(
                summary_by_idx[idx]
                if (remote_enabled or "screened only" in summary_by_idx[idx].lower())
                else f"{summary_by_idx[idx][: 300 - len(screened_note)]}{screened_note}"
            ),
            plan=plan_by_idx[idx],
            model=model_by_idx[idx],
            lines=max(1, len(code_by_idx[idx].splitlines())),
            verified=verified_by_idx[idx],
            timings=AnimateTimings(
                gemini_ms=sum(attempts_by_idx[idx]),
                server_ms=elapsed_ms,
                sandbox_ms=sandbox_ms_by_idx[idx] if remote_enabled else None,
                attempts=attempts_by_idx[idx],
            ),
        )
        for idx in range(n)
    ]


@router.post(
    "/animate",
    response_model=AnimateResponse,
    dependencies=[Depends(rate_limit("animate", per_minute=ANIMATE_RPM, burst=ANIMATE_BURST))],
)
async def create_animation(
    body: AnimateRequest,
    response: Response,
    user: AuthUser = Depends(current_user),
    settings: Settings = Depends(get_settings),
) -> AnimateResponse:
    """Generate, screen, and sandbox-verify F13 cut-out puppet animation code (`POST /v1/animate`)."""
    parts, view_box, resolved_lesson_id = await _resolve_scene_parts_and_viewbox(body, user)
    result = await animate_drawing(
        body,
        parts=parts,
        view_box=view_box,
        lesson_id=resolved_lesson_id,
        settings=settings,
    )
    response.headers["X-Animation-Verification"] = (
        "remote-sandbox-verified" if result.verified else "screened-only; remote-sandbox-disabled"
    )
    return result
