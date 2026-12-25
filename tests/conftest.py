import json
import subprocess
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]

CHOICE_CONFIG = """\
schema = "veta.config"

[stores]
local = "r"

[point."report.is_defect"]
question = "Is this report a real defect?"
answer = {type = "choice", values = ["yes", "no"]}
rule = {kind = "threshold", fact = "severity", at_least = 3, then = "yes", else = "no"}
"""


@pytest.fixture
def make_config(tmp_path):
    def make(text=CHOICE_CONFIG, files=None, folder="conf"):
        conf = tmp_path / folder
        conf.mkdir(parents=True, exist_ok=True)
        config = conf / "config.toml"
        config.write_text(text, encoding="utf-8")
        for rel, content in (files or {}).items():
            path = conf / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content, encoding="utf-8")
        return config

    return make


@pytest.fixture
def cli():
    def run(config, command, lines, cwd=None):
        stdin = "".join(
            (line if isinstance(line, str) else json.dumps(line, ensure_ascii=False)) + "\n"
            for line in lines
        )
        proc = subprocess.run(
            [sys.executable, "-m", "veta.cli", command, "--config", str(config)],
            input=stdin,
            capture_output=True,
            text=True,
            cwd=cwd,
        )
        out = [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]
        return proc.returncode, out

    return run


def ask(point="report.is_defect", case=None, **extra):
    message = {"schema": "veta.ask", "point": point, "case": case if case is not None else {}}
    message.update(extra)
    return message


def without_cost(answer):
    answer = dict(answer)
    answer["deciders"] = [
        {k: v for k, v in entry.items() if k != "cost"} for entry in answer["deciders"]
    ]
    return answer

POINT_HEAD = """\
schema = "veta.config"

[stores]
local = "r"
"""


def point_config(models, deciders, champion=None, answer='{type = "choice", values = ["yes", "no"]}', rule_value='"no"', extra="", head=""):
    """A config with one point `report.is_defect` deciding by `models` (TOML text of [models.*] tables)."""
    names = ", ".join(f'"{name}"' for name in deciders)
    lines = [POINT_HEAD + head, models, '[point."report.is_defect"]', f"answer = {answer}"]
    lines.append(f'rule = {{kind = "constant", value = {rule_value}}}')
    lines.append(f"deciders = [{names}]")
    if champion:
        lines.append(f'champion = "{champion}"')
    lines.append(extra)
    return "\n".join(lines) + "\n"


class FakeLibrary:
    """A library model: `plan` is a list of answers; an Exception in it is raised, then the last item repeats."""

    def __init__(self, plan, tokens=None):
        self.plan = list(plan)
        self.tokens = tokens
        self.calls = []

    def ask(self, ask):
        self.calls.append(ask)
        item = self.plan.pop(0) if len(self.plan) > 1 else self.plan[0]
        if isinstance(item, Exception):
            raise item
        payload = {"schema": "veta.answer", "ask_id": ask["ask_id"], "point": ask["point"], "answer": item}
        if self.tokens is not None:
            payload["cost"] = {"tokens": self.tokens}
        return payload


class FakeServer:
    def __init__(self, responses):
        import http.server
        import threading

        self.responses = list(responses)
        self.requests = []
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("Content-Length", 0))
                outer.requests.append({"headers": dict(self.headers), "body": self.rfile.read(length).decode()})
                spec = outer.responses.pop(0) if len(outer.responses) > 1 else outer.responses[0]
                if spec.get("delay_s"):
                    import time

                    time.sleep(spec["delay_s"])
                body = spec.get("body", "").encode()
                try:
                    self.send_response(spec.get("status", 200))
                    for key, value in spec.get("headers", {}).items():
                        self.send_header(key, value)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                except OSError:
                    pass  # the client gave up (a timeout test)

            def log_message(self, *args):
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.url = f"http://127.0.0.1:{self.port}/ask"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


@pytest.fixture
def fake_server():
    servers = []

    def make(responses):
        servers.append(FakeServer(responses))
        return servers[-1]

    yield make
    for server in servers:
        server.close()


def answer_body(answer, **extra):
    return json.dumps({"schema": "veta.answer", "answer": answer, **extra})
