"""Call and token counters; a limit that is absent means unlimited."""

import json
import math
import os
from pathlib import Path

from .canonical import canonical_json
from .contract import VetaError, error
from .lock import locked

SESSION_TTL_S = 7 * 24 * 60 * 60


class Budget:
    """Counters in memory: the Engine's own, or one ask's."""

    def __init__(self, limits=None):
        limits = limits or {}
        self.calls = limits.get("calls")
        self.tokens = limits.get("tokens")
        self.calls_used = 0
        self.tokens_used = 0

    def exhausted(self):
        return (self.calls is not None and self.calls_used >= self.calls) or (
            self.tokens is not None and self.tokens_used >= self.tokens
        )

    def reserve(self):
        """Count a call before it starts; False, and nothing counted, when exhausted."""
        if self.exhausted():
            return False
        self.calls_used += 1
        return True

    def release(self):
        """Give back a call that did not start."""
        self.calls_used -= 1

    def charge_tokens(self, tokens):
        self.tokens_used += tokens


def _is_count(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _is_entry(entry):
    return isinstance(entry, dict) and all(_is_count(entry.get(key)) for key in ("calls", "tokens", "time"))


class SessionBudget:
    """A named session's counters in `<local>/sessions.json`, shared across processes.

    The same interface as `Budget`; every change is one hold of the lock, never held during a call.
    """

    def __init__(self, local, session, limits, clock):
        self.local = Path(local)
        self.path = self.local / "sessions.json"
        self.session = session
        self.limits = limits
        self.clock = clock

    def _read(self):
        """The live entries: a missing or damaged file means no charges."""
        try:
            state = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        if not isinstance(state, dict):
            return {}
        oldest = self.clock() - SESSION_TTL_S
        return {
            name: entry for name, entry in state.items() if _is_entry(entry) and entry["time"] >= oldest
        }

    def _entry(self, state):
        return state.get(self.session, {"calls": 0, "tokens": 0})

    def _write(self, state, calls, tokens):
        state[self.session] = {"calls": calls, "tokens": tokens, "time": self.clock()}
        tmp = self.path.with_name(f"{self.path.name}.{os.getpid()}.tmp")
        tmp.write_text(canonical_json(state) + "\n", encoding="utf-8")
        os.replace(tmp, self.path)

    def _add(self, calls, tokens):
        try:
            with locked(self.local):
                state = self._read()
                entry = self._entry(state)
                self._write(state, max(0, entry["calls"] + calls), entry["tokens"] + tokens)
        except OSError as exc:
            raise VetaError(error(f"cannot write sessions: {exc}")) from exc

    def reserve(self):
        """Check the limits and count a call in one step; False, and nothing written, when exhausted."""
        try:
            with locked(self.local):
                state = self._read()
                entry = self._entry(state)
                budget = Budget(self.limits)
                budget.calls_used, budget.tokens_used = entry["calls"], entry["tokens"]
                if not budget.reserve():
                    return False
                self._write(state, budget.calls_used, budget.tokens_used)
                return True
        except OSError as exc:
            raise VetaError(error(f"cannot write sessions: {exc}")) from exc

    def release(self):
        self._add(-1, 0)

    def charge_tokens(self, tokens):
        if tokens:
            self._add(0, tokens)
