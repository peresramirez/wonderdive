"""Loader for versioned prompt skill packs in `/skills/<name>/` (`docs/skills.md`).

Each skill pack directory contains:
- `SKILL.md`    — system instructions + guardrails (optional YAML frontmatter with `version`, `model_tier`, etc.)
- `schema.json` — strict JSON Schema enforced on model output
- `examples/`   — 2–3 few-shot JSON examples (`{input, output}`)
- `evals/`      — `cases.jsonl` test cases for `python -m app.skills.eval <skill>`
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

import yaml

from app.core.config import REPO_ROOT, Settings, get_settings

SKILLS_DIR: Path = REPO_ROOT / "skills"
_SAFE_SKILL_NAME = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
_FRONTMATTER_RE = re.compile(r"\A---\s*\r?\n(.*?)\r?\n---\s*(?:\r?\n|$)", re.DOTALL)
_INLINE_VERSION_RE = re.compile(r"(?im)^(?:\*\*version\*\*|version)\s*:\s*([^\r\n]+)")

ModelTier = Literal["live", "prep", "smart"]
ThinkingLevel = Literal["low", "medium", "high"]

# Default model tiers & token budgets from `docs/skills.md` when not overridden in frontmatter.
_DEFAULT_SKILL_CONFIG: dict[str, tuple[ModelTier, ThinkingLevel, int]] = {
    "content-analyst": ("prep", "low", 4096),
    "storyboard": ("live", "low", 2048),
    "lesson-planner": ("prep", "low", 8192),
    "f13-request-writer": ("live", "low", 1024),
    "narrator": ("prep", "low", 4096),
    "researcher": ("live", "low", 4096),
    "svg-animator": ("live", "low", 4096),
    "part-explainer": ("live", "low", 2048),
    "quiz-master": ("prep", "low", 4096),
    "placement-planner": ("live", "low", 1024),
    "voice-intent": ("live", "low", 1024),
}


class SkillError(Exception):
    """Base exception for prompt skill loading and execution."""


class SkillNotFoundError(SkillError):
    """Raised when a skill folder or required file does not exist."""


class SkillLoadError(SkillError):
    """Raised when a skill's markdown, schema, or examples are malformed."""


@dataclass(frozen=True)
class SkillExample:
    """A single few-shot input/output demonstration loaded from `skills/<name>/examples/`."""

    name: str
    input: Any
    output: Any
    description: str | None = None

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "name": self.name,
            "input": self.input,
            "output": self.output,
        }
        if self.description:
            out["description"] = self.description
        return out

    def __getitem__(self, key: str) -> Any:
        mapping = self.to_dict()
        if key in mapping:
            return mapping[key]
        raise KeyError(key)


@dataclass(frozen=True)
class SkillPack:
    """Loaded prompt pack returned by `load_skill(name)`."""

    name: str
    version: str
    instructions: str
    system_instruction: str
    schema: dict[str, Any]
    examples: tuple[SkillExample, ...] = field(default_factory=tuple)
    model_tier: ModelTier = "prep"
    model: str | None = None
    thinking: ThinkingLevel = "low"
    max_output_tokens: int = 4096
    path: Path = SKILLS_DIR

    def build_system_instruction(self, *, include_examples: bool = True) -> str:
        """Return system instructions with or without formatted few-shot examples."""
        if include_examples and self.examples:
            return self.system_instruction
        return self.instructions

    def resolve_model(self, current_settings: Settings | None = None) -> str:
        """Resolve concrete Gemini model name from explicit override or `GEMINI_MODEL_*` env tier."""
        if self.model:
            return self.model
        cfg = current_settings or get_settings()
        if self.model_tier == "live":
            return cfg.GEMINI_MODEL_LIVE
        if self.model_tier == "smart":
            return cfg.GEMINI_MODEL_SMART
        return cfg.GEMINI_MODEL_PREP

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "version": self.version,
            "instructions": self.instructions,
            "system_instruction": self.system_instruction,
            "schema": self.schema,
            "examples": [ex.to_dict() for ex in self.examples],
            "model_tier": self.model_tier,
            "model": self.model,
            "thinking": self.thinking,
            "max_output_tokens": self.max_output_tokens,
            "path": str(self.path),
        }

    def __getitem__(self, key: str) -> Any:
        mapping = {
            "name": self.name,
            "version": self.version,
            "instructions": self.instructions,
            "system_instruction": self.system_instruction,
            "schema": self.schema,
            "examples": list(self.examples),
            "model_tier": self.model_tier,
            "model": self.model,
            "thinking": self.thinking,
            "max_output_tokens": self.max_output_tokens,
            "path": self.path,
        }
        if key in mapping:
            return mapping[key]
        raise KeyError(key)


