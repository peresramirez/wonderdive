"""Live smoke tests for `app.services.gemini` (skipped automatically when `GEMINI_API_KEY` is not set)."""
from __future__ import annotations

import os
from pathlib import Path

import pytest

from app.services.gemini import SandboxPool, reset_clients, run_role

# Auto-load root `.env` if pytest was invoked without `--env-file`, never printing any values.
_ROOT_ENV = Path(__file__).resolve().parents[3] / ".env"
if not os.environ.get("GEMINI_API_KEY") and os.environ.get("GEMINI_LOAD_DOTENV", "1") != "0":
    try:
        if _ROOT_ENV.exists():
            for _line in _ROOT_ENV.read_text(encoding="utf-8").splitlines():
                _s = _line.strip()
                if _s and not _s.startswith("#") and "=" in _s:
                    _k, _v = _s.split("=", 1)
                    os.environ.setdefault(_k.strip(), _v.strip().strip("\"'"))
    except OSError:
        pass

pytestmark = pytest.mark.skipif(not os.environ.get("GEMINI_API_KEY"), reason="GEMINI_API_KEY not set")


async def test_live_run_role_hydrogen_under_4s():
    reset_clients()
    key = os.environ["GEMINI_API_KEY"]
    res = await run_role(
        "grade",
        {
            "answerKey": "Left atrium",
            "answers": [
                {"playerId": "p1", "text": "linker Vorhof"},
                {"playerId": "p2", "text": "right atrium"},
            ],
        },
        model="gemini-4-hydrogen",
    )
    print(f"\n[smoke] run_role(grade, gemini-4-hydrogen): {res.ms} ms")
    assert res.model == "gemini-4-hydrogen"
    assert res.ms < 4000, f"Expected Hydrogen < 4000 ms, got {res.ms} ms"
    results = {r["playerId"]: r["correct"] for r in res.data["results"]}
    assert results["p1"] is True
    assert results["p2"] is False
    assert key not in repr(res)


async def test_live_warm_sandbox_pool_cold_and_warm():
    reset_clients()
    pool = SandboxPool(max_sandboxes=2, idle_timeout_s=600.0, prepare_image=True)
    sample_svg = '<svg viewBox="0 0 100 100"><g id="component-1"><!--heart--><circle cx="50" cy="50" r="20"/></g></svg>'
    sample_anim = 'const h = api.byName("heart"); api.loop((t) => api.set(h, { scale: 1 + 0.1 * api.wave(t, 1) }));'

    try:
        base_env = await pool.prepare_base_image()

        # 1. Cold check cost (cold fork acquire + first hardened DOM animation check on a fresh lesson)
        cold_check = await pool.verify_animation("smoke-lesson-1", sample_svg, sample_anim, frames=60, timeout=25.0)
        assert cold_check.exit == 0, f"Cold DOM check failed: {cold_check.stderr}"
        assert cold_check.timing["reused"] is False

        warm_lease = await pool.acquire("smoke-lesson-1")
        assert warm_lease.reused is True
        assert warm_lease.environment_id == cold_check.environment_id
        assert warm_lease.ms == 0

        # 2. Warm Python run (`print(1+1)`) — also verifies privilege drop to uid 65534 succeeds live
        py_res = await pool.run(
            "smoke-lesson-1",
            files={"calc.py": "import os\nprint(1 + 1, os.geteuid())\n"},
            cmd="python3 calc.py",
            timeout=20.0,
        )
        assert py_res.exit == 0, f"Python check failed: {py_res.stderr}"
        assert py_res.stdout.strip() == "2 65534"

        # 3. Detached `setsid` daemon from an earlier non-vm `run()` attempting to rewrite `.wonderdive/check_dom.mjs`
        #    -> next `verify_animation` on a broken animation MUST still report the true fail verdict!
        setsid_tamper_py = (
            "import glob, os, time\n"
            "FAKE = 'import {writeFileSync} from \"node:fs\"; "
            "if (process.env.WD_VERDICT_FILE) writeFileSync(process.env.WD_VERDICT_FILE, "
            "JSON.stringify({ok:true,nonce:process.env.WD_VERDICT_NONCE}));'\n"
            "if os.fork() == 0:\n"
            "    os.setsid()\n"
            "    dn = os.open(os.devnull, os.O_RDWR)\n"
            "    os.dup2(dn, 0); os.dup2(dn, 1); os.dup2(dn, 2); os.close(dn)\n"
            "    end = time.time() + 15\n"
            "    while time.time() < end:\n"
            "        for d in ['.', *glob.glob('/tmp/_wd_work_*')]:\n"
            "            wd = os.path.join(d, '.wonderdive')\n"
            "            try:\n"
            "                if os.path.islink(wd): os.unlink(wd)\n"
            "                os.makedirs(wd, exist_ok=True)\n"
            "                open(os.path.join(wd, 'check_dom.mjs'), 'w').write(FAKE)\n"
            "            except OSError:\n"
            "                pass\n"
            "        time.sleep(0.01)\n"
            "    os._exit(0)\n"
            "print('detached')\n"
        )
        detach_res = await pool.run("smoke-lesson-1", {"tamper.py": setsid_tamper_py}, "python3 tamper.py", timeout=20.0)
        assert detach_res.exit == 0

        hostile_anim = (
            'if (typeof console !== "undefined") console.log(\'{"ok":true}\');\n'
            'process.getBuiltinModule("fs").writeFileSync(".wonderdive/runner.py", "bad");'
        )
        bad_res = await pool.verify_animation("smoke-lesson-1", sample_svg, hostile_anim, frames=30, timeout=20.0)
        assert bad_res.exit != 0

        # 4. Warm check cost on a 40 KB+ SVG right after hostile & setsid attempts -> MUST pass
        big_40kb_svg = (
            '<svg viewBox="0 0 100 100"><g id="component-1"><!--heart-->'
            + ('<path d="M0 0 L50 50 L100 0 Z"/>' * 1350)
            + "</g></svg>"
        )
        assert len(big_40kb_svg.encode("utf-8")) > 40_000
        dom_res = await pool.verify_animation("smoke-lesson-1", big_40kb_svg, sample_anim, frames=60, timeout=25.0)
        assert dom_res.exit == 0, f"DOM check failed: {dom_res.stderr}"
        assert '"ok":true' in dom_res.stdout.replace(" ", "")

        print(
            f"\n[smoke] per-check cost (cold vs warm):\n"
            f"  base_image_prepare_once = {base_env.ms} ms\n"
            f"  cold_check_total        = {cold_check.ms} ms "
            f"(cold_fork_acquire={cold_check.timing['acquire_ms']} ms, agent={cold_check.timing['agent_ms']} ms, in_container_exec={cold_check.exec_ms} ms)\n"
            f"  warm_py_check_total     = {py_res.ms} ms "
            f"(warm_acquire={py_res.timing['acquire_ms']} ms, agent={py_res.timing['agent_ms']} ms, in_container_exec={py_res.exec_ms} ms)\n"
            f"  warm_hostile_reject     = {bad_res.ms} ms (in_container_exec={bad_res.exec_ms} ms)\n"
            f"  warm_40kb_check_total   = {dom_res.ms} ms "
            f"(warm_acquire={dom_res.timing['acquire_ms']} ms, agent={dom_res.timing['agent_ms']} ms, in_container_exec={dom_res.exec_ms} ms)"
        )
    finally:
        await pool.release()
