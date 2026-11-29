"""Lightweight, zero-dependency JSON Schema validator and Gemini schema normalizer.

Validates structured model output server-side (`docs/skills.md`: "Structured output only,
parsed and validated server-side") without adding external runtime dependencies.
"""
from __future__ import annotations

import copy
import math
import re
from collections.abc import Mapping
from typing import Any

# Meta & value-matcher keys enforced locally in `validate_json_schema` that should be stripped from
# Gemini's wire `response_format.schema` so deeply nested schemas never exceed Gemini's FSM state limit.
_GEMINI_STRIP_KEYS: frozenset[str] = frozenset(
    {
        "$schema",
        "$id",
        "$comment",
        "version",
        "examples",
        "default",
        "additionalProperties",
        "uniqueItems",
        "minLength",
        "maxLength",
        "pattern",
        "minimum",
        "maximum",
        "exclusiveMinimum",
        "exclusiveMaximum",
        "minItems",
        "maxItems",
        "minProperties",
        "maxProperties",
    }
)


class SkillSchemaError(ValueError):
    """Raised when model output fails server-side JSON Schema validation."""

    def __init__(self, errors: list[str], *, skill: str | None = None) -> None:
        prefix = f"Skill {skill!r} schema validation failed" if skill else "Schema validation failed"
        summary = "; ".join(errors[:8])
        if len(errors) > 8:
            summary += f" (+{len(errors) - 8} more)"
        super().__init__(f"{prefix}: {summary}")
        self.errors = errors
        self.skill = skill


def _matches_single_type(value: Any, expected: str) -> bool:
    if expected == "null":
        return value is None
    if expected == "boolean":
        return isinstance(value, bool)
    if expected == "integer":
        return isinstance(value, int) and not isinstance(value, bool)
    if expected == "number":
        return (
            isinstance(value, (int, float))
            and not isinstance(value, bool)
            and math.isfinite(float(value))
        )
    if expected == "string":
        return isinstance(value, str)
    if expected == "array":
        return isinstance(value, list)
    if expected == "object":
        return isinstance(value, dict)
    return True


