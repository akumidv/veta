// R2 — one configuration file; nothing read of the module's own accord.
// Twin of tests/test_config.py.

import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import { Engine, VetaError } from "./index.mjs";
import { CHOICE_CONFIG, answerBody, ask, cli, cliAsync, makeConfig, modelsConfig, startServer, workspace } from "./support.mjs";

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
test("test_secret_by_env_name", async (t) => {
  const root = workspace(t);
  const refusal = (body, folder) =>
    assert.throws(
      () => new Engine(makeConfig(root, { folder, text: modelsConfig({ models: { "dm:a": body } }) })),
      (exc) => exc instanceof VetaError && /holds a secret; secrets are named by env var/.test(exc.message.error),
      body
    );
  const head = 'kind = "decision-model"\nurl = "http://127.0.0.1:1/"\n';
  refusal(head + 'api_key = "abc"', "k1");
  refusal(head + 'Token = "abc"', "k2");
  refusal(head + 'SECRET = "abc"', "k3");
  refusal(head + 'password = "abc"', "k4");
  refusal(head + 'headers = {X = {Api_Key = "abc"}}', "k5");
  refusal(head + 'extra = [{password = "abc"}]', "k6");
  refusal(head + '[models."dm:a".auth]\ntoken = "abc"', "k7");
  assert.throws(
    () => new Engine(makeConfig(root, { folder: "k8", text: modelsConfig({ models: { "dm:a": head + 'api_key = "abc"' }, deciders: [] }) })),
    VetaError,
    "refused even when no point names the model"
  );
  new Engine(makeConfig(root, { folder: "ok", text: modelsConfig({ models: { "dm:a": head + 'api_key_env = "X"' } }) }));

  // the value of the secret reaches the server and nowhere else
  const secret = "s3cr3t-value-0123";
  process.env.VETA_TEST_SECRET = secret;
  t.after(() => delete process.env.VETA_TEST_SECRET);
  const server = await startServer(t, [
    { body: answerBody("yes", { explain: `got Bearer ${secret} and ${secret}` }) },
  ]);
  const config = makeConfig(root, {
    folder: "echo",
    text: modelsConfig({
      models: { "dm:a": `kind = "decision-model"\nurl = "${server.url}"\napi_key_env = "VETA_TEST_SECRET"` },
      champion: "dm:a",
    }),
  });
  const message = ask({ ask_id: "a-1", want: { explain: true } });
  const answer = await new Engine(config).ask(message);
  assert.equal(server.requests[0].headers.authorization, `Bearer ${secret}`);
  assert.equal(answer.answer, "yes");
  assert.equal(answer.explain, "got Bearer [redacted] and [redacted]");
  // another id: the journal already holds a-1
  const [code, out] = await cliAsync(config, "ask", [{ ...message, ask_id: "a-2" }], { VETA_TEST_SECRET: secret });
  assert.equal(code, 0);
  assert.equal(out[0].explain, "got Bearer [redacted] and [redacted]");
  const stdout = JSON.stringify(out) + JSON.stringify(answer);
  const journal = fs.readFileSync(path.join(path.dirname(config), "r", "journal.jsonl"), "utf8");
  assert.ok(!stdout.includes(secret));
  assert.ok(!journal.includes(secret));
  assert.equal(server.requests.length, 2);
});

test("test_model_registry_checks", (t) => {
  const root = workspace(t);
  const refused = (body, fragment, folder, extra = {}) =>
    assert.throws(
      () => new Engine(makeConfig(root, { folder, text: modelsConfig({ models: { "m:a": body }, ...extra }) })),
      (exc) => exc instanceof VetaError && exc.message.error.includes(fragment),
      body
    );
  refused('kind = "knn-lexical"\nadapter = "http"', "adapter", "c1");
  refused('kind = "external"', "needs an 'adapter'", "c2");
  refused('kind = "decision-model"\nadapter = "process"\ncommand = ["x"]', "adapter", "c3");
  refused('kind = "llm"\nadapter = "http"\nurl = "u"', "adapter", "c4");
  refused('kind = "external"\nadapter = "process"', "command", "c5");
  refused('kind = "external"\nadapter = "process"\ncommand = []', "command", "c6");
  refused('kind = "external"\nadapter = "process"\ncommand = ["x"]\ntimeout_s = 0', "timeout_s", "c7");
  refused('kind = "external"\nadapter = "http"', "url", "c8");
  refused('kind = "external"\nadapter = "library"\nanswers = ["nope"]', "answers", "c9");
  refused('kind = "external"\nadapter = "library"\nremote = "yes"', "remote", "c10");
  refused('kind = "external"\nadapter = "library"\nbreaker = {failures = 0}', "breaker", "c11");
  const ok = (body, folder) =>
    new Engine(makeConfig(root, { folder, text: modelsConfig({ models: { "m:a": body }, deciders: [] }) }));
  ok('kind = "unknown-kind"', "d1"); // a model no point names is accepted
  assert.throws(
    () => new Engine(makeConfig(root, { folder: "launch", text: CHOICE_CONFIG + '\n[launcher]\ncommand = "x"\n' })),
    (exc) => exc instanceof VetaError && exc.message.error.includes("launcher")
  );
});

test("test_undeclared_field_refused_at_load", (t) => {
  const root = workspace(t);
  const refused = (text, message, folder) =>
    assert.throws(
      () => new Engine(makeConfig(root, { text, folder })),
      (exc) => {
        assert.ok(exc instanceof VetaError);
        assert.equal(exc.message.error, message);
        return true;
      }
    );
  const knn = modelsConfig({ models: { "k:a": 'kind = "knn-lexical"' }, pointExtra: 'reads = ["facts"]' });
  refused(knn, "point 'report.is_defect': decider 'k:a' needs 'text', which reads does not declare", "knn");
  const rule = (body, reads) =>
    modelsConfig({ models: {}, rule: `rule = {${body}, then = "yes", else = "no"}`, pointExtra: `reads = ${reads}` });
  const facts = "point 'report.is_defect': rule needs 'facts', which reads does not declare";
  refused(rule('kind = "match", fact = "c", equals = "x"', '["text"]'), facts, "match");
  const table = modelsConfig({
    models: {},
    rule: 'rule = {kind = "table", fact = "c", map = {x = "yes"}, default = "no"}',
    pointExtra: 'reads = ["text", "features"]',
  });
  refused(table, facts, "table");
  refused(
    rule('kind = "threshold", fact = "s", at_least = 1', '["text"]'),
    "point 'report.is_defect': rule needs 'features' or 'facts', which reads does not declare",
    "threshold"
  );
  for (const [i, reads] of ['["features"]', '["facts"]'].entries()) {
    new Engine(makeConfig(root, { text: rule('kind = "threshold", fact = "s", at_least = 1', reads), folder: `ok${i}` }));
  }
});

test("test_shadow_time_checked", (t) => {
  const root = workspace(t);
  for (const [i, value] of ["0", "-1", '"5"', "true"].entries()) {
    assert.throws(
      () => new Engine(makeConfig(root, { text: CHOICE_CONFIG + `\n[shadow]\ntime_s = ${value}\n`, folder: `s${i}` })),
      (exc) => exc instanceof VetaError && exc.message.error === "[shadow]: time_s must be a positive number",
      value
    );
  }
  assert.equal(new Engine(makeConfig(root, { folder: "default" })).config.shadow.time_s, 10);
});
