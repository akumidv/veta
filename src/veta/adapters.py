"""The closed set of adapters that reach a model: process, http, library (and the process launcher).

A failure is a `Deferral` carrying a fixed reason (schemas/README.md, Deferral): the engine turns it into
a deferred decider entry, never into a verdict for the run.
"""

import copy
import http.client
import os
import signal
import subprocess
import urllib.error
import urllib.request

from .canonical import canonical_json
from .config import resolve_command
from .contract import PREFIX, parse_json
from .rules import value_fits_type

REDACTED = "[redacted]"


class Deferral(Exception):
    """The model did not answer this ask. `started` is False when no call was made (nothing to charge)."""

    def __init__(self, reason, started=True, prompt=None):
        self.reason = reason
        self.started = started
        self.prompt = prompt
        super().__init__(reason)


def _is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def non_negative_int(value):
    """The value as an int when it is a non-negative whole number, else None."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if isinstance(value, float) and not value.is_integer():
        return None
    return int(value) if value >= 0 else None


def parse_answer(payload, answer_type):
    """A `veta.answer` from a model, checked against the point's type; raises Deferral."""
    if not isinstance(payload, dict) or payload.get("schema") != f"{PREFIX}.answer":
        raise Deferral("not a veta.answer")
    if "answer" not in payload:
        raise Deferral("no answer")
    value = payload["answer"]
    try:
        fits = value_fits_type(value, answer_type)
    except TypeError:
        fits = False
    if not fits:
        raise Deferral(f"answer does not fit type {answer_type['type']}")
    result = {"status": "ok", "answer": value}
    if "confidence" in payload:
        confidence = payload["confidence"]
        if not _is_number(confidence) or not 0 <= confidence <= 1:
            raise Deferral("invalid confidence")
        result["confidence"] = confidence
    if "interval" in payload:
        interval = payload["interval"]
        if not isinstance(interval, list) or len(interval) != 2 or not all(_is_number(v) for v in interval):
            raise Deferral("invalid interval")
        result["interval"] = interval
    if "cost" in payload:
        cost = payload["cost"]
        if not isinstance(cost, dict):
            raise Deferral("invalid cost")
        if "tokens" in cost:
            tokens = non_negative_int(cost["tokens"])
            if tokens is None:
                raise Deferral("invalid cost")
            result["tokens"] = tokens
    if isinstance(payload.get("explain"), str):
        result["explain"] = payload["explain"]
    return result


def _loads(text):
    try:
        return parse_json(text.strip())
    except ValueError as exc:
        raise Deferral("not JSON") from exc


def _kill_group(proc):
    # The leader runs in its own session, so killing the group also reaches `sh` children
    # that would otherwise keep the pipe open.
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    proc.communicate()


def run_process(command, line, timeout_s):
    """Run `command` with `line` on stdin; return its stdout text. Raises Deferral."""
    try:
        proc = subprocess.Popen(
            command,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
    except OSError as exc:
        raise Deferral("cannot start process") from exc
    try:
        out, _ = proc.communicate((line + "\n").encode("utf-8"), timeout=timeout_s)
    except subprocess.TimeoutExpired:
        _kill_group(proc)
        raise Deferral("timeout") from None
    if proc.returncode != 0:
        raise Deferral(f"exit code {proc.returncode}")
    return out.decode("utf-8", errors="replace")


class ProcessCaller:
    def __init__(self, model, base):
        self.command = resolve_command(base, model["command"])
        self.timeout_s = model.get("timeout_s", 10)

    def call(self, ask, point_id, point):
        out = run_process(self.command, canonical_json(ask), self.timeout_s)
        return parse_answer(_loads(out), point["answer"])


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    # A redirect would carry the Authorization header to another host.
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class HttpCaller:
    def __init__(self, model):
        self.url = model["url"]
        self.timeout_s = model.get("timeout_s", 10)
        self.api_key_env = model.get("api_key_env")

    def _post(self, body, headers):
        request = urllib.request.Request(self.url, data=body, headers=headers, method="POST")
        try:
            with urllib.request.build_opener(_NoRedirect).open(request, timeout=self.timeout_s) as response:
                if not 200 <= response.status < 300:
                    raise Deferral(f"HTTP {response.status}")
                return response.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as exc:
            raise Deferral(f"HTTP {exc.code}") from None
        except TimeoutError:
            raise Deferral("timeout") from None
        except urllib.error.URLError as exc:
            # A connect timeout arrives wrapped in URLError.
            raise Deferral("timeout" if isinstance(exc.reason, TimeoutError) else "connection failed") from None
        except (OSError, ValueError, http.client.HTTPException):
            # ValueError: http.client refuses a header value; its message would quote the secret.
            raise Deferral("connection failed") from None

    def call(self, ask, point_id, point):
        headers = {"Content-Type": "application/json"}
        secret = None
        if self.api_key_env:
            secret = os.environ.get(self.api_key_env)
            if not secret:
                raise Deferral(f"missing secret {self.api_key_env}", started=False)
            headers["Authorization"] = f"Bearer {secret}"
        text = self._post(canonical_json(ask).encode("utf-8"), headers)
        result = parse_answer(_loads(text), point["answer"])
        if secret and "explain" in result:
            result["explain"] = result["explain"].replace(secret, REDACTED)
        return result


class LibraryCaller:
    def __init__(self, obj):
        self.obj = obj

    def call(self, ask, point_id, point):
        try:
            payload = self.obj.ask(copy.deepcopy(ask))
        except Exception as exc:
            raise Deferral(f"library error: {exc}") from exc
        return parse_answer(payload, point["answer"])


class ProcessLauncher:
    """The `[launcher] command`: stdin one JSON line {target, prompt}, stdout text or {text, tokens}."""

    def __init__(self, table, base):
        self.command = resolve_command(base, table["command"])
        self.timeout_s = table.get("timeout_s", 30)

    def __call__(self, target, prompt):
        out = run_process(self.command, canonical_json({"target": target, "prompt": prompt}), self.timeout_s)
        try:
            payload = parse_json(out.strip())
        except ValueError:
            return out
        if isinstance(payload, dict) and isinstance(payload.get("text"), str):
            return payload
        return out
