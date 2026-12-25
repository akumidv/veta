// R1 — the contract is JSON named by kind, validated at the boundary.
// Twin of tests/test_contract.py.

import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import { Engine } from "./index.mjs";
import { parseJson } from "./contract.mjs";
import { loadSchema, validate } from "./validate.mjs";
import { REPO, ask, cli, makeConfig, withoutCost, workspace } from "./support.mjs";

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
  const config = makeConfig(workspace(t));
  const message = ask({ ask_id: "a-fixed", case: { facts: { severity: "4" } } });
  const [code, out] = cli(config, "ask", [message]);
  assert.equal(code, 0);
  const fromApi = await new Engine(config).ask(message);
  assert.deepEqual(withoutCost(fromApi), withoutCost(out[0]));
});

test("test_unknown_field_ignored", (t) => {
  const config = makeConfig(workspace(t));
  const plain = ask({ ask_id: "a-fixed", case: { features: { severity: 1 } } });
  const extra = { ...plain, priority: "high" };
  const [code, out] = cli(config, "ask", [plain, extra]);
  assert.equal(code, 0);
  assert.deepEqual(withoutCost(out[0]), withoutCost(out[1]));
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