def validate_json_schema(
    instance: Any,
    schema: Mapping[str, Any],
    *,
    path: str = "$",
) -> list[str]:
    """Validate `instance` against a JSON Schema subset; return human-readable error strings."""
    if not schema:
        return []

    errors: list[str] = []

    # Combinators
    if "allOf" in schema:
        for idx, sub in enumerate(schema["allOf"]):
            errors.extend(validate_json_schema(instance, sub, path=f"{path}(allOf[{idx}])"))

    if "anyOf" in schema:
        branches = schema["anyOf"]
        if not any(not validate_json_schema(instance, sub, path=path) for sub in branches):
            errors.append(f"{path}: value did not match anyOf branches")
            return errors

    if "oneOf" in schema:
        branches = schema["oneOf"]
        matches = sum(1 for sub in branches if not validate_json_schema(instance, sub, path=path))
        if matches != 1:
            errors.append(f"{path}: expected exactly 1 oneOf branch match, got {matches}")
            return errors

    # Type checking
    expected_type = schema.get("type")
    if expected_type is not None:
        if isinstance(expected_type, list):
            if not any(_matches_single_type(instance, str(t)) for t in expected_type):
                errors.append(
                    f"{path}: expected type in {expected_type!r}, got {type(instance).__name__}"
                )
                return errors
        elif isinstance(expected_type, str):
            if not _matches_single_type(instance, expected_type):
                errors.append(
                    f"{path}: expected {expected_type}, got {type(instance).__name__}"
                )
                return errors

    # Enum / const
    if "const" in schema and instance != schema["const"]:
        errors.append(f"{path}: expected const {schema['const']!r}, got {instance!r}")

    if "enum" in schema and instance not in schema["enum"]:
        errors.append(f"{path}: value {instance!r} not in enum {schema['enum']!r}")

    # String constraints
    if isinstance(instance, str):
        min_len = schema.get("minLength")
        if isinstance(min_len, int) and len(instance) < min_len:
            errors.append(f"{path}: string length {len(instance)} < minLength {min_len}")
        max_len = schema.get("maxLength")
        if isinstance(max_len, int) and len(instance) > max_len:
            errors.append(f"{path}: string length {len(instance)} > maxLength {max_len}")
        pattern = schema.get("pattern")
        if isinstance(pattern, str) and re.search(pattern, instance) is None:
            errors.append(f"{path}: string {instance!r} does not match pattern {pattern!r}")

    # Numeric constraints
    if isinstance(instance, (int, float)) and not isinstance(instance, bool):
        minimum = schema.get("minimum")
        if isinstance(minimum, (int, float)) and instance < minimum:
            errors.append(f"{path}: {instance} < minimum {minimum}")
        maximum = schema.get("maximum")
        if isinstance(maximum, (int, float)) and instance > maximum:
            errors.append(f"{path}: {instance} > maximum {maximum}")
        excl_min = schema.get("exclusiveMinimum")
        if isinstance(excl_min, (int, float)) and instance <= excl_min:
            errors.append(f"{path}: {instance} <= exclusiveMinimum {excl_min}")
        excl_max = schema.get("exclusiveMaximum")
        if isinstance(excl_max, (int, float)) and instance >= excl_max:
            errors.append(f"{path}: {instance} >= exclusiveMaximum {excl_max}")

    # Array constraints
    if isinstance(instance, list):
        min_items = schema.get("minItems")
        if isinstance(min_items, int) and len(instance) < min_items:
            errors.append(f"{path}: array length {len(instance)} < minItems {min_items}")
        max_items = schema.get("maxItems")
        if isinstance(max_items, int) and len(instance) > max_items:
            errors.append(f"{path}: array length {len(instance)} > maxItems {max_items}")
        if schema.get("uniqueItems") is True:
            seen: list[Any] = []
            for item in instance:
                if item in seen:
                    errors.append(f"{path}: duplicate array item {item!r} violates uniqueItems")
                    break
                seen.append(item)
        item_schema = schema.get("items")
        if isinstance(item_schema, Mapping):
            for idx, item in enumerate(instance):
                errors.extend(validate_json_schema(item, item_schema, path=f"{path}[{idx}]"))

    # Object constraints
    if isinstance(instance, dict):
        min_props = schema.get("minProperties")
        if isinstance(min_props, int) and len(instance) < min_props:
            errors.append(f"{path}: object has {len(instance)} keys < minProperties {min_props}")
        max_props = schema.get("maxProperties")
        if isinstance(max_props, int) and len(instance) > max_props:
            errors.append(f"{path}: object has {len(instance)} keys > maxProperties {max_props}")

        required = schema.get("required")
        if isinstance(required, list):
            for req_key in required:
                if req_key not in instance:
                    errors.append(f"{path}: missing required key {req_key!r}")

        props = schema.get("properties")
        known_props = props if isinstance(props, Mapping) else {}
        for key, subschema in known_props.items():
            if key in instance and isinstance(subschema, Mapping):
                errors.extend(validate_json_schema(instance[key], subschema, path=f"{path}.{key}"))

        additional = schema.get("additionalProperties")
        if additional is False and isinstance(props, Mapping):
            extras = [k for k in instance if k not in known_props]
            if extras:
                errors.append(f"{path}: unexpected additional properties {extras!r}")
        elif isinstance(additional, Mapping):
            for key, val in instance.items():
                if key not in known_props:
                    errors.extend(validate_json_schema(val, additional, path=f"{path}.{key}"))

    return errors


def assert_json_schema(
    instance: Any,
    schema: Mapping[str, Any],
    *,
    skill: str | None = None,
) -> None:
    """Raise `SkillSchemaError` if `instance` violates `schema`."""
    errors = validate_json_schema(instance, schema)
    if errors:
        raise SkillSchemaError(errors, skill=skill)


def prepare_gemini_schema(schema: Mapping[str, Any]) -> dict[str, Any]:
    """Strip draft-only JSON Schema metadata keys so Gemini Interactions API accepts the schema."""

    def _clean(node: Any) -> Any:
        if isinstance(node, Mapping):
            cleaned: dict[str, Any] = {}
            for k, v in node.items():
                if k in _GEMINI_STRIP_KEYS:
                    continue
                if k == "properties" and isinstance(v, Mapping):
                    # Inside `properties`, keys are actual property names (even if named "version" or "examples").
                    cleaned[k] = {prop_name: _clean(prop_val) for prop_name, prop_val in v.items()}
                else:
                    cleaned[k] = _clean(v)
            return cleaned
        if isinstance(node, list):
            return [_clean(item) for item in node]
        return copy.deepcopy(node)

    result = _clean(schema)
    return result if isinstance(result, dict) else {}