_SKILL_CACHE: dict[tuple[Path, str], SkillPack] = {}


def clear_skill_cache() -> None:
    """Clear memoized `SkillPack` instances (useful in tests)."""
    _SKILL_CACHE.clear()


def _parse_frontmatter(raw_markdown: str, skill_name: str) -> tuple[dict[str, Any], str]:
    match = _FRONTMATTER_RE.match(raw_markdown)
    if not match:
        return {}, raw_markdown.strip()

    raw_yaml = match.group(1)
    body = raw_markdown[match.end() :].strip()
    try:
        parsed = yaml.safe_load(raw_yaml) or {}
    except yaml.YAMLError as exc:
        raise SkillLoadError(f"Invalid YAML frontmatter in skills/{skill_name}/SKILL.md: {exc}") from exc
    if not isinstance(parsed, dict):
        raise SkillLoadError(f"YAML frontmatter in skills/{skill_name}/SKILL.md must be a mapping.")
    return parsed, body


def _load_examples(examples_dir: Path, skill_name: str) -> tuple[SkillExample, ...]:
    if not examples_dir.is_dir():
        return ()

    loaded: list[SkillExample] = []
    for file_path in sorted(examples_dir.glob("*.json")):
        try:
            payload = json.loads(file_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as exc:
            raise SkillLoadError(
                f"Invalid JSON in skills/{skill_name}/examples/{file_path.name}: {exc}"
            ) from exc

        items = payload if isinstance(payload, list) else [payload]
        for idx, item in enumerate(items):
            if not isinstance(item, dict) or "input" not in item or "output" not in item:
                raise SkillLoadError(
                    f"Example in skills/{skill_name}/examples/{file_path.name} must contain 'input' and 'output'."
                )
            ex_name = str(
                item.get("name")
                or (file_path.stem if len(items) == 1 else f"{file_path.stem}-{idx + 1}")
            )
            desc = str(item["description"]) if item.get("description") else None
            loaded.append(
                SkillExample(
                    name=ex_name,
                    input=item["input"],
                    output=item["output"],
                    description=desc,
                )
            )
    return tuple(loaded)


def _format_examples_block(examples: tuple[SkillExample, ...]) -> str:
    if not examples:
        return ""
    blocks: list[str] = ["## Few-shot examples (reference input → output shapes)"]
    for idx, ex in enumerate(examples, start=1):
        header = f"### Example {idx}: {ex.name}"
        if ex.description:
            header += f" — {ex.description}"
        in_json = json.dumps(ex.input, ensure_ascii=False, separators=(",", ":"))
        out_json = json.dumps(ex.output, ensure_ascii=False, separators=(",", ":"))
        blocks.append(
            f"{header}\n"
            f"<example_input>\n{in_json}\n</example_input>\n"
            f"<example_output>\n{out_json}\n</example_output>"
        )
    return "\n\n".join(blocks)


def _validate_skill_name(name: str) -> str:
    cleaned = name.strip()
    if not _SAFE_SKILL_NAME.match(cleaned):
        raise SkillNotFoundError(
            f"Invalid skill name {name!r}: expected lowercase letters, digits, and hyphens."
        )
    return cleaned


def list_skills(*, skills_dir: Path | None = None) -> list[str]:
    """Return sorted names of available skill folders containing `SKILL.md`."""
    base = (skills_dir or SKILLS_DIR).resolve()
    if not base.is_dir():
        return []
    return sorted(
        entry.name
        for entry in base.iterdir()
        if entry.is_dir() and _SAFE_SKILL_NAME.match(entry.name) and (entry / "SKILL.md").is_file()
    )


def load_skill(
    name: str,
    *,
    skills_dir: Path | None = None,
    use_cache: bool = True,
) -> SkillPack:
    """Load `SKILL.md`, `schema.json`, few-shot `examples/`, and metadata for `name`."""
    safe_name = _validate_skill_name(name)
    base = (skills_dir or SKILLS_DIR).resolve()
    cache_key = (base, safe_name)
    if use_cache and cache_key in _SKILL_CACHE:
        return _SKILL_CACHE[cache_key]

    skill_path = (base / safe_name).resolve()
    if skill_path.parent != base or not skill_path.is_dir():
        raise SkillNotFoundError(f"Skill {safe_name!r} was not found in {base}.")

    skill_md_path = skill_path / "SKILL.md"
    if not skill_md_path.is_file():
        raise SkillNotFoundError(f"Skill {safe_name!r} is missing SKILL.md.")

    schema_path = skill_path / "schema.json"
    if not schema_path.is_file():
        raise SkillNotFoundError(f"Skill {safe_name!r} is missing schema.json.")

    raw_md = skill_md_path.read_text(encoding="utf-8")
    frontmatter, instructions = _parse_frontmatter(raw_md, safe_name)
    if not instructions:
        raise SkillLoadError(f"skills/{safe_name}/SKILL.md has empty instructions.")

    try:
        schema = json.loads(schema_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise SkillLoadError(f"Invalid JSON in skills/{safe_name}/schema.json: {exc}") from exc
    if not isinstance(schema, dict) or not schema:
        raise SkillLoadError(f"skills/{safe_name}/schema.json must be a non-empty JSON object.")

    examples = _load_examples(skill_path / "examples", safe_name)

    # Resolve version (frontmatter > schema > inline markdown > default)
    version_raw = frontmatter.get("version") or schema.get("version")
    if not version_raw:
        inline_match = _INLINE_VERSION_RE.search(instructions)
        if inline_match:
            version_raw = inline_match.group(1).strip()
    version = str(version_raw or "0.1.0").strip()

    default_tier, default_thinking, default_tokens = _DEFAULT_SKILL_CONFIG.get(
        safe_name, ("prep", "low", 4096)
    )

    tier_raw = str(frontmatter.get("model_tier") or default_tier).strip().lower()
    if tier_raw not in ("live", "prep", "smart"):
        raise SkillLoadError(
            f"Invalid model_tier {tier_raw!r} in skills/{safe_name}/SKILL.md (expected live|prep|smart)."
        )
    model_tier: ModelTier = tier_raw  # type: ignore[assignment]

    explicit_model_raw = frontmatter.get("model")
    explicit_model = str(explicit_model_raw).strip() if explicit_model_raw else None

    thinking_raw = str(frontmatter.get("thinking") or default_thinking).strip().lower()
    # `gemini-4-hydrogen` rejects `thinking_level: "minimal"`; clamp to `low`.
    if thinking_raw == "minimal":
        thinking_raw = "low"
    if thinking_raw not in ("low", "medium", "high"):
        raise SkillLoadError(
            f"Invalid thinking level {thinking_raw!r} in skills/{safe_name}/SKILL.md (expected low|medium|high)."
        )
    thinking: ThinkingLevel = thinking_raw  # type: ignore[assignment]

    max_tokens = int(frontmatter.get("max_output_tokens") or default_tokens)

    examples_block = _format_examples_block(examples)
    system_instruction = (
        f"{instructions}\n\n{examples_block}" if examples_block else instructions
    )

    pack = SkillPack(
        name=safe_name,
        version=version,
        instructions=instructions,
        system_instruction=system_instruction,
        schema=schema,
        examples=examples,
        model_tier=model_tier,
        model=explicit_model,
        thinking=thinking,
        max_output_tokens=max_tokens,
        path=skill_path,
    )
    if use_cache:
        _SKILL_CACHE[cache_key] = pack
    return pack
