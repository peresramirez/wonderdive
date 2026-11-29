"""Regression tests ensuring `apps/api` imports cleanly in a shallow standalone layout (FastAPI Cloud)."""
from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from app.core.config import _SECRET_FIELD_NAMES, _resolve_api_root, _resolve_repo_root

API_DIR = Path(__file__).resolve().parent.parent
APP_PACKAGE_DIR = API_DIR / "app"
_PARENTS_INDEX_RE = re.compile(r"\bparents\s*\[")


def _locate_skills_src() -> Path:
    bundled = API_DIR / "skills"
    if (bundled / "researcher" / "SKILL.md").is_file():
        return bundled
    monorepo = API_DIR.parent.parent / "skills"
    assert (monorepo / "researcher" / "SKILL.md").is_file(), f"skills/researcher missing at {monorepo}"
    return monorepo


def test_no_parents_indexing_in_app_package() -> None:
    """Guard against `Path(__file__).resolve().parents[N]` crashing at shallow container paths."""
    offenders: list[str] = []
    for py_file in sorted(APP_PACKAGE_DIR.rglob("*.py")):
        for lineno, line in enumerate(py_file.read_text(encoding="utf-8").splitlines(), start=1):
            if _PARENTS_INDEX_RE.search(line):
                rel = py_file.relative_to(API_DIR)
                offenders.append(f"{rel}:{lineno}: {line.strip()}")
    assert offenders == [], f"Disallowed parents[N] indexing found:\n" + "\n".join(offenders)


def test_root_container_depth_resolution() -> None:
    """Simulate `/app` container root depth where `api_root.parents` has only `/`."""
    container_config = Path("/app/app/core/config.py")
    # `.parent.parent.parent` on an unresolved `/app/app/core/config.py` yields `/app`
    assert container_config.parent.parent.parent == Path("/app")
    assert _resolve_repo_root(Path("/app")) == Path("/app")
    assert _resolve_repo_root(Path("/")) == Path("/")
    assert isinstance(_resolve_api_root(Path(__file__)), Path)


def test_standalone_shallow_import_and_researcher_skill() -> None:
    """Copy `apps/api` + `skills/` into a shallow `/tmp/.../app` dir and verify `from app.main import app`."""
    skills_src = _locate_skills_src()
    tmp_parent = "/tmp" if Path("/tmp").is_dir() and os.access("/tmp", os.W_OK) else None

    with tempfile.TemporaryDirectory(dir=tmp_parent, prefix="wd-api-") as tmp_root:
        standalone_dir = Path(tmp_root) / "app"
        standalone_dir.mkdir(parents=True, exist_ok=True)

        ignore = shutil.ignore_patterns(
            "__pycache__",
            "*.pyc",
            "*.pyo",
            ".pytest_cache",
            ".ruff_cache",
            ".mypy_cache",
            ".venv",
            "*.egg-info",
            ".env",
            ".env.*",
        )
        shutil.copytree(APP_PACKAGE_DIR, standalone_dir / "app", ignore=ignore)
        shutil.copy2(API_DIR / "pyproject.toml", standalone_dir / "pyproject.toml")
        shutil.copytree(skills_src, standalone_dir / "skills", ignore=ignore)

        # Confirm no monorepo markers exist anywhere above the standalone copy.
        for ancestor in (standalone_dir, *standalone_dir.resolve().parents):
            assert not (ancestor / ".git").exists(), f"Unexpected .git at {ancestor}"
            assert not (ancestor / ".env.example").is_file(), f"Unexpected .env.example at {ancestor}"

        clean_env = {
            k: v
            for k, v in os.environ.items()
            if k not in {"PYTHONPATH", *_SECRET_FIELD_NAMES}
        }

        probe = """
from pathlib import Path
import app as app_pkg
from app.core.config import API_ROOT, REPO_ROOT
from app.main import app
from app.services.tavily.researcher import SKILLS_ROOT, load_researcher_skill
from app.skills.loader import SKILLS_DIR, list_skills, load_skill

cwd = Path.cwd().resolve()
assert Path(app_pkg.__file__).resolve().is_relative_to(cwd), app_pkg.__file__
assert API_ROOT == cwd, (API_ROOT, cwd)
assert REPO_ROOT == cwd, (REPO_ROOT, cwd)
assert SKILLS_DIR == cwd / "skills", (SKILLS_DIR, cwd)
assert SKILLS_ROOT == cwd / "skills" / "researcher", (SKILLS_ROOT, cwd)

skill = load_researcher_skill()
assert skill.name == "researcher"
assert len(skill.system_prompt) > 50
assert "facts" in skill.schema.get("properties", {})

assert "researcher" in list_skills()
assert load_skill("researcher").name == "researcher"

paths = set(app.openapi()["paths"])
for expected in ("/v1/health", "/v1/lessons", "/v1/lessons/{lesson_id}/ask", "/v1/animate"):
    assert expected in paths, f"Missing {expected} in {sorted(paths)}"
"""
        proc = subprocess.run(
            [sys.executable, "-c", probe],
            cwd=standalone_dir,
            env=clean_env,
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
        assert proc.returncode == 0, (
            f"Standalone import failed (rc={proc.returncode}):\n"
            f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
        )
