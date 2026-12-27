// R7.3 — the prompt (prompt-v1) and the parsing of launcher text. Twin of tests/test_llm.py.

import { test } from "node:test";
import assert from "node:assert/strict";

import { buildPrompt, parseAnswerValue } from "./llm.mjs";

const CASE = { text: "boom", facts: { severity: "4" }, features: { n: 1, a: 2 } };

function point(answer, extra = {}) {
  return { answer, ...extra };
}

test("test_prompt_v1_golden", () => {
  const full = [
    "Question: Is this report a real defect?",
    "Answer type: choice",
    "Allowed values: yes, no",
    "Text: boom",
    'Facts: {"severity":"4"}',
    'Features: {"a":2,"n":1}',
    "Reply with the answer on one line.",
  ].join("\n");
  const choice = point({ type: "choice", values: ["yes", "no"] }, { question: "Is this report a real defect?" });
  assert.equal(buildPrompt("p.choice", choice, CASE), full);

  // no question: the point id; reads absent means all three
  assert.equal(
    buildPrompt("p.binary", point({ type: "binary" }), CASE),
    [
      "Question: p.binary",
      "Answer type: binary",
      "Allowed values: yes, no",
      "Text: boom",
      'Facts: {"severity":"4"}',
      'Features: {"a":2,"n":1}',
      "Reply with the answer on one line.",
    ].join("\n")
  );

  // the order is fixed whatever the order of `reads`; absent parts are left out
  assert.equal(
    buildPrompt("p.number", point({ type: "number" }, { reads: ["features", "text"] }), { text: "boom", features: { n: 1 } }),
    [
      "Question: p.number",
      "Answer type: number",
      "Allowed values: a number",
      "Text: boom",
      'Features: {"n":1}',
      "Reply with the answer on one line.",
    ].join("\n")
  );
  assert.equal(
    buildPrompt("p.prob", point({ type: "probability" }, { reads: ["facts"] }), CASE),
    [
      "Question: p.prob",
      "Answer type: probability",
      "Allowed values: a number from 0 to 1",
      'Facts: {"severity":"4"}',
      "Reply with the answer on one line.",
    ].join("\n")
  );
  assert.equal(
    buildPrompt("p.rank", point({ type: "ranking", items: ["b", "a"] }, { reads: [] }), CASE),
    [
      "Question: p.rank",
      "Answer type: ranking",
      'Allowed values: a JSON array that is an ordering of ["b","a"]',
      "Reply with the answer on one line.",
    ].join("\n")
  );
});

test("test_launcher_text_parsing", () => {
  const choice = { type: "choice", values: ["Yes", "no", "maybe so"] };
  const ranking = { type: "ranking", items: ["a", "b", "c"] };
  const table = [
    [choice, "yes", "Yes"],
    [choice, "  \n\n  'NO'.  \nsecond line", "no"],
    [choice, "**maybe so**!", "maybe so"],
    [choice, "(Yes)", "Yes"],
    [choice, "I think yes", undefined],
    [choice, "", undefined],
    [{ type: "binary" }, "Yes.", true],
    [{ type: "binary" }, "FALSE", false],
    [{ type: "binary" }, "true!", true],
    [{ type: "binary" }, "maybe", undefined],
    [{ type: "number" }, "about -3.5e2 units", -350],
    [{ type: "number" }, "7", 7],
    [{ type: "number" }, "no digits", undefined],
    [{ type: "probability" }, "p = 0.25 (roughly 0.9)", 0.25],
    [{ type: "probability" }, "1.5", undefined],
    [{ type: "probability" }, "-0.1", undefined],
    [ranking, '["c","a","b"]', ["c", "a", "b"]],
    [ranking, '["a","b"]', undefined],
    [ranking, '["a","b","x"]', undefined],
    [ranking, "c, a, b", undefined],
  ];
  for (const [type, text, expected] of table) {
    assert.deepEqual(parseAnswerValue(text, type), expected, `${type.type}: ${JSON.stringify(text)}`);
  }
});
