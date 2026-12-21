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