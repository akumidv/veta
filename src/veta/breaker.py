"""The circuit-breaker: consecutive deferrals per model, kept in <local>/breaker.json (schemas/README.md)."""

import json
import os
from pathlib import Path

from .canonical import canonical_json
from .contract import VetaError, error


class Breaker:
    def __init__(self, path, clock):
        self.path = Path(path)
        self.clock = clock

    def _read(self):
        try:
            state = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            # The state is advisory: a missing or damaged file means every circuit is closed,
            # and the next change rewrites it whole.
            return {}
        return state if isinstance(state, dict) else {}

    def _write(self, state):
        tmp = self.path.with_name(f"{self.path.name}.{os.getpid()}.tmp")
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            tmp.write_text(canonical_json(state) + "\n", encoding="utf-8")
            os.replace(tmp, self.path)
        except OSError as exc:
            raise VetaError(error(f"cannot write breaker state: {exc}")) from exc

    def is_open(self, model_id, failures, pause_s):
        entry = self._read().get(model_id)
        if not isinstance(entry, dict) or entry.get("failures", 0) < failures:
            return False
        opened_at = entry.get("opened_at")
        return opened_at is not None and self.clock() - opened_at < pause_s

    def record_failure(self, model_id, failures):
        state = self._read()
        entry = state.get(model_id)
        count = entry.get("failures", 0) if isinstance(entry, dict) else 0
        count += 1
        opened_at = self.clock() if count >= failures else None
        state[model_id] = {"failures": count, "opened_at": opened_at}
        self._write(state)

    def record_success(self, model_id):
        state = self._read()
        if model_id in state:
            del state[model_id]
            self._write(state)
