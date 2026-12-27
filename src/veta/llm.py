"""The launcher adapter: the `prompt-v1` template and the parse of the launcher's text (schemas/README.md)."""

import math
import re

from .adapters import Deferral, ProcessLauncher, non_negative_int
from .canonical import canonical_json, content_hash
from .contract import parse_json
from .rules import value_fits_type

PROMPT_VERSION = "prompt-v1"
_STRIP = " \t\n\r\f\v.,;:!?\"'`()[]{}*"
_NUMBER = re.compile(r"-?[0-9]+(\.[0-9]+)?([eE][-+]?[0-9]+)?")


def _allowed_values(answer_type):
    kind = answer_type["type"]
    if kind == "choice":
        return ", ".join(answer_type["values"])
    if kind == "binary":
        return "yes, no"
    if kind == "number":
        return "a number"
    if kind == "probability":
        return "a number from 0 to 1"
    return "a JSON array that is an ordering of " + canonical_json(answer_type.get("items", []))


def build_prompt(point_id, point, case):
    reads = point.get("reads", ["text", "facts", "features"])
    answer_type = point["answer"]
    lines = [
        f"Question: {point.get('question', point_id)}",
        f"Answer type: {answer_type['type']}",
        f"Allowed values: {_allowed_values(answer_type)}",
    ]
    if "text" in reads and isinstance(case.get("text"), str):
        lines.append(f"Text: {case['text']}")
    if "facts" in reads and "facts" in case:
        lines.append(f"Facts: {canonical_json(case['facts'])}")
    if "features" in reads and "features" in case:
        lines.append(f"Features: {canonical_json(case['features'])}")
    lines.append("Reply with the answer on one line.")
    return "\n".join(lines)


def _first_line(text):
    for line in text.split("\n"):
        line = line.strip()
        if line:
            return line
    raise Deferral("unparsable")


def _parse_number(line, answer_type):
    match = _NUMBER.search(line)
    if match is None:
        raise Deferral("unparsable")
    value = float(match.group(0))
    if not math.isfinite(value) or (answer_type["type"] == "probability" and not 0 <= value <= 1):
        raise Deferral("unparsable")
    return value


def parse_text(text, answer_type):
    """The typed answer in the launcher's text; raises Deferral('unparsable')."""
    line = _first_line(text)
    kind = answer_type["type"]
    if kind in ("number", "probability"):
        return _parse_number(line, answer_type)
    if kind == "ranking":
        try:
            value = parse_json(line)
        except ValueError:
            raise Deferral("unparsable") from None
        if not isinstance(value, list) or not value_fits_type(value, answer_type):
            raise Deferral("unparsable")
        return value
    word = line.strip(_STRIP).lower()
    if kind == "binary":
        if word in ("yes", "true"):
            return True
        if word in ("no", "false"):
            return False
    else:
        for value in answer_type["values"]:
            if value.lower() == word:
                return value
    raise Deferral("unparsable")


class LauncherCaller:
    def __init__(self, target, launcher):
        self.target = target
        self.launcher = launcher

    def _launch(self, prompt, limit_s):
        try:
            # Only the `[launcher]` command can be cut off; a host's callable runs in the host's process.
            if isinstance(self.launcher, ProcessLauncher):
                raw = self.launcher(self.target, prompt, limit_s)
            else:
                raw = self.launcher(self.target, prompt)
        except Deferral:
            raise
        except Exception as exc:
            raise Deferral(f"launcher error: {exc}") from exc
        if isinstance(raw, dict) and isinstance(raw.get("text"), str):
            tokens = None
            if raw.get("tokens") is not None:
                tokens = non_negative_int(raw["tokens"])
                if tokens is None:
                    raise Deferral("invalid cost")
            return raw["text"], tokens
        if isinstance(raw, str):
            return raw, None
        raise Deferral("launcher error: expected text or {text, tokens}")

    def call(self, ask, point_id, point, limit_s=None):
        prompt = build_prompt(point_id, point, ask["case"])
        digest = content_hash(prompt)
        try:
            text, tokens = self._launch(prompt, limit_s)
            result = {"status": "ok", "answer": parse_text(text, point["answer"])}
        except Deferral as deferral:
            deferral.prompt = digest
            raise
        result["prompt"] = digest
        if tokens is not None:
            result["tokens"] = tokens
        return result
