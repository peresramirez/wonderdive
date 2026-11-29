"""Server-side Google DeepMind Managed-Agent Linux Sandbox client & Warm Lesson Pool (`v1beta`).

Ported from `labs/gemini-node/sandbox.mjs` and extended with the Wonderdive warm sandbox pool:
- Low-level (`v1beta`): `create`, `list_sandboxes`, `get`, `delete`, `upload_file`, `run_sandbox_agent`, `run_code`.
- Warm pool per lesson (`SandboxPool`):
  - `prepare_base_image()` prepares one base Linux image with Node v22 + headless SVG/DOM animation verifier
    + Google Chrome check, then forks lesson sandboxes from it via `from_environment` (~2.7 s cold fork).
  - `acquire(lesson_id)` starts or reuses one warm sandbox per lesson (~10 min idle timeout + background sweeper,
    max N active with atomic slot reservation before `await create()`).
  - `run(lesson_id, files, cmd, timeout)` transfers all untrusted files as base64 or via `upload_file()`
    (never plain text in prompts), re-provisions read-only runner/checker scripts per run, drops child privileges
    to `nobody` when root, kills the entire process group on timeout, authenticates verdicts & results with
    server-generated per-run nonces, ignores `agent_res.text`, and fails closed (`exit_code=-1`) on missing
    or invalid markers.
  - `release(lesson_id=None)` tears down one lesson's sandbox or drains the whole pool.
"""
from __future__ import annotations

import asyncio
import base64
import contextlib
import datetime as dt
import hashlib
import json
import os
import posixpath
import re
import secrets
import shlex
import socket
import tempfile
import time
import weakref
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from google import genai

from app.core.interaction_log import log_event
from app.core.logging import safe_log

from .client import (
    DEFAULT_MEDIA_TIMEOUT_S,
    DEFAULT_RETRY_DELAY_S,
    DEFAULT_ROLE_TIMEOUT_S,
    MAX_UNTRUSTED_CHARS,
    GeminiError,
    _DictAccessMixin,
    call_with_retry,
    get_client,
    is_gemini_configured,
    logger,
    redact_secrets,
    strip_control_chars,
)
from .config import MODELS, SANDBOX_AGENTS, get_store, is_remote_sandbox_enabled

DEFAULT_IDLE_TIMEOUT_S = 600.0  # ~10 min
DEFAULT_BASE_REFRESH_S = 480.0  # ~8 min (refresh base image before remote ~10-15 min expiry)
DEFAULT_SPARE_REFRESH_S = 480.0  # ~8 min (refresh spare warm sandbox before idle expiry)
DEFAULT_PREWARM_CHECK_INTERVAL_S = 30.0
DEFAULT_PREWARM_RETRY_S = 15.0
DEFAULT_MAX_SANDBOXES = 8
DEFAULT_RUN_TIMEOUT_S = 30.0
MAX_TOTAL_FILES_BYTES = 2 * 1024 * 1024  # 2 MB cap per `sandbox.run` bundle
MAX_OUTPUT_BYTES = 65_536  # 64 KB cap on stdout and stderr

_SAFE_PATH_RE = re.compile(r"^[A-Za-z0-9._/-]+$")

# Agents discovered at runtime to reject `store=False` with HTTP 400 on Google's `v1beta` server;
# for these we omit `store=False` on create and delete ephemeral interactions via `interactions.delete`.
_AGENTS_REJECTING_STORE_FALSE: set[str] = set()

# Self-contained per-run runner template uploaded via `upload_file()` to `wd_jobs/job_<nonce>.py`:
# - Deletes itself immediately upon startup (`os.remove(__file__)`) so untrusted child processes
#   can never inspect `runner_nonce` or tamper with the runner.
# - Kills any lingering process groups (`os.killpg`) and `nobody` processes (`pkill -9 -u 65534` + `/proc` sweep)
#   BOTH before and after every run (not only on timeout).
# - Provisions a fresh read-only (`0444` in `0555`) `/tmp/_wd_sys_<nonce>/check_dom.mjs` per run and runs the
#   checker strictly by absolute path inside `/tmp/_wd_sys_<nonce>/` (never via a work-dir `.wonderdive` symlink).
# - Drops privileges to `65534:65534` (`nobody` via `setuid`/`setgid` or `unshare -U -p -f` user+PID namespace)
#   and fails closed (`exit_code=-1`) whenever privileges cannot be dropped.
# - Caps stdout/stderr at 64 KB and emits `__WD_RESULT_<runner_nonce>__:<json>`.
_RUNNER_TEMPLATE_PY = """\
import base64, json, os, posixpath, re, shutil, signal, subprocess, sys, time

try:
    os.remove(__file__)
except OSError:
    pass

JOB_B64 = "__JOB_B64_PLACEHOLDER__"
CHECK_DOM_B64 = "__CHECK_DOM_B64_PLACEHOLDER__"
MAX_OUT = 65536
PGID_TRACK_DIR = "/tmp/_wd_pgids"
BLOCKED_ENV_EXACT = {
    "NODE_OPTIONS",
    "PYTHONPATH",
    "PYTHONSTARTUP",
    "PYTHONHOME",
    "BASH_ENV",
    "ENV",
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "DYLD_INSERT_LIBRARIES",
}

def safe_relpath(p: str) -> str:
    raw = p.strip().replace("\\\\", "/")
    if not raw or raw.startswith("/"):
        raise ValueError(f"Unsafe path: {p!r}")
    for seg in raw.split("/"):
        if not seg or seg in (".", "..") or seg.startswith("."):
            raise ValueError(f"Forbidden path segment in {p!r}")
    norm = posixpath.normpath(raw)
    if norm in ("", ".") or norm == ".." or norm.startswith("../") or norm.startswith("."):
        raise ValueError(f"Path escapes workspace: {p!r}")
    return norm

def reap_untrusted_processes(active_pgid: int | None = None) -> None:
    my_pid = os.getpid()
    try:
        my_pgid = os.getpgrp()
    except OSError:
        my_pgid = my_pid

    if active_pgid is not None and active_pgid > 1 and active_pgid != my_pgid:
        try:
            os.killpg(active_pgid, signal.SIGKILL)
        except OSError:
            pass

    if os.path.isdir(PGID_TRACK_DIR) and not os.path.islink(PGID_TRACK_DIR):
        try:
            for entry in os.listdir(PGID_TRACK_DIR):
                fpath = os.path.join(PGID_TRACK_DIR, entry)
                if entry.isdigit():
                    old_pgid = int(entry)
                    if old_pgid > 1 and old_pgid != my_pgid:
                        try:
                            os.killpg(old_pgid, signal.SIGKILL)
                        except OSError:
                            pass
                try:
                    os.unlink(fpath)
                except OSError:
                    pass
        except OSError:
            pass

    try:
        subprocess.run(
            ["pkill", "-9", "-u", "65534"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=3,
        )
    except Exception:
        pass

    if os.path.isdir("/proc"):
        try:
            for pid_str in os.listdir("/proc"):
                if not pid_str.isdigit():
                    continue
                pid = int(pid_str)
                if pid <= 1 or pid == my_pid:
                    continue
                try:
                    with open(f"/proc/{pid}/status", "r", encoding="utf-8", errors="ignore") as sf:
                        status_txt = sf.read(4096)
                    is_nobody = False
                    for line in status_txt.splitlines():
                        if line.startswith("Uid:"):
                            uids = [int(x) for x in line.split()[1:] if x.isdigit()]
                            if 65534 in uids:
                                is_nobody = True
                            break
                    if is_nobody:
                        try:
                            pgid = os.getpgid(pid)
                            if pgid > 1 and pgid != my_pgid:
                                os.killpg(pgid, signal.SIGKILL)
                        except OSError:
                            pass
                        try:
                            os.kill(pid, signal.SIGKILL)
                        except OSError:
                            pass
                except OSError:
                    continue
        except OSError:
            pass

def detect_isolation_mode(probe_dir: str) -> str | None:
    if hasattr(os, "geteuid") and os.geteuid() == 0:
        probe = os.path.join(probe_dir, "_uid_probe")
        try:
            with open(probe, "wb") as f:
                f.write(b"1")
            os.chown(probe, 65534, 65534)
            os.remove(probe)
            r = subprocess.run(
                ["true"],
                user=65534,
                group=65534,
                stdin=subprocess.DEVNULL,
                capture_output=True,
                timeout=2,
            )
            if r.returncode == 0:
                return "uid_65534"
        except Exception:
            try:
                os.remove(probe)
            except OSError:
                pass

    unshare_bin = shutil.which("unshare")
    if unshare_bin:
        for flags, mode_name in (
            (["-U", "-p", "-f", "--mount-proc"], "unshare_mountproc"),
            (["-U", "-p", "-f"], "unshare_userpid"),
        ):
            try:
                r = subprocess.run(
                    [unshare_bin, *flags, "id", "-u"],
                    stdin=subprocess.DEVNULL,
                    capture_output=True,
                    text=True,
                    timeout=3,
                )
                if r.returncode == 0 and r.stdout.strip() == "65534":
                    return mode_name
            except Exception:
                continue
    return None

def force_rmtree(path: str) -> None:
    try:
        if os.path.islink(path):
            os.unlink(path)
            return
        if not os.path.exists(path):
            return
        os.chmod(path, 0o700)
        for root_d, dirs, fnames in os.walk(path, topdown=True, followlinks=False):
            for d in dirs:
                dp = os.path.join(root_d, d)
                if not os.path.islink(dp):
                    try:
                        os.chmod(dp, 0o700)
                    except OSError:
                        pass
            for fn in fnames:
                fp = os.path.join(root_d, fn)
                if not os.path.islink(fp):
                    try:
                        os.chmod(fp, 0o600)
                    except OSError:
                        pass
        shutil.rmtree(path, ignore_errors=True)
    except OSError:
        pass

def rewrite_legacy_checker_cmd(cmd: object, check_dom_path: str) -> object:
    if isinstance(cmd, list):
        return [
            check_dom_path if x in (".wonderdive/check_dom.mjs", "./.wonderdive/check_dom.mjs") else str(x)
            for x in cmd
        ]
    if isinstance(cmd, str):
        return re.sub(
            r"(?<!\\S)(?:\\./)?\\.wonderdive/check_dom\\.mjs(?!\\S)",
            check_dom_path,
            cmd,
        )
    return cmd

def emit(runner_nonce: str, stdout_b: bytes, stderr_b: bytes, code: int, timed_out: bool, exec_ms: int) -> None:
    out = {
        "nonce": runner_nonce,
        "stdout_b64": base64.b64encode((stdout_b or b"")[:MAX_OUT]).decode("ascii"),
        "stderr_b64": base64.b64encode((stderr_b or b"")[:MAX_OUT]).decode("ascii"),
        "exit_code": int(code),
        "timed_out": bool(timed_out),
        "exec_ms": int(exec_ms),
    }
    sys.stdout.write(f"__WD_RESULT_{runner_nonce}__:" + json.dumps(out, separators=(",", ":")) + "\\n")
    sys.stdout.flush()

def main() -> None:
    job = json.loads(base64.b64decode(JOB_B64).decode("utf-8"))
    runner_nonce = str(job["runner_nonce"])
    verdict_nonce = str(job["verdict_nonce"])
    verdict_slot = str(job.get("verdict_slot") or runner_nonce)
    sys_dir = f"/tmp/_wd_sys_{runner_nonce}"
    work_dir = f"/tmp/_wd_work_{runner_nonce}"
    verdict_dir = f"/tmp/_wd_verdict_{runner_nonce}"
    inner_verdict_dir = os.path.join(verdict_dir, verdict_slot)
    verdict_file = os.path.join(inner_verdict_dir, "verdict.json")
    proc_pgid: int | None = None

    try:
        # 1. Kill any leftover process groups and uid-65534 processes BEFORE provisioning per-run dirs
        reap_untrusted_processes()

        # Remove any legacy/tampered `.wonderdive` in workspace root; checker NEVER runs from workspace or symlink
        force_rmtree(".wonderdive")
        force_rmtree(sys_dir)
        force_rmtree(work_dir)
        force_rmtree(verdict_dir)

        try:
            os.makedirs(PGID_TRACK_DIR, mode=0o700, exist_ok=True)
            os.chmod(PGID_TRACK_DIR, 0o700)
        except OSError:
            pass

        os.makedirs(work_dir, mode=0o755, exist_ok=True)
        isolation_mode = detect_isolation_mode(work_dir)
        if isolation_mode is None:
            emit(
                runner_nonce,
                b"",
                b"Sandbox security error: unable to drop privileges to unprivileged user (65534).",
                -1,
                False,
                0,
            )
            return

        # 2. Freshly provision read-only per-run `/tmp/_wd_sys_<nonce>/check_dom.mjs` (never symlinked into work_dir)
        os.makedirs(sys_dir, mode=0o700, exist_ok=False)
        check_dom_bytes = base64.b64decode(CHECK_DOM_B64)
        check_dom_path = os.path.join(sys_dir, "check_dom.mjs")
        with open(check_dom_path, "wb") as f:
            f.write(check_dom_bytes)
        os.chmod(check_dom_path, 0o444)
        os.chmod(sys_dir, 0o555)

        readonly_workdir = bool(job.get("readonly_workdir"))
        for rel, b64 in (job.get("files_b64") or {}).items():
            target = os.path.join(work_dir, safe_relpath(rel))
            parent = os.path.dirname(target)
            if parent:
                os.makedirs(parent, exist_ok=True)
            with open(target, "wb") as fh:
                fh.write(base64.b64decode(b64))
            if readonly_workdir:
                os.chmod(target, 0o444)

        if readonly_workdir:
            for root_d, dirs, _ in os.walk(work_dir, topdown=False, followlinks=False):
                for d in dirs:
                    dp = os.path.join(root_d, d)
                    if not os.path.islink(dp):
                        os.chmod(dp, 0o555)
            os.chmod(work_dir, 0o555)
        elif isolation_mode == "uid_65534":
            os.chmod(work_dir, 0o755)
            for root_d, dirs, fnames in os.walk(work_dir, followlinks=False):
                if os.path.islink(root_d):
                    continue
                os.chown(root_d, 65534, 65534)
                for d in dirs:
                    dp = os.path.join(root_d, d)
                    if not os.path.islink(dp):
                        os.chown(dp, 65534, 65534)
                for fn in fnames:
                    fp = os.path.join(root_d, fn)
                    if not os.path.islink(fp):
                        os.chown(fp, 65534, 65534)
        else:
            os.chmod(work_dir, 0o755)

        raw_cmd = json.loads(base64.b64decode(job["cmd_b64"]).decode("utf-8"))
        cmd = rewrite_legacy_checker_cmd(raw_cmd, check_dom_path)
        cmd_text = cmd if isinstance(cmd, str) else " ".join(str(x) for x in cmd)
        expects_dom_verdict = bool(job.get("require_dom_verdict")) or ("check_dom.mjs" in cmd_text)
        if expects_dom_verdict:
            os.makedirs(verdict_dir, mode=0o711, exist_ok=False)
            os.chmod(verdict_dir, 0o711)
            os.makedirs(inner_verdict_dir, mode=0o700, exist_ok=False)
            os.chmod(inner_verdict_dir, 0o1733 if isolation_mode == "uid_65534" else 0o700)

        child_env = {
            k: v for k, v in os.environ.items()
            if not k.startswith("WD_")
            and not k.startswith("LD_")
            and k not in BLOCKED_ENV_EXACT
            and "API_KEY" not in k
            and "SECRET" not in k
            and "TOKEN" not in k
        }
        child_env["HOME"] = work_dir
        if expects_dom_verdict:
            child_env["WD_VERDICT_NONCE"] = verdict_nonce
            child_env["WD_VERDICT_FILE"] = verdict_file

        timeout_s = float(job.get("timeout", 30.0))
        base_argv = ["bash", "-c", cmd] if isinstance(cmd, str) else [str(x) for x in cmd]
        popen_kwargs = {
            "cwd": work_dir,
            "env": child_env,
            "stdin": subprocess.DEVNULL,
            "stdout": subprocess.PIPE,
            "stderr": subprocess.PIPE,
            "start_new_session": True,
        }
        if isolation_mode == "uid_65534":
            popen_kwargs["user"] = 65534
            popen_kwargs["group"] = 65534
            argv = base_argv
        else:
            unshare_bin = shutil.which("unshare") or "unshare"
            unshare_flags = (
                ["-U", "-p", "-f", "--mount-proc"]
                if isolation_mode == "unshare_mountproc"
                else ["-U", "-p", "-f"]
            )
            argv = [unshare_bin, *unshare_flags, *base_argv]

        t0 = time.perf_counter()
        timed_out = False
        proc = subprocess.Popen(argv, **popen_kwargs)
        proc_pgid = proc.pid
        try:
            with open(os.path.join(PGID_TRACK_DIR, str(proc_pgid)), "wb") as pf:
                pf.write(b"1")
        except OSError:
            pass

        try:
            stdout_b, stderr_b = proc.communicate(timeout=timeout_s)
            code = int(proc.returncode)
        except subprocess.TimeoutExpired:
            timed_out = True
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                proc.kill()
            stdout_b, stderr_b = proc.communicate()
            stderr_b = (stderr_b or b"") + f"\\nCommand timed out after {timeout_s:g}s.".encode("utf-8")
            code = 124
        finally:
            # 3. Always kill the child process group AND reap uid-65534 processes AFTER every run
            reap_untrusted_processes(proc_pgid)

        exec_ms = round((time.perf_counter() - t0) * 1000)

        if expects_dom_verdict:
            verdict_ok = False
            try:
                if os.path.isfile(verdict_file) and not os.path.islink(verdict_file):
                    with open(verdict_file, "rb") as vf:
                        vdata = json.loads(vf.read(8192).decode("utf-8"))
                    verdict_ok = bool(vdata.get("ok") is True and vdata.get("nonce") == verdict_nonce)
            except Exception:
                verdict_ok = False
            if not verdict_ok:
                if code == 0:
                    code = 1
                stderr_b = (stderr_b or b"") + b"\\nDOM animation check failed: missing or unverified checker verdict."

        emit(runner_nonce, stdout_b, stderr_b, code, timed_out, exec_ms)
    except Exception as exc:
        emit(runner_nonce, b"", f"Runner internal error: {type(exc).__name__}: {exc}".encode("utf-8"), -1, False, 0)
    finally:
        reap_untrusted_processes(proc_pgid)
        for d in (work_dir, verdict_dir, sys_dir):
            force_rmtree(d)

if __name__ == "__main__":
    main()
"""

