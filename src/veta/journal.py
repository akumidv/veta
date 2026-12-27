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


def _raw_lines(path):
    """The lines as bytes: split on \n only, since a JCS string may contain a literal U+2028/U+2029."""
    try:
        lines = Path(path).read_bytes().split(b"\n")
    except FileNotFoundError:
        return []
    if lines[-1] == b"":
        lines.pop()
    return lines


def _parse(line):
    return parse_json(line.decode("utf-8"))


def find_line(path, ask_id):
    """The last line carrying `ask_id`, or None; a line that does not parse is skipped."""
    found = None
    for line in _raw_lines(path):
        try:
            row = _parse(line)
        except ValueError:
            continue
        if isinstance(row, dict) and row.get("ask_id") == ask_id:
            found = row
    return found


def read_lines(path):
    """A torn last line is ignored; a broken line before it is an error (R6.4)."""
    lines = _raw_lines(path)
    rows = []
    for i, line in enumerate(lines):
        try:
            rows.append(_parse(line))
        except ValueError as exc:
            if i == len(lines) - 1:
                continue
            raise VetaError(error(f"broken line {i + 1} in {path}: {exc}")) from exc
    return rows
