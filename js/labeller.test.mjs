// R15.1 — every ask with no outcome is listed. Twin of tests/test_labeller.py.

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";

import { Engine, VetaError } from "./index.mjs";
import { loadSchema, validate } from "./validate.mjs";
import { CHOICE_CONFIG, CLI, ask, cli, makeConfig, workspace } from "./support.mjs";

function pending(config, ...args) {
  const proc = spawnSync(process.execPath, [CLI, "pending", ...args, "--config", config], { encoding: "utf8" });
  return [proc.status, proc.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line))];
}

test("test_pending_lists_unlabelled", (t) => {
  const config = makeConfig(workspace(t), {
    text: CHOICE_CONFIG + '\n[point."p.other"]\nanswer = {type = "binary"}\nrule = {kind = "constant", value = true}\n',
  });
  assert.deepEqual(pending(config), [0, []]);
  const asks = [1, 2, 3, 4, 5].map((n) =>
    ask({ ask_id: `a-${n}`, ...(n === 4 ? { artifact: "pr:4", subject: "s:4" } : {}) })
  );
  assert.equal(cli(config, "ask", asks)[0], 0);
  const outcomes = [2, 5].map((n) => ({ schema: "veta.outcome", ask_id: `a-${n}`, label: "yes", source: "gate" }));
  assert.equal(cli(config, "outcome", outcomes)[0], 0);

  const [code, out] = pending(config);
  assert.equal(code, 0);
  assert.deepEqual(out.map((item) => item.ask_id), ["a-1", "a-3", "a-4"]);
  for (const item of out) assert.deepEqual(validate(item, loadSchema("pending")), []);
  assert.deepEqual(out[2], {
    schema: "veta.pending",
    ask_id: "a-4",
    point: "report.is_defect",
    artifact: "pr:4",
    subject: "s:4",
    answer: "no",
    case_hash: out[0].case_hash,
  });
  assert.deepEqual(new Engine(config).pending(), out);
  assert.deepEqual(new Engine(config).pending("report.is_defect"), out);
  assert.deepEqual(pending(config, "p.other"), [0, []]);
  assert.deepEqual(pending(config, "nope"), [2, [{ schema: "veta.error", error: "unknown point: nope" }]]);
  assert.throws(() => new Engine(config).pending("constructor"), VetaError);

  // a torn last line is ignored; a broken one before it is an error
  const journal = path.join(path.dirname(config), "r", "journal.jsonl");
  fs.appendFileSync(journal, '{"torn');
  assert.equal(new Engine(config).pending().length, 3);
  fs.appendFileSync(journal, "\n{}\n");
  assert.throws(() => new Engine(config).pending(), VetaError);
});