# Hardened headless SVG/DOM animation verifier using Node's `node:vm` isolated V8 context:
# - Captures and immediately deletes `WD_VERDICT_NONCE` & `WD_VERDICT_FILE` from `process.env`
#   before reading or executing any animation code.
# - Executes the entire puppet API + animation code inside `vm.runInNewContext` with
#   `codeGeneration: { strings: false, wasm: false }`, `timeout: 2000`, and ZERO host objects
#   (blocking `process`, `fs`, `console`, `Function`/`eval` constructor escapes, and endless loops).
# - Writes a nonce-authenticated verdict JSON to `verdictFile` ONLY when frames run cleanly and mutate parts.
_HEADLESS_DOM_MJS = """\
import { readFileSync, writeFileSync } from "node:fs";
import vm from "node:vm";

const verdictNonce = process.env.WD_VERDICT_NONCE || "";
const verdictFile = process.env.WD_VERDICT_FILE || "";
delete process.env.WD_VERDICT_NONCE;
delete process.env.WD_VERDICT_FILE;

const [svgPath, codePath, framesArg] = process.argv.slice(2);
if (!svgPath || !codePath) {
  process.stderr.write("Usage: node /tmp/_wd_sys_<nonce>/check_dom.mjs <svgPath> <codePath> [frames]\\n");
  process.exit(2);
}

const svgText = readFileSync(svgPath, "utf8");
const codeText = readFileSync(codePath, "utf8");
const totalFrames = Math.max(10, Math.min(600, Number(framesArg || 90) || 90));

if (!/<svg[\\s>]/i.test(svgText)) {
  process.stderr.write("Input is not a valid <svg> document.\\n");
  process.exit(1);
}

const vbMatch = svgText.match(/viewBox=["']\\s*([\\d.+\\-eE]+)[\\s,]+([\\d.+\\-eE]+)[\\s,]+([\\d.+\\-eE]+)[\\s,]+([\\d.+\\-eE]+)/i);
const vb = vbMatch
  ? { x: +vbMatch[1], y: +vbMatch[2], width: +vbMatch[3], height: +vbMatch[4] }
  : { x: 0, y: 0, width: 1024, height: 1024 };

function estimateBox(chunk, fallbackVb) {
  const xs = [], ys = [];
  for (const m of chunk.matchAll(/<rect\\b([^>]*)/gi)) {
    const a = m[1];
    const rx = +(a.match(/\\bx=["']([\\d.+\\-eE]+)/i)?.[1] ?? NaN);
    const ry = +(a.match(/\\by=["']([\\d.+\\-eE]+)/i)?.[1] ?? NaN);
    const rw = +(a.match(/\\bwidth=["']([\\d.+\\-eE]+)/i)?.[1] ?? NaN);
    const rh = +(a.match(/\\bheight=["']([\\d.+\\-eE]+)/i)?.[1] ?? NaN);
    if ([rx, ry, rw, rh].every(Number.isFinite)) { xs.push(rx, rx + Math.max(1, rw)); ys.push(ry, ry + Math.max(1, rh)); }
  }
  for (const m of chunk.matchAll(/<circle\\b([^>]*)/gi)) {
    const a = m[1];
    const cx = +(a.match(/\\bcx=["']([\\d.+\\-eE]+)/i)?.[1] ?? NaN);
    const cy = +(a.match(/\\bcy=["']([\\d.+\\-eE]+)/i)?.[1] ?? NaN);
    const r = +(a.match(/\\br=["']([\\d.+\\-eE]+)/i)?.[1] ?? 4);
    if ([cx, cy, r].every(Number.isFinite)) { xs.push(cx - Math.abs(r), cx + Math.abs(r)); ys.push(cy - Math.abs(r), cy + Math.abs(r)); }
  }
  for (const m of chunk.matchAll(/<ellipse\\b([^>]*)/gi)) {
    const a = m[1];
    const cx = +(a.match(/\\bcx=["']([\\d.+\\-eE]+)/i)?.[1] ?? NaN);
    const cy = +(a.match(/\\bcy=["']([\\d.+\\-eE]+)/i)?.[1] ?? NaN);
    const rx = +(a.match(/\\brx=["']([\\d.+\\-eE]+)/i)?.[1] ?? 4);
    const ry = +(a.match(/\\bry=["']([\\d.+\\-eE]+)/i)?.[1] ?? 4);
    if ([cx, cy, rx, ry].every(Number.isFinite)) { xs.push(cx - Math.abs(rx), cx + Math.abs(rx)); ys.push(cy - Math.abs(ry), cy + Math.abs(ry)); }
  }
  for (const m of chunk.matchAll(/<(?:polygon|polyline)\\b[^>]*\\bpoints=["']([^"']+)["']/gi)) {
    const nums = [...m[1].matchAll(/[+\\-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:e[+\\-]?\\d+)?/gi)].map((x) => +x[0]);
    for (let i = 0; i + 1 < nums.length; i += 2) {
      if (Number.isFinite(nums[i]) && Number.isFinite(nums[i + 1])) { xs.push(nums[i]); ys.push(nums[i + 1]); }
    }
  }
  for (const m of chunk.slice(0, 24000).matchAll(/<path\\b[^>]*\\bd=["']([^"']+)["']/gi)) {
    const tokens = [...m[1].matchAll(/[MmLlHhVvCcSsQqTtAaZz]|[+\\-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:e[+\\-]?\\d+)?/g)].map((t) => t[0]);
    let cx = 0, cy = 0, sx = 0, sy = 0, cmd = "", idx = 0;
    const pushPt = (px, py) => { if (Number.isFinite(px) && Number.isFinite(py)) { xs.push(px); ys.push(py); } };
    while (idx < tokens.length) {
      if (/^[A-Za-z]$/.test(tokens[idx])) { cmd = tokens[idx++]; }
      if (!cmd) { idx++; continue; }
      if (cmd === "Z" || cmd === "z") { cx = sx; cy = sy; cmd = ""; continue; }
      const rel = cmd === cmd.toLowerCase();
      const up = cmd.toUpperCase();
      const readN = () => (idx < tokens.length && !/^[A-Za-z]$/.test(tokens[idx]) ? +tokens[idx++] : NaN);
      if (up === "M" || up === "L" || up === "T") {
        const dx = readN(), dy = readN(); if (!Number.isFinite(dx) || !Number.isFinite(dy)) break;
        cx = rel ? cx + dx : dx; cy = rel ? cy + dy : dy;
        if (up === "M") { sx = cx; sy = cy; cmd = rel ? "l" : "L"; }
        pushPt(cx, cy);
      } else if (up === "H") {
        const dx = readN(); if (!Number.isFinite(dx)) break; cx = rel ? cx + dx : dx; pushPt(cx, cy);
      } else if (up === "V") {
        const dy = readN(); if (!Number.isFinite(dy)) break; cy = rel ? cy + dy : dy; pushPt(cx, cy);
      } else if (up === "C") {
        const x1 = readN(), y1 = readN(), x2 = readN(), y2 = readN(), x = readN(), y = readN();
        if (!Number.isFinite(x) || !Number.isFinite(y)) break;
        pushPt(rel ? cx + x1 : x1, rel ? cy + y1 : y1); pushPt(rel ? cx + x2 : x2, rel ? cy + y2 : y2);
        cx = rel ? cx + x : x; cy = rel ? cy + y : y; pushPt(cx, cy);
      } else if (up === "S" || up === "Q") {
        const x1 = readN(), y1 = readN(), x = readN(), y = readN();
        if (!Number.isFinite(x) || !Number.isFinite(y)) break;
        pushPt(rel ? cx + x1 : x1, rel ? cy + y1 : y1); cx = rel ? cx + x : x; cy = rel ? cy + y : y; pushPt(cx, cy);
      } else if (up === "A") {
        const _rx = readN(), _ry = readN(), _rot = readN(), _la = readN(), _sw = readN(), x = readN(), y = readN();
        if (!Number.isFinite(x) || !Number.isFinite(y)) break;
        cx = rel ? cx + x : x; cy = rel ? cy + y : y; pushPt(cx, cy);
      } else { idx++; }
    }
  }
  if (xs.length && ys.length) {
    const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
    return { x: minX, y: minY, width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) };
  }
  return { x: fallbackVb.x + fallbackVb.width * 0.25, y: fallbackVb.y + fallbackVb.height * 0.25, width: Math.max(1, fallbackVb.width * 0.5), height: Math.max(1, fallbackVb.height * 0.5) };
}

const compRe = /<g\\b([^>]*)\\bid=["']component-(\\d+)["']([^>]*)>([\\s\\S]*?)(?=<g\\b[^>]*\\bid=["']component-\\d+["']|<g\\b[^>]*\\bdata-labels=|<\\/svg>)/gi;
const rawParts = [];
for (const m of svgText.matchAll(compRe)) {
  const attrs = (m[1] || "") + " " + (m[3] || "");
  const id = Number(m[2]);
  const bodyChunk = m[4] || "";
  const attrName = (attrs.match(/\\bdata-(?:part|label)=["']([^"']+)["']/i)?.[1] || "").trim();
  const comment = (bodyChunk.match(/<!--([\\s\\S]*?)-->/) || [null, ""])[1].trim().slice(0, 80);
  const name = (attrName || comment || ("part-" + id)).slice(0, 60);
  const part_key = (attrName || name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || ("part-" + id);
  const box = estimateBox(bodyChunk, vb);
  rawParts.push({ id, name, part_key, box, cx: box.x + box.width / 2, cy: box.y + box.height / 2 });
}

const vmBootstrap = `
"use strict";
delete globalThis.console;
const vb = ${JSON.stringify(vb)};
const rawParts = ${JSON.stringify(rawParts)};
const totalFrames = ${JSON.stringify(totalFrames)};

const makeEl = () => ({ attrs: Object.create(null), style: Object.create(null), setAttribute(k, v) { this.attrs[k] = String(v); } });
const parts = rawParts.map((p) => ({ ...p, el: makeEl() }));
const root = { id: 0, name: "all", part_key: "all", el: makeEl(), box: vb, cx: vb.x + vb.width / 2, cy: vb.y + vb.height / 2 };
const biggest = parts.reduce((best, p) => (!best || p.box.width * p.box.height > best.box.width * best.box.height ? p : best), null);
const body = biggest ? { cx: biggest.cx, cy: biggest.cy } : { cx: root.cx, cy: root.cy };
const loops = [];
let mutations = 0;

const list = (t) => (Array.isArray(t) ? t.flatMap(list) : t && t.parts ? list(t.parts) : t ? [t] : []);
function set(target, o = {}) {
  for (const p of list(target)) {
    if (!p || !p.el) continue;
    const [px, py] = o.about ?? [p.cx, p.cy];
    const sx = o.scaleX ?? o.scale ?? 1, sy = o.scaleY ?? o.scale ?? 1;
    const op = o.opacity ?? 1;
    for (const v of [o.x || 0, o.y || 0, o.rotate || 0, px, py, sx, sy, op]) {
      if (!Number.isFinite(+v)) throw new Error("Non-finite transform value in api.set");
    }
    p.el.setAttribute("transform", "translate(" + (+o.x || 0) + " " + (+o.y || 0) + ")");
    if (o.opacity !== undefined) p.el.style.opacity = String(Math.max(0, Math.min(1, +op)));
    mutations++;
  }
}
const clusters = (ps) => {
  const out = [];
  const sorted = [...list(ps)].filter((p) => p && p.box).sort((a, b) => b.box.width * b.box.height - a.box.width * a.box.height);
  for (const p of sorted) {
    const c = out.find((item) => Math.hypot(item.cx - p.cx, item.cy - p.cy) < item.r * 0.55);
    if (c) c.parts.push(p);
    else out.push({ parts: [p], cx: p.cx, cy: p.cy, r: Math.max(p.box.width, p.box.height) / 2 });
  }
  return out.sort((a, b) => a.cx - b.cx);
};
const pivot = (p, to = body) => [Math.max(p.box.x, Math.min(to.cx, p.box.x + p.box.width)), Math.max(p.box.y, Math.min(to.cy, p.box.y + p.box.height))];
const byName = (text) => {
  const needle = String(text).toLowerCase();
  return parts.filter((p) => p.name.toLowerCase().includes(needle) || (p.part_key && p.part_key.toLowerCase().includes(needle)));
};
const wrap = (v, min, max) => { const span = max - min || 1; return ((((v - min) % span) + span) % span) + min; };

const api = Object.freeze({
  root, body, x: vb.x, y: vb.y, width: vb.width, height: vb.height,
  set, clusters, pivot, byName, wrap,
  loop: (fn) => { if (typeof fn === "function") loops.push(fn); },
  wave: (t, period = 1) => Math.sin((t / (period || 1)) * Math.PI * 2),
  ease: Object.freeze({ inOut: (u) => (u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2), out: (u) => 1 - Math.pow(1 - u, 3) }),
});

(function (svg, parts, api) {
${codeText}
})(Object.freeze({ viewBox: vb }), parts, api);

if (!loops.length) {
  throw new Error("Animation never called api.loop.");
}
for (let i = 0; i < totalFrames; i++) {
  const t = i / 60;
  for (const step of loops) step(t, 1 / 60);
}
if (mutations === 0) {
  throw new Error("Animation ran frames without mutating any part via api.set.");
}
JSON.stringify({ ok: true, parts: parts.length, frames: totalFrames, mutations });
`;

let summary;
try {
  const rawOut = vm.runInNewContext(vmBootstrap, undefined, {
    codeGeneration: { strings: false, wasm: false },
    timeout: 2000,
  });
  summary = JSON.parse(String(rawOut));
} catch (err) {
  process.stderr.write(String(err && err.message ? err.message : err) + "\\n");
  process.exit(1);
}

if (!summary || summary.ok !== true) {
  process.stderr.write("Animation verification did not produce a valid summary.\\n");
  process.exit(1);
}

if (verdictFile) {
  writeFileSync(verdictFile, JSON.stringify({ ...summary, nonce: verdictNonce }), { mode: 0o600 });
}
process.stdout.write(JSON.stringify(summary) + "\\n");
"""


