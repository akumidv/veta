// R1 — the contract is JSON named by kind, validated at the boundary.
// Twin of tests/test_contract.py.

import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import { Engine } from "./index.mjs";
import { parseJson } from "./contract.mjs";
import { readLines } from "./journal.mjs";
import { loadSchema, validate } from "./validate.mjs";
import { REPO, ask, cli, makeConfig, modelsConfig, withoutCost, workspace } from "./support.mjs";

test("test_cli_round_trip", (t) => {
  const config = makeConfig(workspace(t));
  const [code, out] = cli(config, "ask", [ask({ case: { features: { severity: 3 } } })]);
  assert.equal(code, 0);
  assert.equal(out.length, 1);
  const answer = out[0];
  // The external reference for the node validator is the jsonschema fixture
  // (test_validator_agrees_with_jsonschema); here it checks its own work.
  assert.deepEqual(validate(answer, loadSchema("answer")), []);
  assert.equal(answer.schema, "veta.answer");
  assert.equal(answer.answer, "yes");
  assert.equal(answer.rule_answer, "yes");
  assert.equal(answer.deciders[0].decider, "rule");
  assert.equal(answer.deciders[0].status, "ok");
});

test("test_unknown_kind_refused", (t) => {
  const config = makeConfig(workspace(t));
  const [code, out] = cli(config, "ask", [{ schema: "veta.question", point: "report.is_defect" }]);
  assert.equal(code, 2);
  assert.equal(out[0].schema, "veta.error");
  assert.ok(out[0].error.includes("veta.question"));
});

test("test_ask_id_made", (t) => {
  const config = makeConfig(workspace(t));
  const [code, out] = cli(config, "ask", [ask()]);
  assert.equal(code, 0);
  assert.match(out[0].ask_id, /^a-[0-9a-f]{12}$/);
});

test("test_parse_int_beyond_double_refused", () => {
  for (const line of [
    '{"schema":"veta.ask","point":"p","case":{"features":{"n":9007199254740993}}}',
    '{"schema":"veta.ask","point":"p","case":{},"budget":{"calls":9007199254740993}}',
    '{"schema":"veta.outcome","ask_id":"a-1","value":-9007199254740993,"source":"v"}',
  ]) {
    assert.throws(() => parseJson(line), SyntaxError, line);
  }
  assert.equal(parseJson('{"n":9007199254740992}').n, 2 ** 53);
});

test("test_api_equals_cli", async (t) => {
  // one journal each: a given ask_id is taken once
  const config = makeConfig(workspace(t));
  const apiConfig = makeConfig(workspace(t));
  const message = ask({ ask_id: "a-fixed", case: { facts: { severity: "4" } } });
  const [code, out] = cli(config, "ask", [message]);
  assert.equal(code, 0);
  const fromApi = await new Engine(apiConfig).ask(message);
  assert.deepEqual(withoutCost(fromApi), withoutCost(out[0]));
});

test("test_unknown_field_ignored", (t) => {
  // one journal each: a given ask_id is taken once
  const config = makeConfig(workspace(t));
  const extraConfig = makeConfig(workspace(t));
  const plain = ask({ ask_id: "a-fixed", case: { features: { severity: 1 } } });
  const extra = { ...plain, priority: "high" };
  const [code, out] = cli(config, "ask", [plain]);
  const [extraCode, extraOut] = cli(extraConfig, "ask", [extra]);
  assert.equal(code, 0);
  assert.equal(extraCode, 0);
  assert.deepEqual(withoutCost(out[0]), withoutCost(extraOut[0]));
});

test("test_validator_agrees_with_jsonschema", () => {
  const data = JSON.parse(
    fs.readFileSync(path.join(REPO, "conformance", "vectors", "validator", "cases.json"), "utf8")
  );
  for (const { schema, instance, valid } of data.cases) {
    const own = validate(instance, loadSchema(schema)).length === 0;
    assert.equal(own, valid, `${schema}: ${JSON.stringify(instance)}`);
  }
});

test("test_repeated_ask_id_refused", async (t) => {
  // R1.6: the journal holds a-1; the same process or another is refused before any decider.
  const calls = [];
  const config = makeConfig(workspace(t), {
    text: modelsConfig({ models: { "lib:a": 'kind = "external"\nadapter = "library"' } }),
  });
  const adapters = { "lib:a": { ask: () => (calls.push(1), { schema: "veta.answer", answer: "yes" }) } };
  const engine = new Engine(config, { adapters });
  await engine.ask(ask({ ask_id: "a-1" }));
  const journal = path.join(path.dirname(config), "r", "journal.jsonl");
  const before = fs.readFileSync(journal, "utf8");
  const refused = { schema: "veta.error", error: "repeated ask_id: a-1", ask_id: "a-1" };
  for (const other of [engine, new Engine(config, { adapters })]) {
    await assert.rejects(other.ask(ask({ ask_id: "a-1" })), (exc) => {
      assert.deepEqual(exc.message, refused);
      return true;
    });
  }
  assert.equal(calls.length, 1);
  assert.equal(fs.readFileSync(journal, "utf8"), before);
  // the point is checked first
  await assert.rejects(engine.ask(ask({ ask_id: "a-1", point: "nope" })), (exc) =>
    exc.message.error.startsWith("unknown point")
  );
});

test("test_repeated_ask_id_refused_at_append", async (t) => {
  // two asks in flight with one id: both call their decider, one line is written
  let calls = 0;
  const config = makeConfig(workspace(t), {
    text: modelsConfig({ models: { "lib:a": 'kind = "external"\nadapter = "library"' } }),
  });
  const slow = () => new Promise((resolve) => setTimeout(resolve, 20, { schema: "veta.answer", answer: "yes" }));
  const engine = new Engine(config, { adapters: { "lib:a": { ask: () => (calls++, slow()) } } });
  const results = await Promise.allSettled([engine.ask(ask({ ask_id: "a-1" })), engine.ask(ask({ ask_id: "a-1" }))]);
  assert.equal(calls, 2);
  assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  assert.equal(results.find((r) => r.status === "rejected").reason.message.error, "repeated ask_id: a-1");
  assert.equal(readLines(path.join(path.dirname(config), "r", "journal.jsonl")).length, 1);
});

test("test_subject_journalled_session_not", (t) => {
  const config = makeConfig(workspace(t));
  const [code] = cli(config, "ask", [ask({ subject: "s:1", session: "zebra-session" })]);
  assert.equal(code, 0);
  const [line] = readLines(path.join(path.dirname(config), "r", "journal.jsonl"));
  assert.equal(line.subject, "s:1");
  assert.ok(!JSON.stringify(line).includes("zebra-session"));
});
