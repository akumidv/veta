"""A small validator of the schema subset documented in schemas/README.md.

Subset: type, properties, required, enum, const, items, minimum, maximum,
anyOf, $ref to #/$defs inside the same file. Unknown keywords are ignored;
unknown fields are never refused.
"""

import json
from pathlib import Path

_PACKAGED = Path(__file__).resolve().parent / "schemas"
# An installed wheel carries the schemas inside the package; a source tree and an editable install
# read the repository's one copy.
_SCHEMAS_DIR = _PACKAGED if _PACKAGED.is_dir() else Path(__file__).resolve().parents[2] / "schemas"
_cache = {}


def load_schema(name):
    if name not in _cache:
        path = _SCHEMAS_DIR / f"{name}.schema.json"
        _cache[name] = json.loads(path.read_text(encoding="utf-8"))
    return _cache[name]


def _type_ok(value, name):
    if name == "object":
        return isinstance(value, dict)
    if name == "array":
        return isinstance(value, list)
    if name == "string":
        return isinstance(value, str)
    if name == "boolean":
        return isinstance(value, bool)
    if name == "number":
        return isinstance(value, (int, float)) and not isinstance(value, bool)
    if name == "integer":
        if isinstance(value, bool):
            return False
        if isinstance(value, int):
            return True
        return isinstance(value, float) and value.is_integer()
    if name == "null":
        return value is None
    return True


def _eq(a, b):
    if isinstance(a, bool) != isinstance(b, bool):
        return False
    if isinstance(a, dict) and isinstance(b, dict):
        return a.keys() == b.keys() and all(_eq(a[k], b[k]) for k in a)
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(_eq(x, y) for x, y in zip(a, b))
    return a == b


def validate(value, schema, root=None, path="$"):
    """Return a list of error strings; empty means valid."""
    if root is None:
        root = schema
    if "$ref" in schema:
        name = schema["$ref"].removeprefix("#/$defs/")
        return validate(value, root["$defs"][name], root, path)
    errors = []
    expected = schema.get("type")
    if expected is not None and not _type_ok(value, expected):
        return [f"{path}: expected {expected}"]
    if "enum" in schema and not any(_eq(value, v) for v in schema["enum"]):
        errors.append(f"{path}: not one of {schema['enum']}")
    if "const" in schema and not _eq(value, schema["const"]):
        errors.append(f"{path}: expected {schema['const']!r}")
    if isinstance(value, dict):
        for key in schema.get("required", []):
            if key not in value:
                errors.append(f"{path}: missing '{key}'")
        for key, sub in schema.get("properties", {}).items():
            if key in value:
                errors.extend(validate(value[key], sub, root, f"{path}.{key}"))
    if isinstance(value, list) and "items" in schema:
        for i, item in enumerate(value):
            errors.extend(validate(item, schema["items"], root, f"{path}[{i}]"))
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        if "minimum" in schema and value < schema["minimum"]:
            errors.append(f"{path}: below minimum {schema['minimum']}")
        if "maximum" in schema and value > schema["maximum"]:
            errors.append(f"{path}: above maximum {schema['maximum']}")
    if "anyOf" in schema:
        if not any(not validate(value, sub, root, path) for sub in schema["anyOf"]):
            errors.append(f"{path}: matches no anyOf branch")
    return errors