def clean_env_id(environment_id: str) -> str:
    raw = str(environment_id or "").strip()
    if raw.startswith("environments/"):
        raw = raw[len("environments/") :]
    if not raw or not re.match(r"^[A-Za-z0-9_\-]+$", raw):
        raise GeminiError("invalid_request", "Sandbox environment_id must be a valid non-empty ID.", status=400)
    return raw


def _validate_rel_path(path: str) -> str:
    """Validate relative sandbox file paths: strict allow-list, no traversal, no hidden `.` segments."""
    if not isinstance(path, str) or not path.strip():
        raise GeminiError("invalid_request", "Sandbox file path must be a non-empty relative path.", status=400)
    raw = path.strip()
    if len(raw) > 256:
        raise GeminiError("invalid_request", "Sandbox file path exceeds 256 characters.", status=400)
    if "\\" in raw or raw.startswith("/"):
        raise GeminiError("invalid_request", f"Sandbox file path must be relative, got {path!r}.", status=400)
    if not _SAFE_PATH_RE.match(raw):
        raise GeminiError(
            "invalid_request",
            f"Sandbox file path contains disallowed characters (allowed: A-Z, a-z, 0-9, ., _, -, /): {path!r}.",
            status=400,
        )
    segments = raw.split("/")
    for seg in segments:
        if not seg or seg in (".", "..") or seg.startswith("."):
            raise GeminiError(
                "invalid_request",
                f"Sandbox file path must not contain empty, traversal, or dot-prefixed segments: {path!r}.",
                status=400,
            )
    norm = posixpath.normpath(raw)
    if norm in ("", ".") or norm == ".." or norm.startswith("../") or norm.startswith("."):
        raise GeminiError("invalid_request", f"Sandbox file path escapes workspace: {path!r}.", status=400)
    return norm


def _heredoc(dest_path: str, text: str) -> str:
    """Build a single-quoted bash heredoc with `shlex.quote(dest_path)` guaranteed not to collide with `text`."""
    while True:
        marker = f"EOF_WD_{secrets.token_hex(8).upper()}"
        if marker not in text:
            break
    body = text if text.endswith("\n") else text + "\n"
    return f"cat << '{marker}' > {shlex.quote(dest_path)}\n{body}{marker}"


# ── Result models ────────────────────────────────────────────────────────────────────────────────────────────
@dataclass(frozen=True)
class SandboxEnvironment(_DictAccessMixin):
    id: str
    status: str | None
    ms: int
    timings: dict[str, Any] = field(default_factory=dict)

    def __repr__(self) -> str:
        return f"SandboxEnvironment(id={self.id!r}, status={self.status!r}, ms={self.ms})"


@dataclass(frozen=True)
class SandboxAgentResult(_DictAccessMixin):
    id: str | None
    status: str | None
    agent: str
    environment_id: str | None
    text: str
    steps: list[Any]
    ms: int
    timings: dict[str, Any] = field(default_factory=dict)
    usage: Any = None

    @property
    def environmentId(self) -> str | None:  # noqa: N802 - JS parity alias
        return self.environment_id

    def __repr__(self) -> str:
        return (
            f"SandboxAgentResult(agent={self.agent!r}, status={self.status!r}, "
            f"environment_id={self.environment_id!r}, ms={self.ms})"
        )


@dataclass(frozen=True)
class CodeExecutionResult(_DictAccessMixin):
    id: str | None
    model: str
    text: str
    steps: list[Any]
    ms: int
    timings: dict[str, Any] = field(default_factory=dict)
    usage: Any = None

    def __repr__(self) -> str:
        return f"CodeExecutionResult(model={self.model!r}, ms={self.ms})"


@dataclass(frozen=True)
class SandboxRunResult(_DictAccessMixin):
    stdout: str
    stderr: str
    exit_code: int
    ms: int
    exec_ms: int = 0
    timed_out: bool = False
    lesson_id: str | None = None
    environment_id: str | None = None
    timing: dict[str, Any] = field(default_factory=dict)
    timings: dict[str, Any] = field(default_factory=dict)

    @property
    def exit(self) -> int:
        return self.exit_code

    def __repr__(self) -> str:
        return (
            f"SandboxRunResult(exit_code={self.exit_code}, ms={self.ms}, exec_ms={self.exec_ms}, "
            f"stdout_len={len(self.stdout)}, stderr_len={len(self.stderr)})"
        )


@dataclass(frozen=True)
class SandboxLease(_DictAccessMixin):
    lesson_id: str
    environment_id: str
    reused: bool
    ms: int
    timings: dict[str, Any] = field(default_factory=dict)
    _pool: "SandboxPool | None" = field(default=None, repr=False, compare=False)

    @property
    def id(self) -> str:
        return self.environment_id

    async def run(
        self,
        files: Mapping[str, str | bytes] | None = None,
        cmd: str | Sequence[str] = "",
        timeout: float = DEFAULT_RUN_TIMEOUT_S,
    ) -> SandboxRunResult:
        pool = self._pool or get_pool()
        return await pool.run(self.lesson_id, files=files, cmd=cmd, timeout=timeout)

    async def release(self) -> dict[str, Any]:
        pool = self._pool or get_pool()
        return await pool.release(self.lesson_id)

    async def __aenter__(self) -> "SandboxLease":
        return self

    async def __aexit__(self, *exc: Any) -> None:
        await self.release()


# ── Low-level v1beta Sandbox & Code Execution API (port of `labs/gemini-node/sandbox.mjs`) ───────────────────
async def create(
    config: Mapping[str, Any] | None = None,
    *,
    from_environment: str | None = None,
    timeout_s: float = DEFAULT_ROLE_TIMEOUT_S,
    retry_delay_s: float = DEFAULT_RETRY_DELAY_S,
    client: genai.Client | None = None,
) -> SandboxEnvironment:
    """Create a standalone Google-hosted Linux sandbox environment (`v1beta`)."""
    sdk_client = client or get_client(api_version="v1beta", timeout_ms=max(int(timeout_s * 1000), 1000))
    kwargs: dict[str, Any] = dict(config or {})
    kwargs["api_version"] = "v1beta"
    kwargs["timeout"] = timeout_s
    if from_environment:
        kwargs["from_environment"] = clean_env_id(from_environment)

    env, timings = await call_with_retry(
        "sandbox.create",
        lambda: sdk_client.aio.environments.create(**kwargs),
        timeout_s=timeout_s,
        max_retries=1,
        retry_delay_s=retry_delay_s,
    )
    return SandboxEnvironment(
        id=clean_env_id(env.id),
        status=getattr(env, "status", None),
        ms=timings["total_ms"],
        timings=timings,
    )


