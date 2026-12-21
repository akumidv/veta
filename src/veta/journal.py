"""Append-only JSONL stores in local: the journal and the outcomes."""

from datetime import datetime, timezone
from pathlib import Path

from .canonical import canonical_json
from .contract import VetaError, error, parse_json


def now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def append_line(path, obj):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "a", encoding="utf-8") as handle:
        handle.write(canonical_json(obj) + "\n")
        handle.flush()


def read_lines(path):
    """A torn last line is ignored; a broken line before it is an error (R6.4)."""
    path = Path(path)
    if not path.exists():
        return []
    lines = path.read_text(encoding="utf-8").splitlines()
    rows = []
    for i, line in enumerate(lines):
        try:
            rows.append(parse_json(line))
        except ValueError as exc:
            if i == len(lines) - 1:
                continue
            raise VetaError(error(f"broken line {i + 1} in {path}: {exc}")) from exc
    return rows