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
    line = (canonical_json(obj) + "\n").encode("utf-8")
    with open(path, "a+b") as handle:
        handle.seek(0, 2)
        end = handle.tell()
        if end:
            handle.seek(end - 1)
            if handle.read(1) != b"\n":
                # A torn tail would swallow this line; drop it (reads ignore it anyway).
                handle.seek(0)
                cut = handle.read().rfind(b"\n") + 1
                handle.truncate(cut)
        handle.write(line)
        handle.flush()


def read_lines(path):
    """A torn last line is ignored; a broken line before it is an error (R6.4)."""
    path = Path(path)
    if not path.exists():
        return []
    # Split on \n only: a JCS string may contain a literal U+2028/U+2029.
    lines = path.read_text(encoding="utf-8").split("\n")
    if lines and lines[-1] == "":
        lines.pop()
    rows = []
    for i, line in enumerate(lines):
        try:
            rows.append(parse_json(line))
        except ValueError as exc:
            if i == len(lines) - 1:
                continue
            raise VetaError(error(f"broken line {i + 1} in {path}: {exc}")) from exc
    return rows