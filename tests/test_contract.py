"""R1 — the contract is JSON named by kind, validated at the boundary."""

import json
import re

import jsonschema
import pytest

from conftest import REPO, FakeLibrary, ask, point_config, without_cost
from veta import Engine, VetaError
from veta.contract import parse_json
from veta.validate import load_schema, validate


def test_cli_round_trip(make_config, cli):
    config = make_config()
    code, out = cli(config, "ask", [ask(case={"features": {"severity": 3}})])
    assert code == 0
    assert len(out) == 1
    answer = out[0]
    schema = json.loads((REPO / "schemas" / "answer.schema.json").read_text(encoding="utf-8"))
    jsonschema.validate(answer, schema)
    assert answer["schema"] == "veta.answer"
    assert answer["answer"] == "yes"
    assert answer["rule_answer"] == "yes"
    assert answer["deciders"][0]["decider"] == "rule"
    assert answer["deciders"][0]["status"] == "ok"


def test_unknown_kind_refused(make_config, cli):
    config = make_config()
    code, out = cli(config, "ask", [{"schema": "veta.question", "point": "report.is_defect"}])
    assert code == 2
    assert out[0]["schema"] == "veta.error"
    assert "veta.question" in out[0]["error"]


def test_ask_id_made(make_config, cli):
    config = make_config()
    code, out = cli(config, "ask", [ask()])
    assert code == 0
    assert re.fullmatch(r"a-[0-9a-f]{12}", out[0]["ask_id"])


def test_parse_int_beyond_double_refused():
    for line in (
        '{"schema":"veta.ask","point":"p","case":{"features":{"n":9007199254740993}}}',
        '{"schema":"veta.ask","point":"p","case":{},"budget":{"calls":9007199254740993}}',
        '{"schema":"veta.outcome","ask_id":"a-1","value":-9007199254740993,"source":"v"}',
    ):
        with pytest.raises(ValueError, match=r"beyond 2\^53"):
            parse_json(line)
    assert parse_json('{"n":9007199254740992}')["n"] == 2**53


def test_api_equals_cli(make_config, cli):
    config = make_config()
    message = ask(ask_id="a-fixed", case={"facts": {"severity": "4"}})
    code, out = cli(config, "ask", [message])
    assert code == 0
    # a journal of its own: the id is already in the first one
    from_api = Engine(make_config(folder="api")).ask(message)
    assert without_cost(from_api) == without_cost(out[0])


def test_unknown_field_ignored(make_config, cli):
    config = make_config()
    plain = ask(ask_id="a-fixed", case={"features": {"severity": 1}})
    extra = dict(plain, priority="high")
    code, out = cli(config, "ask", [plain])
    assert code == 0
    # a journal of its own: the id is already in the first one
    code, other = cli(make_config(folder="extra"), "ask", [extra])
    assert code == 0
    assert without_cost(out[0]) == without_cost(other[0])


def test_validator_agrees_with_jsonschema():
    instances = {
        "ask": [
            ask(),
            ask(case={"text": "t", "features": {"n": 1}, "facts": {"f": "s"}}, budget={"calls": 2}),
            {"schema": "veta.ask", "point": "p"},
            {"schema": "veta.other", "point": "p", "case": {}},
            ask(case={"features": []}),
            ask(want={"explain": "yes"}),
        ],
        "answer": [
            {
                "schema": "veta.answer", "ask_id": "a-1", "point": "p", "answer": "yes",
                "answered_by": {"decider": "rule", "model": "rule", "params": "default"},
                "rule_answer": "no",
                "deciders": [{"decider": "rule", "answer": "no", "status": "ok", "cost": {"ms": 0}}],
            },
            {
                "schema": "veta.answer", "ask_id": "a-1", "point": "p", "answer": True,
                "confidence": 1.5,
                "answered_by": {"decider": "rule", "model": "rule", "params": "default"},
                "rule_answer": False, "deciders": [],
            },
            {
                "schema": "veta.answer", "ask_id": "a-1", "point": "p", "answer": 2,
                "interval": [1, 3],
                "answered_by": {"decider": "rule", "model": "rule"},
                "rule_answer": 2, "deciders": [{"decider": "rule", "status": "wrong"}],
            },
        ],
        "outcome": [
            {"schema": "veta.outcome", "ask_id": "a-1", "label": "yes", "source": "gate"},
            {"schema": "veta.outcome", "ask_id": "a-1", "value": 2.5, "source": "verifier"},
            {"schema": "veta.outcome", "ask_id": "a-1", "source": "owner"},
            {"schema": "veta.outcome", "ask_id": "a-1", "label": True, "source": "boss"},
            {"schema": "veta.outcome", "label": "yes", "source": "gate"},
        ],
        "error": [
            {"schema": "veta.error", "error": "unknown kind: veta.question"},
            {"schema": "veta.error", "error": "x", "ask_id": "a-1"},
            {"schema": "veta.error"},
            {"schema": "veta.answer", "error": "x"},
        ],
        "config": [
            {"schema": "veta.config", "stores": {"local": "r"}},
            {"schema": "veta.config", "stores": {}},
            {"schema": "veta.config"},
            {"schema": "veta.config", "stores": {"local": 3}},
        ],
        "point": [
            {"answer": {"type": "choice", "values": ["yes", "no"]},
             "rule": {"kind": "constant", "value": "yes"}},
            {"answer": {"type": "binary"}, "rule": {"kind": "constant", "value": True}},
            {"answer": {"type": "wrong"}, "rule": {"kind": "constant", "value": 1}},
            {"answer": {"type": "number"}},
        ],
        "journal": [
            {
                "schema": "veta.journal", "ask_id": "a-1", "point": "p",
                "time": "2026-01-01T00:00:00Z",
                "state_hash": "sha256:0123456789abcdef", "case_hash": "sha256:0123456789abcdef",
                "answer": "yes",
                "answered_by": {"decider": "rule", "model": "rule", "params": "default"},
                "champion": "rule",
                "deciders": [{"decider": "rule", "answer": "yes", "status": "ok", "cost": {"ms": 0}}],
            },
            {
                "schema": "veta.journal", "ask_id": "a-1", "point": "p",
                "time": "2026-01-01T00:00:00Z",
                "state_hash": "sha256:0123456789abcdef", "case_hash": "sha256:0123456789abcdef",
                "answer": "yes", "champion": "rule", "deciders": [],
            },
        ],
    }
    for name, cases in instances.items():
        schema = load_schema(name)
        checker = jsonschema.Draft202012Validator(schema)
        for instance in cases:
            assert (not validate(instance, schema)) == checker.is_valid(instance), (name, instance)

def test_repeated_ask_id_refused(make_config, cli):
    models = '[models."m"]\nkind = "math"\nadapter = "library"\n'
    config = make_config(point_config(models, ["m"]))
    fake = FakeLibrary(["yes"])
    engine = Engine(config, adapters={"m": fake})
    message = ask(ask_id="a-1")
    engine.ask(message)
    journal = config.parent / "r" / "journal.jsonl"
    before = journal.read_bytes()
    for other in (engine, Engine(config, adapters={"m": fake})):
        with pytest.raises(VetaError) as excinfo:
            other.ask(message)
        assert excinfo.value.message == {"schema": "veta.error", "error": "repeated ask_id: a-1", "ask_id": "a-1"}
    assert len(fake.calls) == 1
    assert journal.read_bytes() == before

    # another process
    plain = make_config(folder="plain")
    assert cli(plain, "ask", [message])[0] == 0
    code, out = cli(plain, "ask", [message])
    assert (code, out[0]["error"]) == (2, "repeated ask_id: a-1")
