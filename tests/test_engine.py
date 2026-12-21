"""R3, R4 — the rule always holds; several deciders; every answer type."""

import json
import subprocess
import sys

import jsonschema

from conftest import REPO, ask

KNN_CONFIG = """\
schema = "veta.config"

[stores]
local = "r"

[models."knn-lexical:default"]
kind = "knn-lexical"

[point."report.is_defect"]
question = "Is this report a real defect?"
answer = {type = "choice", values = ["yes", "no"]}
rule = {kind = "constant", value = "no"}
deciders = ["knn-lexical:default"]
champion = "knn-lexical:default"
"""

CASES = "\n".join(
    json.dumps({"case_hash": f"sha256:{i:016x}", "text": text, "label": label, "source": "gate"})
    for i, (text, label) in enumerate(
        [
            ("the loop reads the file twice when the cache is cold", "yes"),
            ("the loop reads the file twice when the cache is warm", "yes"),
            ("the loop reads the file twice on a cold start", "yes"),
            ("a loop that reads the file twice with a cold cache", "yes"),
            ("the pricing model reads the market", "no"),
        ]
    )
) + "\n"


def test_core_standard_library_only(tmp_path, make_config):
    config = make_config(KNN_CONFIG, files={"r/cases/report.is_defect.jsonl": CASES})
    code = (
        "import sys\n"
        f"sys.path.insert(0, {str(REPO / 'src')!r})\n"
        f"sys.argv = ['veta', 'ask', '--config', {str(config)!r}]\n"
        "from veta.cli import main\n"
        "sys.exit(main())\n"
    )
    proc = subprocess.run(
        [sys.executable, "-I", "-S", "-c", code],
        input=json.dumps(ask(case={"text": "the loop reads the file twice when the cache is cold"})) + "\n",
        capture_output=True,
        text=True,
        cwd=tmp_path,
    )
    assert proc.returncode == 0, proc.stderr
    answer = json.loads(proc.stdout)
    assert answer["answer"] == "yes"
    assert answer["answered_by"]["decider"] == "knn-lexical"


def test_local_challengers_every_ask(make_config, cli):
    config = make_config(KNN_CONFIG, files={"r/cases/report.is_defect.jsonl": CASES})
    for _ in range(3):
        code, out = cli(config, "ask", [ask(case={"text": "the loop reads the file twice"})])
        assert code == 0
        knn = [entry for entry in out[0]["deciders"] if entry["decider"] == "knn-lexical"]
        assert len(knn) == 1
        assert knn[0]["status"] == "ok"
        assert knn[0]["answer"] == "yes"


def test_answer_types(make_config, cli):
    text = """\
schema = "veta.config"

[stores]
local = "r"

[point."p.choice"]
answer = {type = "choice", values = ["yes", "no"]}
rule = {kind = "constant", value = "yes"}

[point."p.binary"]
answer = {type = "binary"}
rule = {kind = "constant", value = true}

[point."p.number"]
answer = {type = "number"}
rule = {kind = "constant", value = 3.5}

[point."p.probability"]
answer = {type = "probability"}
rule = {kind = "constant", value = 0.7}

[point."p.ranking"]
answer = {type = "ranking", items = ["a", "b", "c"]}
rule = {kind = "constant", value = ["b", "c", "a"]}
"""
    config = make_config(text)
    expected = {
        "p.choice": "yes",
        "p.binary": True,
        "p.number": 3.5,
        "p.probability": 0.7,
        "p.ranking": ["b", "c", "a"],
    }
    schema = json.loads((REPO / "schemas" / "answer.schema.json").read_text(encoding="utf-8"))
    code, out = cli(config, "ask", [ask(point=point) for point in expected])
    assert code == 0
    assert len(out) == len(expected)
    for answer in out:
        jsonschema.validate(answer, schema)
        assert answer["answer"] == expected[answer["point"]]
        assert answer["rule_answer"] == expected[answer["point"]]