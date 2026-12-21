// R2 — one configuration file; nothing read of the module's own accord.
// Twin of tests/test_config.py.

import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import { Engine, VetaError } from "./index.mjs";
import { CHOICE_CONFIG, ask, cli, makeConfig, workspace } from "./support.mjs";

test("test_relative_paths", (t) => {
  const root = workspace(t);
  const config = makeConfig(root, { folder: "conf" });
  const elsewhere = path.join(root, "elsewhere");
  fs.mkdirSync(elsewhere);
  const [code] = cli(config, "ask", [ask()], elsewhere);
  assert.equal(code, 0);
  assert.ok(fs.existsSync(path.join(root, "conf", "r", "journal.jsonl")));
  assert.ok(!fs.existsSync(path.join(elsewhere, "r")));
});

test("test_unknown_model_refused_at_load", (t) => {
  const root = workspace(t);
  const missing = makeConfig(root, { text: CHOICE_CONFIG + 'deciders = ["ghost:1"]\n' });
  assert.throws(
    () => new Engine(missing),
    (exc) => exc instanceof VetaError && exc.message.error.includes("ghost:1")
  );

  const named = makeConfig(root, {
    text: CHOICE_CONFIG + 'deciders = ["llm:large"]\n\n[models."llm:large"]\nkind = "llm"\n',
    folder: "named",
  });
  assert.throws(
    () => new Engine(named),
    (exc) => exc instanceof VetaError && exc.message.error.includes("llm")
  );

  const unnamed = makeConfig(root, {
    text: CHOICE_CONFIG + '\n[models."llm:large"]\nkind = "llm"\n',
    folder: "unnamed",
  });
  new Engine(unnamed);
});

test("test_answer_type_checked", (t) => {
  const root = workspace(t);
  const text = `schema = "veta.config"

[stores]
local = "r"

[models."knn-lexical:default"]
kind = "knn-lexical"

[point."p.number"]
answer = {type = "number"}
rule = {kind = "constant", value = 3.5}
deciders = ["knn-lexical:default"]
`;
  assert.throws(
    () => new Engine(makeConfig(root, { text })),
    (exc) => exc instanceof VetaError && exc.message.error.includes("number")
  );

  const badRule = CHOICE_CONFIG.replace('then = "yes", else = "no"', "then = true, else = false");
  assert.throws(() => new Engine(makeConfig(root, { text: badRule, folder: "bad-rule" })), VetaError);

  const orderRule = CHOICE_CONFIG.replace(
    'rule = {kind = "threshold", fact = "severity", at_least = 3, then = "yes", else = "no"}',
    'rule = {kind = "order"}'
  );
  assert.throws(
    () => new Engine(makeConfig(root, { text: orderRule, folder: "order" })),
    (exc) => exc instanceof VetaError && exc.message.error.includes("not yet supported")
  );
});

test("test_match_pattern_subset_refused", (t) => {
  const root = workspace(t);
  const template = CHOICE_CONFIG.replace(
    'rule = {kind = "threshold", fact = "severity", at_least = 3, then = "yes", else = "no"}',
    'rule = {kind = "match", fact = "channel", pattern = {pattern}, then = "yes", else = "no"}'
  );
  const outside = ["(?P<x>y)", "(?<x>y)", "(?<=x)y", "(?<!x)y", "\\p{L}", "(?i)x", "(?im:x)"];
  outside.forEach((pattern, i) => {
    const text = template.replace("{pattern}", JSON.stringify(pattern));
    assert.throws(
      () => new Engine(makeConfig(root, { text, folder: `pat${i}` })),
      (exc) => exc instanceof VetaError && exc.message.error.includes("subset"),
      pattern
    );
  });
  const ok = template.replace("{pattern}", JSON.stringify("^flurb-[0-9]+$"));
  new Engine(makeConfig(root, { text: ok, folder: "pat-ok" }));
});

test("test_k_integral_float", (t) => {
  const root = workspace(t);
  const template = `schema = "veta.config"

[stores]
local = "r"

[models."knn-lexical:default"]
kind = "knn-lexical"
k = {k}

[point."p.choice"]
answer = {type = "choice", values = ["yes", "no"]}
rule = {kind = "constant", value = "no"}
deciders = ["knn-lexical:default"]
`;
  const engine = new Engine(makeConfig(root, { text: template.replace("{k}", "5.0"), folder: "k-float" }));
  assert.equal(engine.config.models["knn-lexical:default"].k, 5);
  ["5.5", "0", "true", "-2.0"].forEach((value, i) => {
    assert.throws(
      () => new Engine(makeConfig(root, { text: template.replace("{k}", value), folder: `k-bad${i}` })),
      (exc) => exc instanceof VetaError && exc.message.error.includes("positive integer"),
      value
    );
  });
});