async def list_sandboxes(
    *,
    timeout_s: float = 30.0,
    retry_delay_s: float = DEFAULT_RETRY_DELAY_S,
    client: genai.Client | None = None,
) -> list[Any]:
    """List active remote sandbox environments on this API key (`v1beta`)."""
    sdk_client = client or get_client(api_version="v1beta", timeout_ms=max(int(timeout_s * 1000), 1000))
    res, _ = await call_with_retry(
        "sandbox.list",
        lambda: sdk_client.aio.environments.list(api_version="v1beta", timeout=timeout_s),
        timeout_s=timeout_s,
        max_retries=1,
        retry_delay_s=retry_delay_s,
    )
    return list(getattr(res, "environments", None) or [])


async def get(
    environment_id: str,
    *,
    timeout_s: float = 30.0,
    retry_delay_s: float = DEFAULT_RETRY_DELAY_S,
    client: genai.Client | None = None,
) -> Any:
    """Get metadata/status of one remote sandbox environment (`v1beta`)."""
    env_id = clean_env_id(environment_id)
    sdk_client = client or get_client(api_version="v1beta", timeout_ms=max(int(timeout_s * 1000), 1000))
    res, _ = await call_with_retry(
        "sandbox.get",
        lambda: sdk_client.aio.environments.get(env_id, api_version="v1beta", timeout=timeout_s),
        timeout_s=timeout_s,
        max_retries=1,
        retry_delay_s=retry_delay_s,
    )
    return res


async def delete(
    environment_id: str,
    *,
    timeout_s: float = 30.0,
    retry_delay_s: float = DEFAULT_RETRY_DELAY_S,
    client: genai.Client | None = None,
) -> dict[str, Any]:
    """Delete a remote sandbox environment (`v1beta`)."""
    env_id = clean_env_id(environment_id)
    sdk_client = client or get_client(api_version="v1beta", timeout_ms=max(int(timeout_s * 1000), 1000))
    await call_with_retry(
        "sandbox.delete",
        lambda: sdk_client.aio.environments.delete(env_id, api_version="v1beta", timeout=timeout_s),
        timeout_s=timeout_s,
        max_retries=1,
        retry_delay_s=retry_delay_s,
    )
    return {"deleted": True, "id": env_id}


async def upload_file(
    environment_id: str,
    path: str,
    content: str | bytes,
    *,
    mime_type: str | None = None,
    overwrite: bool = True,
    timeout_s: float = 60.0,
    retry_delay_s: float = DEFAULT_RETRY_DELAY_S,
    client: genai.Client | None = None,
) -> Any:
    """Upload a single file into an environment workspace (`v1beta`)."""
    env_id = clean_env_id(environment_id)
    rel_path = _validate_rel_path(path)
    raw = content.encode("utf-8") if isinstance(content, str) else bytes(content)
    sdk_client = client or get_client(api_version="v1beta", timeout_ms=max(int(timeout_s * 1000), 1000))
    res, _ = await call_with_retry(
        "sandbox.upload_file",
        lambda: sdk_client.aio.environments.files.upload(
            environment=env_id,
            path=rel_path,
            file=raw,
            mime_type=mime_type,
            overwrite=overwrite,
            http_options={"api_version": "v1beta"},
        ),
        timeout_s=timeout_s,
        max_retries=1,
        retry_delay_s=retry_delay_s,
    )
    return res


async def run_sandbox_agent(
    input: Any,  # noqa: A002 - parity with `labs/gemini-node/sandbox.mjs`
    *,
    agent: str | None = None,
    environment: str = "remote",
    previous_interaction_id: str | None = None,
    agent_model: str | None = None,
    max_total_tokens: int | None = None,
    cleanup: bool = False,
    ephemeral_interaction: bool = False,
    max_input_chars: int = MAX_UNTRUSTED_CHARS,
    timeout_s: float = DEFAULT_MEDIA_TIMEOUT_S,
    retry_delay_s: float = DEFAULT_RETRY_DELAY_S,
    client: genai.Client | None = None,
) -> SandboxAgentResult:
    """Run a task inside a Google-hosted Linux sandbox via the Antigravity Managed Agent (`v1beta`).

    - Sends `store=get_store()` (`False` by default). If a remote agent rejects `store=False` with HTTP 400
      on the live API, automatically retries once without `store` and deletes ephemeral interactions via
      `interactions.delete` so zero interaction state persists on Google's servers.
    - Uses `max_retries=0` so side-effectful container executions are never re-run silently.
    """
    if input is None or (isinstance(input, str) and not input.strip()):
        raise GeminiError("invalid_request", "run_sandbox_agent() requires a non-empty input prompt.", status=400)

    resolved_agent = agent or MODELS["sandbox_agent"]
    if isinstance(input, str):
        if max_input_chars >= 0 and len(input) > max_input_chars:
            raise GeminiError(
                "request_too_large",
                f"Sandbox agent input length ({len(input)}) exceeds cap ({max_input_chars}).",
                status=413,
            )
        serialized = strip_control_chars(input, max_chars=max_input_chars)
    else:
        raw_json = json.dumps(input, ensure_ascii=False)
        if max_input_chars >= 0 and len(raw_json) > max_input_chars:
            raise GeminiError(
                "request_too_large",
                f"Sandbox agent JSON input length ({len(raw_json)}) exceeds cap ({max_input_chars}).",
                status=413,
            )
        serialized = strip_control_chars(raw_json, max_chars=max_input_chars)

    env_arg = "remote" if environment == "remote" else clean_env_id(environment)
    store_pref = get_store()

    params: dict[str, Any] = {
        "api_version": "v1beta",
        "agent": resolved_agent,
        "input": serialized,
        "environment": env_arg,
        "timeout": timeout_s,
    }
    used_omit_store_fallback = False
    if store_pref or resolved_agent not in _AGENTS_REJECTING_STORE_FALSE:
        params["store"] = store_pref
    else:
        used_omit_store_fallback = True

    if previous_interaction_id:
        params["previous_interaction_id"] = previous_interaction_id
    if agent_model or max_total_tokens:
        agent_cfg: dict[str, Any] = {"type": "antigravity"}
        if agent_model:
            agent_cfg["model"] = agent_model
        if max_total_tokens:
            agent_cfg["max_total_tokens"] = str(max_total_tokens)
        params["agent_config"] = agent_cfg

    sdk_client = client or get_client(api_version="v1beta", timeout_ms=max(int(timeout_s * 1000), 1000))
    try:
        interaction, timings = await call_with_retry(
            "sandbox.agent",
            lambda: sdk_client.aio.interactions.create(**params),
            timeout_s=timeout_s,
            max_retries=0,
            retry_delay_s=retry_delay_s,
        )
    except GeminiError as exc:
        if (
            exc.status == 400
            and not store_pref
            and "store" in params
            and "store" in exc.message.lower()
        ):
            _AGENTS_REJECTING_STORE_FALSE.add(resolved_agent)
            used_omit_store_fallback = True
            retry_params = {k: v for k, v in params.items() if k != "store"}
            interaction, timings = await call_with_retry(
                "sandbox.agent",
                lambda: sdk_client.aio.interactions.create(**retry_params),
                timeout_s=timeout_s,
                max_retries=0,
                retry_delay_s=retry_delay_s,
            )
        else:
            raise

    interaction_id = getattr(interaction, "id", None)
    raw_env_id = getattr(interaction, "environment_id", None)
    resolved_env_id = clean_env_id(raw_env_id) if raw_env_id else (None if env_arg == "remote" else env_arg)

    if used_omit_store_fallback and not store_pref and (cleanup or ephemeral_interaction) and interaction_id:
        try:
            await sdk_client.aio.interactions.delete(interaction_id, api_version="v1beta")
        except Exception as exc:  # noqa: BLE001
            logger.warning(
                "sandbox.agent ephemeral interaction delete failed for id=%s (%s: %s)",
                safe_log(interaction_id),
                type(exc).__name__,
                safe_log(redact_secrets(str(exc)), max_len=200),
            )

    if cleanup and resolved_env_id:
        try:
            await delete(resolved_env_id, client=sdk_client)
        except Exception as exc:  # noqa: BLE001
            logger.warning(
                "sandbox.agent environment delete failed for env=%s (%s: %s)",
                safe_log(resolved_env_id),
                type(exc).__name__,
                safe_log(redact_secrets(str(exc)), max_len=200),
            )

    return SandboxAgentResult(
        id=interaction_id,
        status=getattr(interaction, "status", None),
        agent=resolved_agent,
        environment_id=None if cleanup else resolved_env_id,
        text=strip_control_chars(getattr(interaction, "output_text", None) or "", max_chars=MAX_OUTPUT_BYTES),
        steps=list(getattr(interaction, "steps", None) or []),
        ms=timings["total_ms"],
        timings=timings,
        usage=getattr(interaction, "usage", None),
    )


async def run_code(
    input: Any,  # noqa: A002 - parity with `labs/gemini-node/sandbox.mjs`
    *,
    model: str | None = None,
    timeout_s: float = DEFAULT_ROLE_TIMEOUT_S,
    retry_delay_s: float = DEFAULT_RETRY_DELAY_S,
    client: genai.Client | None = None,
) -> CodeExecutionResult:
    """Run fast inline Python code execution inside a Gemini 4 model (`tools=[{'type': 'code_execution'}]`)."""
    if input is None or (isinstance(input, str) and not input.strip()):
        raise GeminiError("invalid_request", "run_code() requires a non-empty input prompt.", status=400)

    resolved_model = model or MODELS["live"]
    serialized = strip_control_chars(input) if isinstance(input, str) else json.dumps(input, ensure_ascii=False)
    sdk_client = client or get_client(timeout_ms=max(int(timeout_s * 1000), 1000))

    interaction, timings = await call_with_retry(
        "sandbox.code_execution",
        lambda: sdk_client.aio.interactions.create(
            model=resolved_model,
            input=serialized,
            tools=[{"type": "code_execution"}],
            store=get_store(),
            timeout=timeout_s,
        ),
        timeout_s=timeout_s,
        max_retries=1,
        retry_delay_s=retry_delay_s,
    )
    return CodeExecutionResult(
        id=getattr(interaction, "id", None),
        model=resolved_model,
        text=strip_control_chars(getattr(interaction, "output_text", None) or "", max_chars=MAX_OUTPUT_BYTES),
        steps=list(getattr(interaction, "steps", None) or []),
        ms=timings["total_ms"],
        timings=timings,
        usage=getattr(interaction, "usage", None),
    )


# ── Fail-closed output parsing from Antigravity Managed-Agent steps ──────────────────────────────────────────
def _parse_execution_output(
    agent_res: SandboxAgentResult,
    *,
    expected_nonce: str,
) -> tuple[str, str, int, bool, int]:
    """Extract `(stdout, stderr, exit_code, timed_out, exec_ms)` strictly from `CodeExecutionResultStep`.

    Security invariants:
    - `agent_res.text` is completely ignored (never trusted for markers, stdout, or exit codes).
    - Only `code_execution_result` steps containing `__WD_RESULT_<expected_nonce>__:<json>` with matching
      `nonce == expected_nonce` are accepted.
    - Missing, truncated, or forged markers fail closed with `exit_code = -1`.
    - `stdout` and `stderr` are control-char stripped and capped at 64 KB (`MAX_OUTPUT_BYTES`).
    """
    sentinel = f"__WD_RESULT_{expected_nonce}__:"

    for step in reversed(agent_res.steps):
        step_type = getattr(step, "type", None)
        res_text = getattr(step, "result", None)
        if isinstance(step, Mapping):
            step_type = step.get("type", step_type)
            res_text = step.get("result", res_text)
        if step_type != "code_execution_result" or not isinstance(res_text, str):
            continue

        # Search lines from bottom up so child stdout cannot shadow the runner's final sentinel line
        for raw_line in reversed(res_text.splitlines()):
            idx = raw_line.find(sentinel)
            if idx < 0:
                continue
            payload_txt = raw_line[idx + len(sentinel) :].strip()
            try:
                parsed = json.loads(payload_txt)
                if not isinstance(parsed, Mapping) or parsed.get("nonce") != expected_nonce:
                    continue
                if "exit_code" not in parsed or not isinstance(parsed["exit_code"], int):
                    continue
                stdout_raw = base64.b64decode(str(parsed.get("stdout_b64", "")), validate=True).decode(
                    "utf-8", errors="replace"
                )
                stderr_raw = base64.b64decode(str(parsed.get("stderr_b64", "")), validate=True).decode(
                    "utf-8", errors="replace"
                )
                clean_stdout = strip_control_chars(stdout_raw, max_chars=MAX_OUTPUT_BYTES)
                clean_stderr = strip_control_chars(stderr_raw, max_chars=MAX_OUTPUT_BYTES)
                exit_code = int(parsed["exit_code"])
                timed_out = bool(parsed.get("timed_out", False))
                exec_ms = max(0, int(parsed.get("exec_ms", 0)))
                return clean_stdout, clean_stderr, exit_code, timed_out, exec_ms
            except (ValueError, TypeError, KeyError):
                continue

    return (
        "",
        "Sandbox execution failed: missing or invalid runner result marker.",
        -1,
        False,
        0,
    )


# ── Warm Sandbox Pool per lesson ─────────────────────────────────────────────────────────────────────────────
@dataclass
class _PoolEntry:
    lesson_id: str
    environment_id: str
    created_at: float
    last_used_at: float
    creating: bool = False
    active_runs: int = 0
    cold_start_ms: int = 0
    fork_ms: int = 0


