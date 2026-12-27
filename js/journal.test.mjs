// R6 — the journal joins the outcome by ask_id and stores no case.
// Twin of tests/test_journal.py.

import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import { Engine, VetaError } from "./index.mjs";
import { readLines } from "./journal.mjs";
import { loadSchema, validate } from "./validate.mjs";
import { CASES, KNN_CONFIG, ask, cli, makeConfig, workspace } from "./support.mjs";

test("test_journal_lines", (t) => {
  const root = workspace(t);
  const config = makeConfig(root);
  const asks = [1, 3, 5].map((n) => ask({ case: { features: { severity: n } } }));
  const [code, out] = cli(config, "ask", asks);
  assert.equal(code, 0);
  const lines = readLines(path.join(root, "conf", "r", "journal.jsonl"));
  assert.equal(lines.length, 3);
  lines.forEach((line, i) => {
    assert.deepEqual(validate(line, loadSchema("journal")), []);
    assert.equal(line.ask_id, out[i].ask_id);
    assert.match(line.state_hash, /^sha256:[0-9a-f]{16}$/);
    assert.match(line.case_hash, /^sha256:[0-9a-f]{16}$/);
    assert.deepEqual(line.answer, out[i].answer);
    assert.equal(line.champion, "rule");
    assert.equal(line.deciders[0].decider, "rule");
    assert.equal(line.deciders[0].status, "ok");
  });
  assert.equal(new Set(lines.map((l) => l.state_hash)).size, 1);
  assert.equal(new Set(lines.map((l) => l.case_hash)).size, 3);
});

test("test_journal_has_no_case", (t) => {
  const root = workspace(t);
  const config = makeConfig(root);
  const case_ = {
    text: "zebra-quux secret text",
    features: { severity: 3, magic: 1234.5 },
    facts: { channel: "flurb-channel" },
  };
  const [code] = cli(config, "ask", [ask({ case: case_ })]);
  assert.equal(code, 0);
  const content = fs.readFileSync(path.join(root, "conf", "r", "journal.jsonl"), "utf8");
  for (const marker of ["zebra-quux", "flurb-channel", "1234.5", "severity", "features", "facts", "text"]) {
    assert.ok(!content.includes(marker), marker);
  }
});

test("test_outcome_labels_ask", (t) => {
  const root = workspace(t);
  const config = makeConfig(root);
  let [code] = cli(config, "ask", [ask({ ask_id: "a-join", case: { features: { severity: 4 } } })]);
  assert.equal(code, 0);
  const outcome = { schema: "veta.outcome", ask_id: "a-join", label: "yes", source: "gate" };
  [code] = cli(config, "outcome", [outcome]);
  assert.equal(code, 0);
  const outcomesPath = path.join(root, "conf", "r", "outcomes.jsonl");
  let lines = readLines(outcomesPath);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].ask_id, "a-join");
  assert.equal(lines[0].label, "yes");
  assert.equal(lines[0].source, "gate");
  assert.ok("time" in lines[0]);

  // A numeric outcome carries its value; an unknown ask_id is accepted (late outcomes).
  const numeric = { schema: "veta.outcome", ask_id: "a-late", value: 2.5, source: "verifier" };
  [code] = cli(config, "outcome", [numeric]);
  assert.equal(code, 0);
  lines = readLines(outcomesPath);
  assert.equal(lines[1].value, 2.5);
  assert.equal(lines[1].ask_id, "a-late");
});

test("test_torn_tail", (t) => {
  const file = path.join(workspace(t), "journal.jsonl");
  const good = { schema: "veta.journal", ask_id: "a-1" };
  fs.writeFileSync(file, JSON.stringify(good) + "\n" + JSON.stringify(good) + "\n" + '{"schema": "veta.jou', "utf8");
  assert.equal(readLines(file).length, 2);

  fs.writeFileSync(file, JSON.stringify(good) + "\n" + '{"broken' + "\n" + JSON.stringify(good) + "\n", "utf8");
  assert.throws(() => readLines(file), VetaError);
});

test("test_append_after_torn_tail", (t) => {
  const root = workspace(t);
  const config = makeConfig(root);
  let [code] = cli(config, "ask", [ask({ ask_id: "a-1", case: { features: { severity: 1 } } })]);
  assert.equal(code, 0);
  const journal = path.join(root, "conf", "r", "journal.jsonl");
  fs.appendFileSync(journal, '{"schema": "veta.jou', "utf8");
  [code] = cli(config, "ask", [
    ask({ ask_id: "a-2", case: { features: { severity: 2 } } }),
    ask({ ask_id: "a-3", case: { features: { severity: 4 } } }),
  ]);
  assert.equal(code, 0);
  const lines = readLines(journal);
  assert.deepEqual(lines.map((l) => l.ask_id), ["a-1", "a-2", "a-3"]);
});

