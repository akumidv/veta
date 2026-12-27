"""R7.3 — the prompt-v1 template and the parse of the launcher's text."""

import pytest

from veta.adapters import Deferral
from veta.llm import build_prompt, parse_text

CASE = {"text": "boom", "facts": {"severity": 4, "b": 1}, "features": {"len": 3}}

PROMPTS = [
    (
        {"question": "Is it?", "answer": {"type": "choice", "values": ["yes", "no"]}},
        "Question: Is it?\nAnswer type: choice\nAllowed values: yes, no\nText: boom\n"
        'Facts: {"b":1,"severity":4}\nFeatures: {"len":3}\nReply with the answer on one line.',
    ),
    (
        {"answer": {"type": "binary"}, "reads": ["features", "text"]},
        "Question: p.id\nAnswer type: binary\nAllowed values: yes, no\nText: boom\n"
        'Features: {"len":3}\nReply with the answer on one line.',
    ),
    (
        {"question": "How many?", "answer": {"type": "number"}, "reads": ["facts"]},
        'Question: How many?\nAnswer type: number\nAllowed values: a number\nFacts: {"b":1,"severity":4}\n'
        "Reply with the answer on one line.",
    ),
    (
        {"question": "Odds?", "answer": {"type": "probability"}, "reads": []},
        "Question: Odds?\nAnswer type: probability\nAllowed values: a number from 0 to 1\n"
        "Reply with the answer on one line.",
    ),
    (
        {"question": "Order?", "answer": {"type": "ranking", "items": ["b", "a"]}, "reads": ["text"]},
        'Question: Order?\nAnswer type: ranking\nAllowed values: a JSON array that is an ordering of ["b","a"]\n'
        "Text: boom\nReply with the answer on one line.",
    ),
]


@pytest.mark.parametrize("point,expected", PROMPTS)
def test_prompt_v1_golden(point, expected):
    assert build_prompt("p.id", point, CASE) == expected


def test_prompt_skips_absent_blocks():
    point = {"question": "Q", "answer": {"type": "binary"}}
    assert build_prompt("p", point, {"facts": {}}) == (
        "Question: Q\nAnswer type: binary\nAllowed values: yes, no\nFacts: {}\nReply with the answer on one line."
    )


CHOICE = {"type": "choice", "values": ["Yes", "no"]}
RANKING = {"type": "ranking", "items": ["a", "b", "c"]}

PARSES = [
    (CHOICE, "yes", "Yes"),
    (CHOICE, "\n  **NO.**\nmore", "no"),
    (CHOICE, '"Yes"!', "Yes"),
    (CHOICE, "maybe", None),
    (CHOICE, "yes, because", None),
    ({"type": "binary"}, "Yes.", True),
    ({"type": "binary"}, "FALSE", False),
    ({"type": "binary"}, "(no)", False),
    ({"type": "binary"}, "perhaps", None),
    ({"type": "number"}, "about -3.5e2 units, or 4", -350.0),
    ({"type": "number"}, "7", 7.0),
    ({"type": "number"}, "none", None),
    ({"type": "number"}, "1e999", None),
    ({"type": "probability"}, "0.25", 0.25),
    ({"type": "probability"}, "p = 1", 1.0),
    ({"type": "probability"}, "1.5", None),
    ({"type": "probability"}, "-0.1", None),
    (RANKING, '["c","a","b"]', ["c", "a", "b"]),
    (RANKING, '["a","b"]', None),
    (RANKING, "c, a, b", None),
    (RANKING, '["a","a","b"]', None),
    (CHOICE, "", None),
    (CHOICE, "  \n \n", None),
]


@pytest.mark.parametrize("answer_type,text,expected", PARSES)
def test_parse_table(answer_type, text, expected):
    if expected is None:
        with pytest.raises(Deferral) as excinfo:
            parse_text(text, answer_type)
        assert excinfo.value.reason == "unparsable"
    else:
        assert parse_text(text, answer_type) == expected
