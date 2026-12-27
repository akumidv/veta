"""Generate conformance/vectors/validator/cases.json: schema-subset instances
with their validity judged by jsonschema (Draft 2020-12).

Run: .venv/bin/python conformance/vectors/validator/generate.py
The node validator (js/validate.mjs) must agree on every case
(js/contract.test.mjs::test_validator_agrees_with_jsonschema); node has no
packages, so the reference judgement is frozen into this fixture.
"""

import json
from pathlib import Path

import jsonschema

HERE = Path(__file__).resolve().parent
SCHEMAS = HERE.parents[2] / "schemas"


def ask(**extra):
    message = {"schema": "veta.ask", "point": "report.is_defect", "case": {}}
    message.update(extra)
    return message


INSTANCES = {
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


def main():
    cases = []
    for name, instances in INSTANCES.items():
        schema = json.loads((SCHEMAS / f"{name}.schema.json").read_text(encoding="utf-8"))
        checker = jsonschema.Draft202012Validator(schema)
        for instance in instances:
            cases.append({"schema": name, "instance": instance, "valid": checker.is_valid(instance)})
    out = HERE / "cases.json"
    out.write_text(
        json.dumps(
            {
                "description": (
                    "Schema-subset instances with validity judged by jsonschema Draft 2020-12; "
                    "each implementation's own validator must agree."
                ),
                "cases": cases,
            },
            ensure_ascii=True,
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )
    print(f"wrote {out} ({len(cases)} cases)")


if __name__ == "__main__":
    main()