@dataclass
class _SpareEntry:
    environment_id: str
    base_environment_id: str | None
    created_at: float
    fork_ms: int


_LIVE_POOLS: "weakref.WeakSet[SandboxPool]" = weakref.WeakSet()


def format_warm_start_error(exc: BaseException, elapsed_s: float) -> str:
    """Format warm-start exceptions with class name and duration (e.g. `TimeoutError after 30.0s`)."""
    head = f"{type(exc).__name__} after {max(0.0, float(elapsed_s)):.1f}s"
    detail = redact_secrets(str(exc).strip())[:300]
    return f"{head}: {detail}" if detail else head


def _parse_iso_age_s(iso_ts: str | None) -> float | None:
    if not iso_ts or not isinstance(iso_ts, str):
        return None
    try:
        normalized = iso_ts.replace("Z", "+00:00")
        created_dt = dt.datetime.fromisoformat(normalized)
        if created_dt.tzinfo is None:
            created_dt = created_dt.replace(tzinfo=dt.timezone.utc)
        return (dt.datetime.now(dt.timezone.utc) - created_dt).total_seconds()
    except ValueError:
        return None


_CHECK_DOM_ABS_TOKEN = "__WD_CHECK_DOM_ABS__"


def _sanitize_worker_id(raw: str | None) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9_\-]", "_", (raw or "").strip())[:64]
    return cleaned or f"w-{secrets.token_hex(8)}"


def resolve_worker_id(raw: str | None = None) -> str:
    """Resolve a stable per-instance `GEMINI_SANDBOX_WORKER_ID` for orphan cleanup (FastAPI Cloud safe)."""
    if raw is not None and raw.strip():
        return _sanitize_worker_id(raw)
    env_val = (os.environ.get("GEMINI_SANDBOX_WORKER_ID") or "").strip()
    if env_val:
        return _sanitize_worker_id(env_val)

    # Derive a deterministic per-instance identifier without exposing raw hostnames in remote filenames.
    instance_parts: list[str] = []
    for env_key in (
        "FASTAPI_CLOUD_INSTANCE_ID",
        "FLY_MACHINE_ID",
        "RENDER_INSTANCE_ID",
        "K_REVISION",
        "HOSTNAME",
    ):
        val = (os.environ.get(env_key) or "").strip()
        if val:
            instance_parts.append(f"{env_key}={val}")
    if not instance_parts:
        with contextlib.suppress(Exception):
            instance_parts.append(f"host={socket.gethostname()}")
    with contextlib.suppress(Exception):
        if hasattr(os, "getuid"):
            instance_parts.append(f"uid={os.getuid()}")

    seed = "|".join(instance_parts) or "wonderdive-default-instance"
    digest = hashlib.sha256(seed.encode("utf-8")).hexdigest()[:12]
    return f"w-inst-{digest}"


def _worker_registry_file(worker_id: str) -> Path:
    return Path(tempfile.gettempdir()) / f"wonderdive-sandbox-owner-{worker_id}.json"


def _load_worker_registry(worker_id: str) -> set[str]:
    path = _worker_registry_file(worker_id)
    try:
        if not path.is_file() or path.is_symlink():
            return set()
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, Mapping) and data.get("worker_id") == worker_id and isinstance(data.get("env_ids"), list):
            return {clean_env_id(str(x)) for x in data["env_ids"] if x}
    except Exception:  # noqa: BLE001
        return set()
    return set()


def _save_worker_registry(worker_id: str, env_ids: set[str]) -> None:
    path = _worker_registry_file(worker_id)
    try:
        if not env_ids:
            if path.exists() and not path.is_symlink():
                path.unlink(missing_ok=True)
            return
        tmp = path.with_suffix(f".tmp.{secrets.token_hex(4)}")
        payload = json.dumps({"worker_id": worker_id, "env_ids": sorted(env_ids)}, separators=(",", ":"))
        fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            os.write(fd, payload.encode("utf-8"))
        finally:
            os.close(fd)
        os.replace(str(tmp), str(path))
    except OSError:
        pass


