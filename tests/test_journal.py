"""R6 — the journal joins the outcome by ask_id and stores no case."""

import json
import re

import jsonschema
import pytest

from conftest import REPO, ask
from test_engine import CASES, KNN_CONFIG
from veta import VetaError
from veta.journal import read_lines


def test_journal_lines(make_config, cli):
    config = make_config()
    asks = [ask(case={"features": {"severity": n}}) for n in (1, 3, 5)]
    code, out = cli(config, "ask", asks)
    assert code == 0
    lines = read_lines(config.parent / "r" / "journal.jsonl")
    assert len(lines) == 3
    schema = json.loads((REPO / "schemas" / "journal.schema.json").read_text(encoding="utf-8"))
    for line, answer in zip(lines, out):
        jsonschema.validate(line, schema)
        assert line["ask_id"] == answer["ask_id"]
        assert re.fullmatch(r"sha256:[0-9a-f]{16}", line["state_hash"])
        assert re.fullmatch(r"sha256:[0-9a-f]{16}", line["case_hash"])
        assert line["answer"] == answer["answer"]
        assert line["champion"] == "rule"
        assert line["deciders"][0]["decider"] == "rule"
        assert line["deciders"][0]["status"] == "ok"
    assert len({line["state_hash"] for line in lines}) == 1
    assert len({line["case_hash"] for line in lines}) == 3


def test_journal_has_no_case(make_config, cli):
    config = make_config()
    case = {
        "text": "zebra-quux secret text",
        "features": {"severity": 3, "magic": 1234.5},
        "facts": {"channel": "flurb-channel"},
    }
    code, out = cli(config, "ask", [ask(case=case)])
    assert code == 0
    content = (config.parent / "r" / "journal.jsonl").read_text(encoding="utf-8")
    for marker in ("zebra-quux", "flurb-channel", "1234.5", "severity", "features", "facts", "text"):
        assert marker not in content


def test_outcome_labels_ask(make_config, cli):
    config = make_config()
    code, out = cli(config, "ask", [ask(ask_id="a-join", case={"features": {"severity": 4}})])
    assert code == 0
    outcome = {"schema": "veta.outcome", "ask_id": "a-join", "label": "yes", "source": "gate"}
    code, out = cli(config, "outcome", [outcome])
    assert code == 0
    assert out == []
    lines = read_lines(config.parent / "r" / "outcomes.jsonl")
    assert len(lines) == 1
    assert lines[0]["ask_id"] == "a-join"
    assert lines[0]["label"] == "yes"
    assert lines[0]["source"] == "gate"
    assert "time" in lines[0]

    # A numeric outcome carries its value; an unknown ask_id is accepted (late outcomes).
    numeric = {"schema": "veta.outcome", "ask_id": "a-late", "value": 2.5, "source": "verifier"}
    code, out = cli(config, "outcome", [numeric])
    assert code == 0
    lines = read_lines(config.parent / "r" / "outcomes.jsonl")
    assert lines[1]["value"] == 2.5
    assert lines[1]["ask_id"] == "a-late"


def test_torn_tail(tmp_path):
    path = tmp_path / "journal.jsonl"
    good = {"schema": "veta.journal", "ask_id": "a-1"}
    path.write_text(json.dumps(good) + "\n" + json.dumps(good) + "\n" + '{"schema": "veta.jou', encoding="utf-8")
    assert len(read_lines(path)) == 2

    path.write_text(json.dumps(good) + "\n" + '{"broken' + "\n" + json.dumps(good) + "\n", encoding="utf-8")
    with pytest.raises(VetaError):
        read_lines(path)


def test_append_after_torn_tail(make_config, cli):
    config = make_config()
    code, _ = cli(config, "ask", [ask(ask_id="a-1", case={"features": {"severity": 1}})])
    assert code == 0
    journal = config.parent / "r" / "journal.jsonl"
    with open(journal, "a", encoding="utf-8") as handle:
        handle.write('{"schema": "veta.jou')
    code, _ = cli(
        config,
        "ask",
        [
            ask(ask_id="a-2", case={"features": {"severity": 2}}),
            ask(ask_id="a-3", case={"features": {"severity": 4}}),
        ],
    )
    assert code == 0
    lines = read_lines(journal)
    assert [line["ask_id"] for line in lines] == ["a-1", "a-2", "a-3"]


def test_state_hash_ignores_other_models(make_config, cli):
    files = {"r/cases/report.is_defect.jsonl": CASES}
    message = ask(case={"text": "the loop reads the file twice"})
    base = make_config(KNN_CONFIG, files=files, folder="base")
    extra_model = KNN_CONFIG + '\n[models."knn-lexical:other"]\nkind = "knn-lexical"\nk = 3\n'
    extra = make_config(extra_model, files=files, folder="extra")
    for config in (base, extra):
        code, _ = cli(config, "ask", [message])
        assert code == 0
    hashes = [
        read_lines(config.parent / "r" / "journal.jsonl")[0]["state_hash"]
        for config in (base, extra)
    ]
    assert hashes[0] == hashes[1]

    # The point's own model config does change the hash.
    own = KNN_CONFIG.replace('kind = "knn-lexical"', 'kind = "knn-lexical"\nk = 2')
    changed = make_config(own, files=files, folder="changed")
    code, _ = cli(changed, "ask", [message])
    assert code == 0
    assert read_lines(changed.parent / "r" / "journal.jsonl")[0]["state_hash"] != hashes[0]