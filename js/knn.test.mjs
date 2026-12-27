// R4.3 — lexical kNN answers from labelled cases, node built-ins only.
// Twin of tests/test_knn.py.

import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import { loadCases, tokens } from "./knn.mjs";
import { CASES, KNN_CONFIG, REPO, ask, cli, makeConfig, workspace } from "./support.mjs";

test("test_lexical_knn", (t) => {
  const root = workspace(t);
  const config = makeConfig(root, { text: KNN_CONFIG, files: { "r/cases/report.is_defect.jsonl": CASES } });
  const nearDuplicate = ask({
    case: { text: "the loop reads the file twice when the cache is cold" },
    want: { explain: true },
  });
  let [code, out] = cli(config, "ask", [nearDuplicate]);
  assert.equal(code, 0);
  let answer = out[0];
  assert.equal(answer.answer, "yes");
  assert.equal(answer.confidence, 0.8);
  assert.deepEqual(answer.answered_by, {
    decider: "knn-lexical", model: "knn-lexical:default", params: "default",
  });
  assert.equal(answer.rule_answer, "no");
  assert.equal(answer.explain, "4 of 5 nearest labelled cases say yes (k=5)");

  // No labelled cases: the kNN is skipped and the rule answers.
  const empty = makeConfig(root, { text: KNN_CONFIG, folder: "empty" });
  [code, out] = cli(empty, "ask", [nearDuplicate]);
  assert.equal(code, 0);
  answer = out[0];
  assert.equal(answer.answer, "no");
  assert.equal(answer.answered_by.decider, "rule");
  const knn = answer.deciders[1];
  assert.equal(knn.status, "skipped");
  assert.equal(knn.reason, "no labelled cases");

  // Cases exist but none shares a token: no neighbour.
  [code, out] = cli(config, "ask", [ask({ case: { text: "completely unrelated vocabulary" } })]);
  assert.equal(code, 0);
  assert.equal(out[0].deciders[1].status, "skipped");
  assert.equal(out[0].deciders[1].reason, "no neighbour");
  assert.equal(out[0].answered_by.decider, "rule");

  // k is overridden by the model table.
  const k2 = KNN_CONFIG.replace('kind = "knn-lexical"', 'kind = "knn-lexical"\nk = 2');
  const configK2 = makeConfig(root, {
    text: k2,
    files: { "r/cases/report.is_defect.jsonl": CASES },
    folder: "k2",
  });
  [code, out] = cli(configK2, "ask", [nearDuplicate]);
  assert.equal(code, 0);
  assert.equal(out[0].confidence, 1.0);
  assert.equal(out[0].explain, "2 of 2 nearest labelled cases say yes (k=2)");
});

test("test_case_cache_torn_tail", (t) => {
  const root = workspace(t);
  const file = path.join(root, "cases", "p.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, CASES + '{"case_hash": "sha256:0', "utf8");
  assert.equal(loadCases(root, "p").length, 5);
});

test("test_token_vectors", () => {
  const data = JSON.parse(
    fs.readFileSync(path.join(REPO, "conformance", "vectors", "tokens.json"), "utf8")
  );
  for (const vector of data.vectors) {
    assert.deepEqual(tokens(vector.text), vector.tokens, vector.text);
  }
});