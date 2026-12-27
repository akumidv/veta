"""R15 — an unlabelled ask can be labelled later, by a labeller outside the module."""

import json

import jsonschema
import pytest

from conftest import CHOICE_CONFIG, REPO, ask
from veta import Engine, VetaError

TWO_POINTS = CHOICE_CONFIG + """
[point."p.other"]
answer = {type = "binary"}
rule = {kind = "constant", value = true}
"""


def test_pending_lists_unlabelled(make_config, cli):
    config = make_config(TWO_POINTS)
    engine = Engine(config)
    assert engine.pending() == []
    assert cli(config, "pending", []) == (0, [])
    for n in range(1, 6):
        extra = {"artifact": "forge:PR-41", "subject": "session s turn 3", "session": "s"} if n == 3 else {}
        point = "p.other" if n == 5 else "report.is_defect"
        engine.ask(ask(point=point, ask_id=f"a-{n}", **extra))
    for n, source in ((1, "gate"), (4, "delegate")):
        engine.outcome({"schema": "veta.outcome", "ask_id": f"a-{n}", "label": "yes", "source": source})

    lines = engine.pending()
    assert [line["ask_id"] for line in lines] == ["a-2", "a-3", "a-5"]
    schema = json.loads((REPO / "schemas" / "pending.schema.json").read_text(encoding="utf-8"))
    for line in lines:
        jsonschema.validate(line, schema)
    journal = (config.parent / "r" / "journal.jsonl").read_text(encoding="utf-8").splitlines()
    assert lines[1] == {
        "schema": "veta.pending",
        "ask_id": "a-3",
        "point": "report.is_defect",
        "artifact": "forge:PR-41",
        "subject": "session s turn 3",
        "answer": "no",
        "case_hash": json.loads(journal[2])["case_hash"],
    }
    assert "artifact" not in lines[0] and "subject" not in lines[0]
    assert cli(config, "pending", []) == (0, lines)

    assert engine.pending("p.other") == [lines[2]]
    with pytest.raises(VetaError) as excinfo:
        engine.pending("p.none")
    assert excinfo.value.message == {"schema": "veta.error", "error": "unknown point: p.none"}


def test_pending_command_line(make_config):
    import subprocess
    import sys

    config = make_config(TWO_POINTS)
    Engine(config).ask(ask(point="p.other", ask_id="a-1"))

    def run(*args):
        proc = subprocess.run(
            [sys.executable, "-m", "veta.cli", "pending", *args, "--config", str(config)],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
        )
        return proc.returncode, [json.loads(line) for line in proc.stdout.splitlines()]

    code, out = run("p.other")
    assert (code, [line["ask_id"] for line in out]) == (0, ["a-1"])
    assert run("report.is_defect") == (0, [])
    assert run("p.none") == (2, [{"schema": "veta.error", "error": "unknown point: p.none"}])

    with open(config.parent / "r" / "journal.jsonl", "a", encoding="utf-8") as handle:
        handle.write('{"broken\n{}\n')
    code, out = run()
    assert code == 2
    assert out[0]["error"].startswith("broken line 2 in ")