class SandboxPool:
    """Manages one warm Google DeepMind Managed-Agent sandbox per `lesson_id` with pre-warmed base + spare."""

    def __init__(
        self,
        *,
        max_sandboxes: int | None = None,
        idle_timeout_s: float | None = None,
        base_refresh_s: float | None = None,
        spare_refresh_s: float | None = None,
        prewarm_check_interval_s: float | None = None,
        prewarm_retry_s: float | None = None,
        keep_spare: bool | None = None,
        prepare_image: bool | None = None,
        startup_cleanup: bool | None = None,
        worker_id: str | None = None,
        sweep_interval_s: float | None = None,
        client: genai.Client | None = None,
        clock: Callable[[], float] = time.monotonic,
        retry_delay_s: float = DEFAULT_RETRY_DELAY_S,
    ) -> None:
        self._max_sandboxes = (
            max_sandboxes
            if max_sandboxes is not None
            else max(1, int(os.environ.get("GEMINI_SANDBOX_MAX_POOL") or DEFAULT_MAX_SANDBOXES))
        )
        self._idle_timeout_s = (
            idle_timeout_s
            if idle_timeout_s is not None
            else float(os.environ.get("GEMINI_SANDBOX_IDLE_TIMEOUT_S") or DEFAULT_IDLE_TIMEOUT_S)
        )
        default_refresh = min(max(self._idle_timeout_s * 0.8, 1.0), DEFAULT_BASE_REFRESH_S)
        self._base_refresh_s = (
            float(base_refresh_s)
            if base_refresh_s is not None
            else float(os.environ.get("GEMINI_SANDBOX_BASE_REFRESH_S") or default_refresh)
        )
        self._spare_refresh_s = (
            float(spare_refresh_s)
            if spare_refresh_s is not None
            else float(os.environ.get("GEMINI_SANDBOX_SPARE_REFRESH_S") or min(default_refresh, DEFAULT_SPARE_REFRESH_S))
        )
        self._prewarm_check_interval_s = (
            float(prewarm_check_interval_s)
            if prewarm_check_interval_s is not None
            else float(os.environ.get("GEMINI_SANDBOX_PREWARM_INTERVAL_S") or DEFAULT_PREWARM_CHECK_INTERVAL_S)
        )
        self._prewarm_retry_s = (
            float(prewarm_retry_s)
            if prewarm_retry_s is not None
            else float(os.environ.get("GEMINI_SANDBOX_PREWARM_RETRY_S") or DEFAULT_PREWARM_RETRY_S)
        )
        if keep_spare is None:
            raw_spare = (os.environ.get("GEMINI_SANDBOX_KEEP_SPARE") or "true").strip().lower()
            self._keep_spare = raw_spare not in {"0", "false", "no", "off"}
        else:
            self._keep_spare = keep_spare

        # Lessons and bonus levels NEVER prepare the base image inline (~69 s cold start) unless explicitly
        # requested (`SandboxPool(prepare_image=True)` in tests or `GEMINI_SANDBOX_PREPARE_INLINE=true`).
        if prepare_image is None:
            raw_prep = (os.environ.get("GEMINI_SANDBOX_PREPARE_INLINE") or "false").strip().lower()
            self._prepare_image = raw_prep in {"1", "true", "yes", "on"}
        else:
            self._prepare_image = prepare_image

        if startup_cleanup is None:
            raw_clean = (os.environ.get("GEMINI_SANDBOX_STARTUP_CLEANUP") or "true").strip().lower()
            self._startup_cleanup = raw_clean not in {"0", "false", "no", "off"}
        else:
            self._startup_cleanup = startup_cleanup

        self._worker_id = resolve_worker_id(worker_id)
        self._persist_registry = bool(
            (worker_id is not None and worker_id.strip())
            or (os.environ.get("GEMINI_SANDBOX_WORKER_ID") or "").strip()
            or client is None
        )
        self._sweep_interval_s = sweep_interval_s
        self._client = client
        self._clock = clock
        self._retry_delay_s = retry_delay_s

        self._entries: dict[str, _PoolEntry] = {}
        self._lesson_locks: dict[str, asyncio.Lock] = {}
        self._lesson_lock_waiters: dict[str, int] = {}
        self._owned_env_ids: set[str] = _load_worker_registry(self._worker_id) if self._persist_registry else set()
        self._pool_lock = asyncio.Lock()
        self._base_lock = asyncio.Lock()
        self._spare_lock = asyncio.Lock()
        self._base_env_id: str | None = None
        self._base_created_at: float = 0.0
        self._base_prepare_ms: int = 0
        self._spare: _SpareEntry | None = None
        self._startup_cleaned = False
        self._sweeper_task: asyncio.Task[None] | None = None
        self._prewarm_task: asyncio.Task[None] | None = None
        self._spare_refill_task: asyncio.Task[Any] | None = None
        _LIVE_POOLS.add(self)

    @property
    def max_sandboxes(self) -> int:
        return self._max_sandboxes

    @property
    def idle_timeout_s(self) -> float:
        return self._idle_timeout_s

    @property
    def worker_id(self) -> str:
        return self._worker_id

    @property
    def base_environment_id(self) -> str | None:
        return self._base_env_id

    @property
    def base_prepare_ms(self) -> int:
        return self._base_prepare_ms

    @property
    def base_ready(self) -> bool:
        return bool(self._base_env_id) and is_remote_sandbox_enabled()

    @property
    def spare_count(self) -> int:
        if not is_remote_sandbox_enabled():
            return 0
        spare = self._spare
        if spare is None or not spare.environment_id:
            return 0
        if (self._clock() - spare.created_at) >= self._idle_timeout_s:
            return 0
        return 1

    @property
    def spare_environment_id(self) -> str | None:
        return self._spare.environment_id if self._spare is not None else None

    @property
    def prewarm_running(self) -> bool:
        return self._prewarm_task is not None and not self._prewarm_task.done()

    def health_snapshot(self, *, remote_sandbox_enabled: bool | None = None) -> dict[str, Any]:
        """Return `/v1/health` sandbox readiness strictly as booleans and integer counts."""
        enabled = is_remote_sandbox_enabled() if remote_sandbox_enabled is None else bool(remote_sandbox_enabled)
        if not enabled:
            return {"base_ready": False, "spare": 0}
        spare = self._spare
        has_fresh_spare = (
            spare is not None
            and bool(spare.environment_id)
            and (self._clock() - spare.created_at) < self._idle_timeout_s
        )
        return {
            "base_ready": bool(self._base_env_id),
            "spare": 1 if has_fresh_spare else 0,
        }

    @property
    def active_lessons(self) -> list[str]:
        return [lid for lid, e in self._entries.items() if not e.creating]

    def _worker_tag_relpath(self) -> str:
        return f"wd_meta/worker_{self._worker_id}.json"

    def _record_owned_env(self, env_id: str) -> None:
        eid = clean_env_id(env_id)
        self._owned_env_ids.add(eid)
        if self._persist_registry:
            _save_worker_registry(self._worker_id, self._owned_env_ids)

    def _forget_owned_env(self, env_id: str) -> None:
        eid = clean_env_id(env_id)
        if eid in self._owned_env_ids:
            self._owned_env_ids.discard(eid)
            if self._persist_registry:
                _save_worker_registry(self._worker_id, self._owned_env_ids)

    def _evict_lesson_lock_locked(self, lid: str) -> None:
        """Evict `_lesson_locks[lid]` alongside its lease when no `acquire` caller is waiting on it."""
        if self._lesson_lock_waiters.get(lid, 0) <= 0 and lid not in self._entries:
            self._lesson_locks.pop(lid, None)
            self._lesson_lock_waiters.pop(lid, None)

    def _check_enabled(self) -> None:
        if not is_remote_sandbox_enabled():
            raise GeminiError(
                "feature_disabled",
                "Remote Managed-Agent sandbox is disabled (FLAG_REMOTE_SANDBOX=false).",
                status=403,
            )

    @staticmethod
    def _clean_lesson_id(lesson_id: str) -> str:
        if not isinstance(lesson_id, str) or not lesson_id.strip():
            raise GeminiError("invalid_request", "lesson_id must be a non-empty string.", status=400)
        return strip_control_chars(lesson_id.strip(), single_line=True, max_chars=128)

    async def _safe_delete(self, env_id: str, sdk_client: genai.Client | None) -> bool:
        if not env_id:
            return False
        try:
            await delete(env_id, client=sdk_client, retry_delay_s=self._retry_delay_s)
            self._forget_owned_env(env_id)
            return True
        except Exception as exc:  # noqa: BLE001
            logger.warning(
                "sandbox.pool environment delete failed for env=%s (%s: %s)",
                safe_log(env_id),
                type(exc).__name__,
                safe_log(redact_secrets(str(exc)), max_len=200),
            )
            return False

    async def _is_env_owned_by_worker(
        self,
        env: Any,
        env_id: str,
        sdk_client: genai.Client | None,
    ) -> bool:
        """Return True iff `env_id` was created by THIS worker (`self._worker_id`), never another worker."""
        if env_id in self._owned_env_ids:
            return True

        for meta_attr in ("labels", "tags", "custom_config"):
            meta = getattr(env, meta_attr, None)
            if meta is None and isinstance(env, Mapping):
                meta = env.get(meta_attr)
            if isinstance(meta, Mapping) and "wonderdive_worker" in meta:
                return str(meta["wonderdive_worker"]) == self._worker_id

        resolved_client = sdk_client or get_client(api_version="v1beta", timeout_ms=15_000)
        expected_name = f"worker_{self._worker_id}.json"
        expected_path = self._worker_tag_relpath()
        try:
            res, _ = await call_with_retry(
                "sandbox.files.list",
                lambda: resolved_client.aio.environments.files.list(env_id, "wd_meta", api_version="v1beta"),
                timeout_s=15.0,
                max_retries=0,
                retry_delay_s=self._retry_delay_s,
            )
            items = getattr(res, "files", None) or (res.get("files") if isinstance(res, Mapping) else None) or []
            for item in items:
                name = getattr(item, "name", None) or (item.get("name") if isinstance(item, Mapping) else None)
                path = getattr(item, "path", None) or (item.get("path") if isinstance(item, Mapping) else None)
                if name == expected_name or path == expected_path or (isinstance(path, str) and path.endswith(f"/{expected_name}")):
                    return True
        except Exception:  # noqa: BLE001
            return False
        return False

    async def _evict_expired(self, sdk_client: genai.Client | None) -> list[str]:
        now = self._clock()
        to_delete: list[tuple[str, str]] = []
        async with self._pool_lock:
            for lid, entry in list(self._entries.items()):
                if not entry.creating and entry.active_runs == 0 and (now - entry.last_used_at) >= self._idle_timeout_s:
                    self._entries.pop(lid, None)
                    self._evict_lesson_lock_locked(lid)
                    to_delete.append((lid, entry.environment_id))
        for _, env_id in to_delete:
            await self._safe_delete(env_id, sdk_client)
        return [lid for lid, _ in to_delete]

    def _ensure_sweeper(self, sdk_client: genai.Client | None) -> None:
        interval = self._sweep_interval_s
        if interval is None:
            interval = min(max(self._idle_timeout_s / 2.0, 5.0), 60.0)
        if interval <= 0:
            return
        if self._sweeper_task is not None and not self._sweeper_task.done():
            return

        async def _loop() -> None:
            try:
                while True:
                    await asyncio.sleep(interval)
                    await self._evict_expired(sdk_client)
                    async with self._pool_lock:
                        if not self._entries:
                            return
            except asyncio.CancelledError:
                return

        with contextlib.suppress(RuntimeError):
            self._sweeper_task = asyncio.create_task(_loop())

    async def cleanup_orphans(
        self,
        *,
        max_age_s: float | None = None,
        client: genai.Client | None = None,
    ) -> list[str]:
        """Delete stale/expired remote sandboxes created by THIS worker (`worker_id`) not tracked by this pool."""
        sdk_client = client or self._client
        threshold_s = self._idle_timeout_s if max_age_s is None else max_age_s
        remote_envs = await list_sandboxes(client=sdk_client, retry_delay_s=self._retry_delay_s)

        async with self._pool_lock:
            known_ids = {e.environment_id for e in self._entries.values() if e.environment_id}
            if self._spare is not None and self._spare.environment_id:
                known_ids.add(self._spare.environment_id)
        if self._base_env_id:
            known_ids.add(self._base_env_id)
        for other_pool in list(_LIVE_POOLS):
            if other_pool is not self and other_pool._worker_id == self._worker_id:
                known_ids.update(
                    e.environment_id for e in other_pool._entries.values() if e.environment_id
                )
                if other_pool._base_env_id:
                    known_ids.add(other_pool._base_env_id)
                if other_pool._spare is not None and other_pool._spare.environment_id:
                    known_ids.add(other_pool._spare.environment_id)

        candidates: list[tuple[Any, str]] = []
        for env in remote_envs:
            raw_id = getattr(env, "id", None) or (env.get("id") if isinstance(env, Mapping) else None)
            if not raw_id:
                continue
            eid = clean_env_id(raw_id)
            if eid in known_ids:
                continue
            status = getattr(env, "status", None) or (env.get("status") if isinstance(env, Mapping) else None)
            created = getattr(env, "created", None) or (env.get("created") if isinstance(env, Mapping) else None)
            age_s = _parse_iso_age_s(created)
            if status == "expired" or threshold_s <= 0 or (age_s is not None and age_s >= threshold_s):
                candidates.append((env, eid))

        sem = asyncio.Semaphore(6)

        async def _check_and_delete(env: Any, eid: str) -> str | None:
            async with sem:
                if not await self._is_env_owned_by_worker(env, eid, sdk_client):
                    return None
                if await self._safe_delete(eid, sdk_client):
                    return eid
                return None

        results = await asyncio.gather(*(_check_and_delete(env, eid) for env, eid in candidates))
        return [eid for eid in results if eid is not None]

    async def prepare_base_image(
        self,
        *,
        force_refresh: bool = False,
        client: genai.Client | None = None,
    ) -> SandboxEnvironment:
        """Prepare a base Linux environment once (or make-before-break refresh before expiry)."""
        self._check_enabled()
        sdk_client = client or self._client
        async with self._base_lock:
            if self._base_env_id and not force_refresh:
                return SandboxEnvironment(
                    id=self._base_env_id,
                    status="active",
                    ms=0,
                    timings={"total_ms": 0, "reused": True, "base_prepare_ms": self._base_prepare_ms},
                )

            old_base_id = self._base_env_id if force_refresh else None
            t0 = time.perf_counter()
            base_env = await create(client=sdk_client, retry_delay_s=self._retry_delay_s)
            self._record_owned_env(base_env.id)
            worker_tag_payload = json.dumps({"wonderdive_worker": self._worker_id, "role": "base"}, separators=(",", ":"))
            try:
                await asyncio.gather(
                    upload_file(
                        base_env.id,
                        "wd_base/check_dom.mjs",
                        _HEADLESS_DOM_MJS,
                        mime_type="text/javascript",
                        overwrite=True,
                        client=sdk_client,
                        retry_delay_s=self._retry_delay_s,
                    ),
                    upload_file(
                        base_env.id,
                        self._worker_tag_relpath(),
                        worker_tag_payload,
                        mime_type="application/json",
                        overwrite=True,
                        client=sdk_client,
                        retry_delay_s=self._retry_delay_s,
                    ),
                )
                await run_sandbox_agent(
                    "Execute this exact command once and reply ONLY with READY:\n"
                    "node -v && (google-chrome --version || chromium --version || true)",
                    environment=base_env.id,
                    agent_model=MODELS["live"],
                    ephemeral_interaction=True,
                    client=sdk_client,
                    retry_delay_s=self._retry_delay_s,
                )
            except Exception:
                await self._safe_delete(base_env.id, sdk_client)
                raise

            total_ms = round((time.perf_counter() - t0) * 1000)
            self._base_env_id = base_env.id
            self._base_created_at = self._clock()
            self._base_prepare_ms = total_ms
            logger.info(
                "sandbox.pool base image ready env=%s ms=%d refreshed=%s worker=%s",
                safe_log(base_env.id),
                total_ms,
                bool(old_base_id),
                safe_log(self._worker_id),
            )
            if old_base_id and old_base_id != base_env.id:
                await self._safe_delete(old_base_id, sdk_client)
            return SandboxEnvironment(
                id=base_env.id,
                status=base_env.status,
                ms=total_ms,
                timings={"total_ms": total_ms, "reused": False, "refreshed": bool(old_base_id)},
            )

    def _resolve_prepared_base_id(self, explicit_client: genai.Client | None) -> str | None:
        """Return this pool's prepared base ID (or the shared default pool's when using the default client)."""
        if self._base_env_id:
            return self._base_env_id
        if (
            self._client is None
            and explicit_client is None
            and _default_pool is not None
            and _default_pool is not self
            and _default_pool._base_env_id
        ):
            return _default_pool._base_env_id
        return None

    async def _claim_fresh_spare_locked(self, now: float) -> tuple[_SpareEntry | None, str | None]:
        """Pop and return `(fresh_spare, expired_spare_env_id_to_delete)`. Must hold `self._pool_lock`."""
        spare = self._spare
        if spare is None:
            return None, None
        self._spare = None
        if not spare.environment_id or (now - spare.created_at) >= self._idle_timeout_s:
            return None, spare.environment_id or None
        return spare, None

    async def ensure_spare(
        self,
        *,
        force_refresh: bool = False,
        client: genai.Client | None = None,
    ) -> SandboxEnvironment | None:
        """Keep one warm spare sandbox forked from the prepared base image, refreshing before expiry."""
        if not self._keep_spare or not is_remote_sandbox_enabled():
            return None
        sdk_client = client or self._client
        async with self._spare_lock:
            base_id = self._resolve_prepared_base_id(client)
            if not base_id:
                return None

            now = self._clock()
            async with self._pool_lock:
                cur_spare = self._spare
                if (
                    cur_spare is not None
                    and not force_refresh
                    and cur_spare.environment_id
                    and cur_spare.base_environment_id == base_id
                    and (now - cur_spare.created_at) < self._spare_refresh_s
                ):
                    return SandboxEnvironment(
                        id=cur_spare.environment_id,
                        status="active",
                        ms=0,
                        timings={"total_ms": 0, "reused": True, "fork_ms": cur_spare.fork_ms},
                    )

            t0 = time.perf_counter()
            try:
                forked = await create(
                    from_environment=base_id,
                    client=sdk_client,
                    retry_delay_s=self._retry_delay_s,
                )
            except GeminiError as exc:
                logger.warning(
                    "sandbox.pool spare fork from base=%s failed (%s); refreshing base",
                    safe_log(base_id),
                    safe_log(exc.code),
                )
                if self._base_env_id == base_id:
                    refreshed_base = await self.prepare_base_image(force_refresh=True, client=sdk_client)
                    base_id = refreshed_base.id
                    t0 = time.perf_counter()
                    forked = await create(
                        from_environment=base_id,
                        client=sdk_client,
                        retry_delay_s=self._retry_delay_s,
                    )
                else:
                    raise

            fork_ms = round((time.perf_counter() - t0) * 1000)
            self._record_owned_env(forked.id)
            created_now = self._clock()
            new_spare = _SpareEntry(
                environment_id=forked.id,
                base_environment_id=base_id,
                created_at=created_now,
                fork_ms=fork_ms,
            )

            old_spare_id: str | None = None
            async with self._pool_lock:
                if self._spare is not None and self._spare.environment_id != forked.id:
                    old_spare_id = self._spare.environment_id
                self._spare = new_spare

            logger.info(
                "sandbox.pool spare warm sandbox ready env=%s from_base=%s fork_ms=%d refreshed=%s",
                safe_log(forked.id),
                safe_log(base_id),
                fork_ms,
                bool(old_spare_id),
            )
            if old_spare_id:
                await self._safe_delete(old_spare_id, sdk_client)

            return SandboxEnvironment(
                id=forked.id,
                status=forked.status,
                ms=fork_ms,
                timings={"total_ms": fork_ms, "fork_ms": fork_ms, "reused": False, "refreshed": bool(old_spare_id)},
            )

    def _schedule_spare_refill(self, sdk_client: genai.Client | None = None) -> None:
        """Trigger an asynchronous spare fork after a lesson claims the warm spare."""
        if not self._keep_spare or not self._resolve_prepared_base_id(sdk_client):
            return
        if self._spare_refill_task is not None and not self._spare_refill_task.done():
            return

        async def _refill() -> None:
            t0 = time.perf_counter()
            try:
                await self.ensure_spare(client=sdk_client)
            except asyncio.CancelledError:
                return
            except Exception as exc:  # noqa: BLE001
                logger.warning(
                    "Warm sandbox spare refill failed: %s",
                    safe_log(format_warm_start_error(exc, time.perf_counter() - t0)),
                )

        with contextlib.suppress(RuntimeError):
            self._spare_refill_task = asyncio.create_task(_refill(), name=f"sandbox-spare-refill:{self._worker_id}")

    async def prewarm_once(self, *, client: genai.Client | None = None) -> dict[str, Any]:
        """Prepare the base image once, fork one spare warm sandbox, and clean up stale worker orphans."""
        self._check_enabled()
        sdk_client = client or self._client
        self._startup_cleaned = True
        base_env = await self.prepare_base_image(client=sdk_client)
        spare_env = await self.ensure_spare(client=sdk_client)
        if self._startup_cleanup:
            try:
                await self.cleanup_orphans(client=sdk_client)
            except Exception as exc:  # noqa: BLE001
                logger.warning(
                    "sandbox.pool startup orphan cleanup failed (%s: %s)",
                    type(exc).__name__,
                    safe_log(redact_secrets(str(exc)), max_len=200),
                )
        return {
            "base_environment_id": base_env.id,
            "base_ms": base_env.ms,
            "spare_environment_id": spare_env.id if spare_env is not None else None,
            "spare_fork_ms": spare_env.ms if spare_env is not None else None,
            **self.health_snapshot(),
        }

    def start_prewarm(self, *, client: genai.Client | None = None) -> asyncio.Task[None]:
        """Start the non-blocking background pre-warm + expiry-refresh task (idempotent)."""
        if self._prewarm_task is not None and not self._prewarm_task.done():
            return self._prewarm_task

        sdk_client = client or self._client
        self._startup_cleaned = True

        async def _prewarm_loop() -> None:
            # Yield once so FastAPI startup and synchronous health probes never wait on network setup.
            await asyncio.sleep(0)
            orphan_sweep_done = False

            while True:
                try:
                    if not is_remote_sandbox_enabled() or (sdk_client is None and not is_gemini_configured()):
                        await asyncio.sleep(max(0.05, self._prewarm_check_interval_s))
                        continue

                    now = self._clock()
                    need_base = self._base_env_id is None
                    refresh_base = (
                        self._base_env_id is not None
                        and self._base_refresh_s > 0
                        and (now - self._base_created_at) >= self._base_refresh_s
                    )
                    if need_base or refresh_base:
                        t_base = time.perf_counter()
                        try:
                            await self.prepare_base_image(force_refresh=refresh_base, client=sdk_client)
                        except asyncio.CancelledError:
                            raise
                        except Exception as exc:  # noqa: BLE001
                            logger.warning(
                                "Warm sandbox base pre-warm failed: %s",
                                safe_log(format_warm_start_error(exc, time.perf_counter() - t_base)),
                            )
                            await asyncio.sleep(max(0.05, self._prewarm_retry_s))
                            continue

                    if self._keep_spare and self._base_env_id is not None:
                        now_sp = self._clock()
                        cur_spare = self._spare
                        need_spare = cur_spare is None or not cur_spare.environment_id
                        refresh_spare = (
                            cur_spare is not None
                            and (
                                cur_spare.base_environment_id != self._base_env_id
                                or (self._spare_refresh_s > 0 and (now_sp - cur_spare.created_at) >= self._spare_refresh_s)
                            )
                        )
                        if need_spare or refresh_spare:
                            t_sp = time.perf_counter()
                            try:
                                await self.ensure_spare(force_refresh=refresh_spare, client=sdk_client)
                            except asyncio.CancelledError:
                                raise
                            except Exception as exc:  # noqa: BLE001
                                logger.warning(
                                    "Warm sandbox spare pre-warm failed: %s",
                                    safe_log(format_warm_start_error(exc, time.perf_counter() - t_sp)),
                                )

                    if not orphan_sweep_done and self._startup_cleanup:
                        orphan_sweep_done = True
                        try:
                            await self.cleanup_orphans(client=sdk_client)
                        except asyncio.CancelledError:
                            raise
                        except Exception as exc:  # noqa: BLE001
                            logger.warning(
                                "sandbox.pool startup orphan cleanup failed (%s: %s)",
                                type(exc).__name__,
                                safe_log(redact_secrets(str(exc)), max_len=200),
                            )

                    await self._evict_expired(sdk_client)
                    await asyncio.sleep(max(0.02, self._prewarm_check_interval_s))
                except asyncio.CancelledError:
                    return

        self._prewarm_task = asyncio.create_task(_prewarm_loop(), name=f"sandbox-prewarm:{self._worker_id}")
        return self._prewarm_task

    async def stop_prewarm(
        self,
        *,
        release_resources: bool = True,
        client: genai.Client | None = None,
    ) -> None:
        """Stop background pre-warm/refill tasks and optionally release active remote environments."""
        tasks_to_cancel: list[asyncio.Task[Any]] = []
        for task in (self._prewarm_task, self._spare_refill_task):
            if task is not None and not task.done():
                task.cancel()
                tasks_to_cancel.append(task)
        self._prewarm_task = None
        self._spare_refill_task = None
        if tasks_to_cancel:
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await asyncio.gather(*tasks_to_cancel, return_exceptions=True)

        if release_resources and (self._entries or self._spare is not None or self._base_env_id is not None):
            with contextlib.suppress(Exception):
                await asyncio.wait_for(self.release(client=client), timeout=6.0)

    async def acquire(self, lesson_id: str, *, client: genai.Client | None = None) -> SandboxLease:
        """Start or reuse one warm sandbox for `lesson_id` with atomic slot reservation."""
        t_acq = time.perf_counter()
        self._check_enabled()
        lid = self._clean_lesson_id(lesson_id)
        sdk_client = client or self._client

        if self._startup_cleanup and not self._startup_cleaned:
            self._startup_cleaned = True
            try:
                await self.cleanup_orphans(client=sdk_client)
            except Exception as exc:  # noqa: BLE001
                logger.warning(
                    "sandbox.pool startup orphan cleanup failed (%s: %s)",
                    type(exc).__name__,
                    safe_log(redact_secrets(str(exc)), max_len=200),
                )

        await self._evict_expired(sdk_client)

        async with self._pool_lock:
            lesson_lock = self._lesson_locks.setdefault(lid, asyncio.Lock())
            self._lesson_lock_waiters[lid] = self._lesson_lock_waiters.get(lid, 0) + 1

        try:
            async with lesson_lock:
                now = self._clock()
                evict_env_id: str | None = None
                expired_spare_id: str | None = None
                claimed_spare: _SpareEntry | None = None
                placeholder: _PoolEntry | None = None

                # Atomically check existing lease, claim pre-warmed spare, OR reserve a slot BEFORE `await create()`
                async with self._pool_lock:
                    existing = self._entries.get(lid)
                    if existing is not None and not existing.creating and existing.environment_id:
                        existing.last_used_at = now
                        self._ensure_sweeper(sdk_client)
                        log_event(
                            "sandbox.acquire",
                            lesson_id=lid,
                            env_id=existing.environment_id,
                            reused=True,
                            ms=0,
                            outcome="ok",
                        )
                        return SandboxLease(
                            lesson_id=lid,
                            environment_id=existing.environment_id,
                            reused=True,
                            ms=0,
                            timings={
                                "total_ms": 0,
                                "fork_ms": existing.fork_ms,
                                "reused": True,
                                "cold_start_ms": existing.cold_start_ms,
                            },
                            _pool=self,
                        )

                    if len(self._entries) >= self._max_sandboxes:
                        idle_candidates = [
                            e for e in self._entries.values() if not e.creating and e.active_runs == 0
                        ]
                        if not idle_candidates:
                            raise GeminiError(
                                "sandbox_pool_exhausted",
                                f"Maximum concurrent active sandboxes ({self._max_sandboxes}) reached.",
                                status=429,
                            )
                        oldest = min(idle_candidates, key=lambda e: e.last_used_at)
                        self._entries.pop(oldest.lesson_id, None)
                        self._evict_lesson_lock_locked(oldest.lesson_id)
                        evict_env_id = oldest.environment_id

                    claimed_spare, expired_spare_id = await self._claim_fresh_spare_locked(now)
                    if claimed_spare is not None:
                        self._entries[lid] = _PoolEntry(
                            lesson_id=lid,
                            environment_id=claimed_spare.environment_id,
                            created_at=now,
                            last_used_at=now,
                            creating=False,
                            cold_start_ms=0,
                            fork_ms=claimed_spare.fork_ms,
                        )
                        self._ensure_sweeper(sdk_client)
                    else:
                        placeholder = _PoolEntry(
                            lesson_id=lid,
                            environment_id="",
                            created_at=now,
                            last_used_at=now,
                            creating=True,
                        )
                        self._entries[lid] = placeholder

                if evict_env_id:
                    await self._safe_delete(evict_env_id, sdk_client)
                if expired_spare_id:
                    await self._safe_delete(expired_spare_id, sdk_client)

                if claimed_spare is not None:
                    self._schedule_spare_refill(sdk_client)
                    logger.info(
                        "sandbox.pool acquired warm spare lesson=%s env=%s fork_ms=%d acquire_ms=0",
                        safe_log(lid),
                        safe_log(claimed_spare.environment_id),
                        claimed_spare.fork_ms,
                    )
                    log_event(
                        "sandbox.acquire",
                        lesson_id=lid,
                        env_id=claimed_spare.environment_id,
                        reused=False,
                        claimed_spare=True,
                        forked_from_base=True,
                        ms=0,
                        outcome="ok",
                    )
                    return SandboxLease(
                        lesson_id=lid,
                        environment_id=claimed_spare.environment_id,
                        reused=False,
                        ms=0,
                        timings={
                            "total_ms": 0,
                            "fork_ms": claimed_spare.fork_ms,
                            "reused": False,
                            "forked_from_base": True,
                            "claimed_spare": True,
                            "base_prepare_ms": self._base_prepare_ms,
                        },
                        _pool=self,
                    )

                assert placeholder is not None
                t0 = time.perf_counter()
                try:
                    base_id = self._resolve_prepared_base_id(client)
                    if base_id is None and self._prepare_image:
                        base_res = await self.prepare_base_image(client=sdk_client)
                        base_id = base_res.id

                    forked_from_base = False
                    if base_id:
                        try:
                            env = await create(
                                from_environment=base_id,
                                client=sdk_client,
                                retry_delay_s=self._retry_delay_s,
                            )
                            forked_from_base = True
                        except GeminiError as exc:
                            logger.warning(
                                "sandbox.pool fork from base=%s failed (%s); falling back to fresh create",
                                safe_log(base_id),
                                safe_log(exc.code),
                            )
                            async with self._base_lock:
                                if self._base_env_id == base_id:
                                    self._base_env_id = None
                            env = await create(client=sdk_client, retry_delay_s=self._retry_delay_s)
                    else:
                        env = await create(client=sdk_client, retry_delay_s=self._retry_delay_s)

                    self._record_owned_env(env.id)
                    cold_ms = round((time.perf_counter() - t0) * 1000)
                    now_done = self._clock()
                    async with self._pool_lock:
                        placeholder.environment_id = env.id
                        placeholder.created_at = now_done
                        placeholder.last_used_at = now_done
                        placeholder.creating = False
                        placeholder.cold_start_ms = cold_ms
                        placeholder.fork_ms = env.ms
                        self._entries[lid] = placeholder
                        self._ensure_sweeper(sdk_client)
                    logger.info(
                        "sandbox.pool acquired sandbox lesson=%s env=%s forked_from_base=%s fork_ms=%d acquire_ms=%d",
                        safe_log(lid),
                        safe_log(env.id),
                        forked_from_base,
                        env.ms,
                        cold_ms,
                    )
                except Exception:
                    async with self._pool_lock:
                        if self._entries.get(lid) is placeholder:
                            self._entries.pop(lid, None)
                    raise

                log_event(
                    "sandbox.acquire",
                    lesson_id=lid,
                    env_id=env.id,
                    reused=False,
                    forked_from_base=forked_from_base,
                    ms=cold_ms,
                    outcome="ok",
                )
                return SandboxLease(
                    lesson_id=lid,
                    environment_id=env.id,
                    reused=False,
                    ms=cold_ms,
                    timings={
                        "total_ms": cold_ms,
                        "fork_ms": env.ms,
                        "reused": False,
                        "forked_from_base": forked_from_base,
                        "base_prepare_ms": self._base_prepare_ms,
                    },
                    _pool=self,
                )
        except Exception as exc:
            log_event(
                "sandbox.acquire",
                level="WARNING",
                lesson_id=lid,
                ms=round((time.perf_counter() - t_acq) * 1000),
                outcome="err",
                err=exc,
            )
            raise
        finally:
            async with self._pool_lock:
                rem = self._lesson_lock_waiters.get(lid, 1) - 1
                if rem <= 0:
                    self._lesson_lock_waiters.pop(lid, None)
                    if lid not in self._entries and self._lesson_locks.get(lid) is lesson_lock:
                        self._lesson_locks.pop(lid, None)
                else:
                    self._lesson_lock_waiters[lid] = rem

    async def run(
        self,
        lesson_id: str,
        files: Mapping[str, str | bytes] | Sequence[tuple[str, str | bytes]] | None = None,
        cmd: str | Sequence[str] = "",
        timeout: float = DEFAULT_RUN_TIMEOUT_S,
        *,
        require_dom_verdict: bool = False,
        _readonly_workdir: bool = False,
        client: genai.Client | None = None,
    ) -> SandboxRunResult:
        """Execute `cmd` (with optional `files`) inside `lesson_id`'s warm sandbox (fail-closed)."""
        self._check_enabled()
        if isinstance(cmd, str):
            if not cmd.strip():
                raise GeminiError("invalid_request", "sandbox.run() requires a non-empty cmd.", status=400)
            normalized_cmd: str | list[str] = cmd
        elif isinstance(cmd, Sequence) and list(cmd):
            normalized_cmd = [str(part) for part in cmd]
        else:
            raise GeminiError("invalid_request", "sandbox.run() requires a non-empty cmd.", status=400)

        if timeout <= 0:
            raise GeminiError("invalid_request", "timeout must be positive.", status=400)

        files_b64: dict[str, str] = {}
        total_bytes = 0
        if files:
            items = files.items() if isinstance(files, Mapping) else files
            for rel_path, content in items:
                clean_path = _validate_rel_path(rel_path)
                raw_bytes = content.encode("utf-8") if isinstance(content, str) else bytes(content)
                total_bytes += len(raw_bytes)
                if total_bytes > MAX_TOTAL_FILES_BYTES:
                    raise GeminiError(
                        "request_too_large",
                        f"Sandbox files exceed {MAX_TOTAL_FILES_BYTES} byte limit.",
                        status=413,
                    )
                files_b64[clean_path] = base64.b64encode(raw_bytes).decode("ascii")

        sdk_client = client or self._client
        t_total = time.perf_counter()
        lease = await self.acquire(lesson_id, client=sdk_client)

        async with self._pool_lock:
            entry = self._entries.get(lease.lesson_id)
            if entry is None or entry.creating:
                raise GeminiError("sandbox_missing", "Sandbox entry disappeared before execution.", status=500)
            entry.active_runs += 1

        # Fresh server-generated 128-bit cryptographic nonces per run
        runner_nonce = secrets.token_hex(16)
        verdict_nonce = secrets.token_hex(16)
        verdict_slot = secrets.token_hex(16)
        check_dom_abs = f"/tmp/_wd_sys_{runner_nonce}/check_dom.mjs"
        if isinstance(normalized_cmd, list):
            resolved_cmd: str | list[str] = [
                check_dom_abs if part == _CHECK_DOM_ABS_TOKEN else part for part in normalized_cmd
            ]
        else:
            resolved_cmd = normalized_cmd.replace(_CHECK_DOM_ABS_TOKEN, check_dom_abs)
        cmd_b64 = base64.b64encode(json.dumps(resolved_cmd, ensure_ascii=False).encode("utf-8")).decode("ascii")

        try:
            job_payload = {
                "runner_nonce": runner_nonce,
                "verdict_nonce": verdict_nonce,
                "verdict_slot": verdict_slot,
                "files_b64": files_b64,
                "cmd_b64": cmd_b64,
                "timeout": float(timeout),
                "require_dom_verdict": require_dom_verdict,
                "readonly_workdir": _readonly_workdir,
            }
            job_b64 = base64.b64encode(json.dumps(job_payload, separators=(",", ":")).encode("utf-8")).decode("ascii")
            check_dom_b64 = base64.b64encode(_HEADLESS_DOM_MJS.encode("utf-8")).decode("ascii")
            runner_source = (
                _RUNNER_TEMPLATE_PY
                .replace("__JOB_B64_PLACEHOLDER__", job_b64)
                .replace("__CHECK_DOM_B64_PLACEHOLDER__", check_dom_b64)
            )

            # Upload self-contained per-run runner via `upload_file()` so ZERO untrusted files or
            # commands ever enter the Managed-Agent prompt and large files (e.g. 40 KB+ SVGs) never truncate.
            remote_job_rel = f"wd_jobs/job_{runner_nonce}.py"
            await upload_file(
                lease.environment_id,
                remote_job_rel,
                runner_source.encode("utf-8"),
                mime_type="text/x-python",
                overwrite=True,
                client=sdk_client,
                retry_delay_s=self._retry_delay_s,
            )

            call_timeout_s = max(float(timeout) + 45.0, DEFAULT_ROLE_TIMEOUT_S)
            prompt = (
                "Execute this exact command once without modifying anything, then reply ONLY with OK:\n"
                f"python3 {shlex.quote(remote_job_rel)}"
            )
            agent_res = await run_sandbox_agent(
                prompt,
                environment=lease.environment_id,
                agent_model=MODELS["live"],
                ephemeral_interaction=True,
                max_input_chars=MAX_UNTRUSTED_CHARS,
                timeout_s=call_timeout_s,
                client=sdk_client,
                retry_delay_s=self._retry_delay_s,
            )

            stdout, stderr, exit_code, timed_out, exec_ms = _parse_execution_output(
                agent_res,
                expected_nonce=runner_nonce,
            )
            total_ms = round((time.perf_counter() - t_total) * 1000)
            outcome = "ok" if exit_code == 0 else ("timeout" if timed_out else "fail")
            log_event(
                "sandbox.check",
                lesson_id=lease.lesson_id,
                env_id=lease.environment_id,
                exit_code=exit_code,
                timed_out=timed_out,
                reused=lease.reused,
                exec_ms=exec_ms,
                ms=total_ms,
                outcome=outcome,
            )
            timing_info = {
                "total_ms": total_ms,
                "acquire_ms": lease.ms,
                "agent_ms": agent_res.ms,
                "exec_ms": exec_ms,
                "reused": lease.reused,
            }
            return SandboxRunResult(
                stdout=stdout,
                stderr=stderr,
                exit_code=exit_code,
                ms=total_ms,
                exec_ms=exec_ms,
                timed_out=timed_out,
                lesson_id=lease.lesson_id,
                environment_id=lease.environment_id,
                timing=timing_info,
                timings=timing_info,
            )
        except Exception as exc:
            log_event(
                "sandbox.check",
                level="WARNING",
                lesson_id=lease.lesson_id,
                env_id=lease.environment_id,
                reused=lease.reused,
                ms=round((time.perf_counter() - t_total) * 1000),
                outcome="err",
                err=exc,
            )
            raise
        finally:
            now_after = self._clock()
            async with self._pool_lock:
                if entry is not None:
                    entry.active_runs = max(0, entry.active_runs - 1)
                    entry.last_used_at = now_after

    async def verify_animation(
        self,
        lesson_id: str,
        svg: str,
        code: str,
        *,
        frames: int = 90,
        timeout: float = 20.0,
        client: genai.Client | None = None,
    ) -> SandboxRunResult:
        """Run `/tmp/_wd_sys_<nonce>/check_dom.mjs` by absolute path requiring a nonce-verified DOM verdict."""
        return await self.run(
            lesson_id,
            files={"scene.svg": svg, "anim.js": code},
            cmd=["node", _CHECK_DOM_ABS_TOKEN, "scene.svg", "anim.js", str(int(frames))],
            timeout=timeout,
            require_dom_verdict=True,
            _readonly_workdir=True,
            client=client,
        )

    async def release(
        self,
        lesson_id: str | None = None,
        *,
        include_base: bool = True,
        client: genai.Client | None = None,
    ) -> dict[str, Any]:
        """Release one lesson's warm sandbox (`release(lesson_id)`) or drain the entire pool (`release()`)."""
        sdk_client = client or self._client
        if lesson_id is not None:
            lid = self._clean_lesson_id(lesson_id)
            async with self._pool_lock:
                entry = self._entries.pop(lid, None)
                self._evict_lesson_lock_locked(lid)
                has_remaining = bool(self._entries)
            if not has_remaining and self._sweeper_task is not None:
                self._sweeper_task.cancel()
                self._sweeper_task = None
            if entry is None:
                return {"released": [], "deleted_base": False}
            await self._safe_delete(entry.environment_id, sdk_client)
            return {"released": [lid], "deleted_base": False}

        for bg_task_attr in ("_prewarm_task", "_spare_refill_task", "_sweeper_task"):
            bg_task = getattr(self, bg_task_attr, None)
            if bg_task is not None:
                bg_task.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await bg_task
                setattr(self, bg_task_attr, None)

        spare_id: str | None = None
        async with self._pool_lock:
            entries = list(self._entries.values())
            self._entries.clear()
            if self._spare is not None:
                spare_id = self._spare.environment_id
                self._spare = None
            for lid in list(self._lesson_locks):
                self._evict_lesson_lock_locked(lid)

        base_id: str | None = None
        if include_base:
            async with self._base_lock:
                base_id = self._base_env_id
                self._base_env_id = None
                self._base_created_at = 0.0
                self._base_prepare_ms = 0

        delete_tasks = [self._safe_delete(e.environment_id, sdk_client) for e in entries if e.environment_id]
        if spare_id:
            delete_tasks.append(self._safe_delete(spare_id, sdk_client))
        if base_id:
            delete_tasks.append(self._safe_delete(base_id, sdk_client))
        if delete_tasks:
            await asyncio.gather(*delete_tasks, return_exceptions=True)

        return {
            "released": [e.lesson_id for e in entries],
            "deleted_spare": bool(spare_id),
            "deleted_base": bool(base_id),
        }


