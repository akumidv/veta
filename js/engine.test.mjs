// R3, R4, R16.3 — the rule always holds; several deciders; every answer type;
// the core needs no package. Twin of tests/test_engine.py.

import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import { loadSchema, validate } from "./validate.mjs";
import { CASES, KNN_CONFIG, REPO, ask, cli, makeConfig, workspace } from "./support.mjs";

test("test_core_standard_library_only", (t) => {
  // R16.3: no dependencies, only relative or node: imports, and a working ask.
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8"));
  assert.deepEqual(pkg.dependencies ?? {}, {});
  assert.deepEqual(pkg.devDependencies ?? {}, {});
  const files = fs
    .readdirSync(path.join(REPO, "js"))
    .filter((f) => f.endsWith(".mjs") && !f.endsWith(".test.mjs") && f !== "support.mjs");
  for (const file of files) {
    const source = fs.readFileSync(path.join(REPO, "js", file), "utf8");
    for (const match of source.matchAll(/from\s+["']([^"']+)["']|^import\s+["']([^"']+)["']/gm)) {
      const specifier = match[1] ?? match[2];
      assert.ok(
        specifier.startsWith("./") || specifier.startsWith("../") || specifier.startsWith("node:"),
        `${file}: import ${specifier}`
      );
    }
  }
  const root = workspace(t);
  const config = makeConfig(root, { text: KNN_CONFIG, files: { "r/cases/report.is_defect.jsonl": CASES } });
  const [code, out] = cli(
    config,
    "ask",
    [ask({ case: { text: "the loop reads the file twice when the cache is cold" } })],
    root
  );
  assert.equal(code, 0);
  assert.equal(out[0].answer, "yes");
  assert.equal(out[0].answered_by.decider, "knn-lexical");
});

test("test_local_challengers_every_ask", (t) => {
  const config = makeConfig(workspace(t), {
    text: KNN_CONFIG,
    files: { "r/cases/report.is_defect.jsonl": CASES },
  });
  for (let i = 0; i < 3; i++) {
    const [code, out] = cli(config, "ask", [ask({ case: { text: "the loop reads the file twice" } })]);
    assert.equal(code, 0);
    const knn = out[0].deciders.filter((entry) => entry.decider === "knn-lexical");
    assert.equal(knn.length, 1);
    assert.equal(knn[0].status, "ok");
    assert.equal(knn[0].answer, "yes");
  }
});

test("test_answer_types", (t) => {
  const text = `schema = "veta.config"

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
`;
  const config = makeConfig(workspace(t), { text });
  const expected = {
    "p.choice": "yes",
    "p.binary": true,
    "p.number": 3.5,
    "p.probability": 0.7,
    "p.ranking": ["b", "c", "a"],
  };
  const [code, out] = cli(config, "ask", Object.keys(expected).map((point) => ask({ point })));
  assert.equal(code, 0);
  assert.equal(out.length, Object.keys(expected).length);
  for (const answer of out) {
    assert.deepEqual(validate(answer, loadSchema("answer")), []);
    assert.deepEqual(answer.answer, expected[answer.point]);
    assert.deepEqual(answer.rule_answer, expected[answer.point]);
  }
});