test("test_state_hash_ignores_other_models", (t) => {
  const root = workspace(t);
  const files = { "r/cases/report.is_defect.jsonl": CASES };
  const message = ask({ case: { text: "the loop reads the file twice" } });
  const base = makeConfig(root, { text: KNN_CONFIG, files, folder: "base" });
  const extraModel = KNN_CONFIG + '\n[models."knn-lexical:other"]\nkind = "knn-lexical"\nk = 3\n';
  const extra = makeConfig(root, { text: extraModel, files, folder: "extra" });
  for (const config of [base, extra]) {
    const [code] = cli(config, "ask", [message]);
    assert.equal(code, 0);
  }
  const hashes = [base, extra].map(
    (config) => readLines(path.join(path.dirname(config), "r", "journal.jsonl"))[0].state_hash
  );
  assert.equal(hashes[0], hashes[1]);

  // The point's own model config does change the hash.
  const own = KNN_CONFIG.replace('kind = "knn-lexical"', 'kind = "knn-lexical"\nk = 2');
  const changed = makeConfig(root, { text: own, files, folder: "changed" });
  const [code] = cli(changed, "ask", [message]);
  assert.equal(code, 0);
  const changedHash = readLines(path.join(path.dirname(changed), "r", "journal.jsonl"))[0].state_hash;
  assert.notEqual(changedHash, hashes[0]);
});
const TYPED_CONFIG = `schema = "veta.config"

[stores]
local = "r"

[point."p.choice"]
answer = {type = "choice", values = ["yes", "no"]}
rule = {kind = "constant", value = "no"}

[point."p.binary"]
answer = {type = "binary"}
rule = {kind = "constant", value = true}

[point."p.number"]
answer = {type = "number"}
rule = {kind = "constant", value = 1}

[point."p.probability"]
answer = {type = "probability"}
rule = {kind = "constant", value = 0.5}

[point."p.ranking"]
answer = {type = "ranking", items = ["a", "b"]}
rule = {kind = "constant", value = ["a", "b"]}
`;

test("test_label_type_checked", async (t) => {
  const config = makeConfig(workspace(t), { text: TYPED_CONFIG });
  const engine = new Engine(config);
  const store = path.join(path.dirname(config), "r", "outcomes.jsonl");
  for (const type of ["choice", "binary", "number", "probability", "ranking"]) {
    await engine.ask(ask({ point: `p.${type}`, ask_id: `a-${type}` }));
  }
  const outcome = (ask_id, extra) => ({ schema: "veta.outcome", ask_id, source: "gate", ...extra });
  const refused = [
    ["choice", { label: true }, "label"],
    ["choice", { label: "maybe" }, "label"],
    ["choice", { value: 1 }, "value"],
    ["binary", { label: "yes" }, "label"],
    ["number", { label: "3" }, "label"],
    ["number", { label: 3, value: 2, ...{ label: true } }, "label"],
    ["probability", { value: 1.5 }, "value"],
    ["probability", { label: 2 }, "label"],
    ["ranking", { label: ["a"] }, "label"],
  ];
  for (const [type, extra, field] of refused) {
    assert.throws(
      () => engine.outcome(outcome(`a-${type}`, extra)),
      (exc) => {
        assert.deepEqual(exc.message, {
          schema: "veta.error",
          error: `${field} does not fit type ${type}`,
          ask_id: `a-${type}`,
        });
        return true;
      }
    );
  }
  assert.ok(!fs.existsSync(store), "nothing is stored");

  const accepted = [
    ["a-choice", { label: "yes" }],
    ["a-binary", { label: false }],
    ["a-number", { label: 2, value: 7 }],
    ["a-probability", { label: true, value: 1 }],
    ["a-probability", { label: 0.25 }],
    ["a-ranking", { label: ["b", "a"] }],
    ["a-unknown", { label: true, value: 9 }],
  ];
  for (const [askId, extra] of accepted) engine.outcome(outcome(askId, extra));
  assert.equal(readLines(store).length, accepted.length);

  // of several lines with the id the last counts; a broken line is skipped; a gone point is unchecked
  const journal = path.join(path.dirname(config), "r", "journal.jsonl");
  fs.appendFileSync(journal, '{broken\n{"ask_id":"a-choice","point":"p.binary"}\n{"ask_id":"a-binary","point":"gone"}\n');
  engine.outcome(outcome("a-choice", { label: true }));
  engine.outcome(outcome("a-binary", { label: "anything" }));
});