# ── Default process-wide pool & module-level functions (`sandbox.acquire` / `run` / `release`) ───────────────
_default_pool: SandboxPool | None = None


def get_pool() -> SandboxPool:
    global _default_pool
    if _default_pool is None:
        _default_pool = SandboxPool()
    return _default_pool


def reset_pool() -> None:
    """Reset the module-level pool singleton (for unit tests; call `await release()` first in live usage)."""
    global _default_pool
    if _default_pool is not None:
        for task_attr in ("_sweeper_task", "_prewarm_task", "_spare_refill_task"):
            task = getattr(_default_pool, task_attr, None)
            if task is not None and not task.done():
                task.cancel()
    _default_pool = None


def is_prewarm_active_or_ready() -> bool:
    """Return True when the module-level pool is running pre-warm or holds a prepared base/spare."""
    if _default_pool is None:
        return False
    return bool(
        _default_pool.prewarm_running
        or _default_pool._base_env_id is not None
        or _default_pool._spare is not None
    )


def get_sandbox_health(*, remote_sandbox_enabled: bool | None = None) -> dict[str, Any]:
    """Return `{base_ready: bool, spare: n}` strictly with boolean/integer counts for `/v1/health`."""
    if _default_pool is None:
        return {"base_ready": False, "spare": 0}
    return _default_pool.health_snapshot(remote_sandbox_enabled=remote_sandbox_enabled)


def start_prewarm(*, client: genai.Client | None = None) -> asyncio.Task[None]:
    """Start background base-image + spare warm sandbox pre-warming on the default pool."""
    return get_pool().start_prewarm(client=client)


def start_prewarm_if_enabled(
    *,
    remote_sandbox_enabled: bool | None = None,
    gemini_configured: bool | None = None,
    client: genai.Client | None = None,
) -> bool:
    """Start background pre-warming during FastAPI lifespan when Gemini and remote sandbox are enabled."""
    raw_toggle = (os.environ.get("GEMINI_SANDBOX_PREWARM") or "true").strip().lower()
    if raw_toggle in {"0", "false", "no", "off"}:
        return False
    sbx_on = is_remote_sandbox_enabled() if remote_sandbox_enabled is None else bool(remote_sandbox_enabled)
    key_on = is_gemini_configured() if gemini_configured is None else bool(gemini_configured)
    if not sbx_on or (not key_on and client is None):
        return False
    start_prewarm(client=client)
    return True


async def stop_prewarm(*, release_resources: bool = True, client: genai.Client | None = None) -> None:
    """Stop background pre-warming on the default pool during FastAPI shutdown."""
    if _default_pool is not None:
        await _default_pool.stop_prewarm(release_resources=release_resources, client=client)


async def prepare_base_image(
    *,
    force_refresh: bool = False,
    client: genai.Client | None = None,
) -> SandboxEnvironment:
    return await get_pool().prepare_base_image(force_refresh=force_refresh, client=client)


async def ensure_spare(
    *,
    force_refresh: bool = False,
    client: genai.Client | None = None,
) -> SandboxEnvironment | None:
    return await get_pool().ensure_spare(force_refresh=force_refresh, client=client)


async def acquire(lesson_id: str, *, client: genai.Client | None = None) -> SandboxLease:
    return await get_pool().acquire(lesson_id, client=client)


async def run(
    lesson_id: str,
    files: Mapping[str, str | bytes] | Sequence[tuple[str, str | bytes]] | None = None,
    cmd: str | Sequence[str] = "",
    timeout: float = DEFAULT_RUN_TIMEOUT_S,
    *,
    require_dom_verdict: bool = False,
    client: genai.Client | None = None,
) -> SandboxRunResult:
    return await get_pool().run(
        lesson_id,
        files=files,
        cmd=cmd,
        timeout=timeout,
        require_dom_verdict=require_dom_verdict,
        client=client,
    )


async def verify_animation(
    lesson_id: str,
    svg: str,
    code: str,
    *,
    frames: int = 90,
    timeout: float = 20.0,
    client: genai.Client | None = None,
) -> SandboxRunResult:
    return await get_pool().verify_animation(lesson_id, svg, code, frames=frames, timeout=timeout, client=client)


async def cleanup_orphans(*, max_age_s: float | None = None, client: genai.Client | None = None) -> list[str]:
    return await get_pool().cleanup_orphans(max_age_s=max_age_s, client=client)


async def release(
    lesson_id: str | None = None,
    *,
    include_base: bool = True,
    client: genai.Client | None = None,
) -> dict[str, Any]:
    return await get_pool().release(lesson_id, include_base=include_base, client=client)


# Explicit aliases matching `labs/gemini-node/sandbox.mjs`
create_sandbox = create
get_sandbox = get
delete_sandbox = delete
run_code_execution = run_code

__all__ = [
    "SANDBOX_AGENTS",
    "SandboxEnvironment",
    "SandboxAgentResult",
    "CodeExecutionResult",
    "SandboxRunResult",
    "SandboxLease",
    "SandboxPool",
    "clean_env_id",
    "resolve_worker_id",
    "format_warm_start_error",
    "create",
    "create_sandbox",
    "list_sandboxes",
    "get",
    "get_sandbox",
    "delete",
    "delete_sandbox",
    "upload_file",
    "run_sandbox_agent",
    "run_code",
    "run_code_execution",
    "prepare_base_image",
    "ensure_spare",
    "start_prewarm",
    "start_prewarm_if_enabled",
    "stop_prewarm",
    "get_sandbox_health",
    "is_prewarm_active_or_ready",
    "acquire",
    "run",
    "verify_animation",
    "cleanup_orphans",
    "release",
    "get_pool",
    "reset_pool",
]
