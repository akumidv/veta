// R3, R4, R16.3 — the rule always holds; several deciders; every answer type;
// the core needs no package. Twin of tests/test_engine.py.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import { loadSchema, validate } from "./validate.mjs";
import { Engine, VetaError } from "./index.mjs";
import {
  CASES,
  KNN_CONFIG,
  REPO,
  answerBody,
  ask,
  cli,
  makeConfig,
  modelsConfig,
  startServer,
  workspace,
} from "./support.mjs";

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
const HTTP = (url, extra = "") => `kind = "decision-model"\nurl = "${url}"\n${extra}`;

function entryOf(answer, modelId) {
  return answer.deciders.find((entry) => entry.model === modelId);
}

function journalLines(config) {
  const file = path.join(path.dirname(config), "r", "journal.jsonl");
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function breakerFile(config) {
  return path.join(path.dirname(config), "r", "breaker.json");
}

test("test_rule_holds_on_timeout", async (t) => {
  const server = await startServer(t, [{ body: answerBody("yes"), delay_ms: 1500 }]);
  const config = makeConfig(workspace(t), {
    text: modelsConfig({
      models: { "dm:slow": HTTP(server.url, "timeout_s = 0.3") },
      champion: "dm:slow",
      rule: 'rule = {kind = "threshold", fact = "severity", at_least = 3, then = "yes", else = "no"}',
    }),
  });
  const out = await new Engine(config).ask(ask({ case: { facts: { severity: "1" } } }));
  assert.equal(out.answer, "no");
  assert.equal(out.answered_by.model, "rule");
  const entry = entryOf(out, "dm:slow");
  assert.equal(entry.status, "deferred");
  assert.equal(entry.reason, "timeout");
  const [line] = journalLines(config);
  assert.equal(entryOf(line, "dm:slow").reason, "timeout");
  assert.equal(line.champion, "dm:slow");
});

test("test_budget_skip_listed", async (t) => {
  const server = await startServer(t, [{ body: answerBody("yes", { cost: { tokens: 50 } }) }]);
  const models = { "dm:a": HTTP(server.url), "dm:b": HTTP(server.url) };
  const config = makeConfig(workspace(t), {
    text: modelsConfig({ models, pointExtra: "sampling = {remote = 1}" }),
  });
  const engine = new Engine(config);
  const out = await engine.ask(ask({ budget: { calls: 1 } }));
  assert.equal(entryOf(out, "dm:a").status, "ok");
  assert.equal(entryOf(out, "dm:b").status, "skipped");
  assert.equal(entryOf(out, "dm:b").reason, "over budget");
  assert.equal(entryOf(journalLines(config)[0], "dm:b").reason, "over budget");
  assert.equal(server.requests.length, 1);

  // the ask's token limit: the first call used 50 tokens, the limit is 40
  const tokens = await engine.ask(ask({ budget: { tokens: 40 } }));
  assert.equal(entryOf(tokens, "dm:a").status, "ok");
  assert.equal(entryOf(tokens, "dm:a").cost.tokens, 50);
  assert.equal(entryOf(tokens, "dm:b").reason, "over budget");
  assert.equal(server.requests.length, 2);

  // a limit of zero stops even the first call; no limit is unlimited
  const none = await engine.ask(ask({ budget: { calls: 0 } }));
  assert.deepEqual(none.deciders.slice(1).map((entry) => entry.reason), ["over budget", "over budget"]);
  const free = await engine.ask(ask());
  assert.deepEqual(free.deciders.slice(1).map((entry) => entry.status), ["ok", "ok"]);
});

test("test_session_budget_across_asks", async (t) => {
  const server = await startServer(t, [{ body: answerBody("yes", { cost: { tokens: 30 } }) }]);
  const local = 'kind = "external"\nadapter = "library"';
  const config = makeConfig(workspace(t), {
    text: modelsConfig({
      models: { "dm:a": HTTP(server.url), "lib:l": local },
      champion: "dm:a",
      pointExtra: "sampling = {remote = 1}",
      tables: "[budget]\ncalls = 2\n",
    }),
  });
  const adapters = { "lib:l": { ask: () => ({ schema: "veta.answer", answer: "no" }) } };
  const engine = new Engine(config, { adapters });
  const reasons = [];
  for (let i = 0; i < 3; i++) {
    const out = await engine.ask(ask());
    reasons.push(entryOf(out, "dm:a").reason ?? "ok");
    assert.equal(entryOf(out, "lib:l").status, "ok", "a local model is never budgeted");
  }
  assert.deepEqual(reasons, ["ok", "ok", "over budget"]);
  // the champion over budget: the rule answers
  assert.equal((await engine.ask(ask())).answered_by.model, "rule");
  // a new Engine is a new session
  assert.equal(entryOf(await new Engine(config, { adapters }).ask(ask()), "dm:a").status, "ok");

  const tokenConfig = makeConfig(workspace(t), {
    text: modelsConfig({
      models: { "dm:a": HTTP(server.url) },
      champion: "dm:a",
      tables: "[budget]\ntokens = 40\n",
    }),
  });
  const tokenEngine = new Engine(tokenConfig);
  const seen = [];
  for (let i = 0; i < 3; i++) seen.push(entryOf(await tokenEngine.ask(ask()), "dm:a").status);
  assert.deepEqual(seen, ["ok", "ok", "skipped"]); // 30 < 40, then 60 >= 40
});

test("test_sampling_deterministic", async (t) => {
  const server = await startServer(t, [{ body: answerBody("yes") }]);
  const make = (rate, folder) =>
    makeConfig(workspace(t), {
      folder,
      text: modelsConfig({ models: { "dm:a": HTTP(server.url) }, pointExtra: `sampling = {remote = ${rate}}` }),
    });
  const never = new Engine(make(0, "c0"));
  const always = new Engine(make(1, "c1"));
  for (let i = 0; i < 5; i++) {
    const askId = `a-${i}`;
    const skipped = entryOf(await never.ask(ask({ ask_id: askId })), "dm:a");
    assert.equal(skipped.status, "skipped");
    assert.equal(skipped.reason, "sampling");
    assert.equal(entryOf(await always.ask(ask({ ask_id: askId })), "dm:a").status, "ok");
  }
  // the fraction is the first 8 hex digits of sha256(ask_id + "\n" + model_id) over 2^32
  const digest = createHash("sha256").update("a-known\ndm:a", "utf8").digest("hex");
  const fraction = parseInt(digest.slice(0, 8), 16) / 2 ** 32;
  assert.equal(digest.slice(0, 8), "29adfc69"); // pinned: Python's hashlib gives the same
  const above = new Engine(make(Math.min(1, fraction + 0.001), "above"));
  const below = new Engine(make(fraction, "below")); // the test is strict: fraction < fraction is false
  assert.equal(entryOf(await above.ask(ask({ ask_id: "a-known" })), "dm:a").status, "ok");
  assert.equal(entryOf(await below.ask(ask({ ask_id: "a-known" })), "dm:a").reason, "sampling");
  // the champion is never sampled out
  const champion = new Engine(
    makeConfig(workspace(t), {
      text: modelsConfig({
        models: { "dm:a": HTTP(server.url) },
        champion: "dm:a",
        pointExtra: "sampling = {remote = 0}",
      }),
    })
  );
  assert.equal((await champion.ask(ask())).answered_by.model, "dm:a");
});

test("test_failure_is_per_ask", async (t) => {
  // R5.1: fails once, then answers; ten asks, nine answers.
  const server = await startServer(t, [{ status: 500, body: "oops" }, { body: answerBody("yes") }]);
  const config = makeConfig(workspace(t), {
    text: modelsConfig({ models: { "dm:a": HTTP(server.url) }, pointExtra: "sampling = {remote = 1}" }),
  });
  const engine = new Engine(config, { clock: () => 1000 });
  const statuses = [];
  for (let i = 0; i < 10; i++) statuses.push(entryOf(await engine.ask(ask()), "dm:a").status);
  assert.deepEqual(statuses, ["deferred", ...Array(9).fill("ok")]);
  assert.equal(server.requests.length, 10);
  assert.equal(fs.readFileSync(breakerFile(config), "utf8"), "{}\n"); // a success deletes the entry
});

test("test_breaker_opens_and_closes", async (t) => {
  const failure = { status: 500, body: "oops" };
  const server = await startServer(t, [failure, failure, failure, failure, { body: answerBody("yes") }]);
  const config = makeConfig(workspace(t), {
    text: modelsConfig({ models: { "dm:a": HTTP(server.url) }, pointExtra: "sampling = {remote = 1}" }),
  });
  let now = 1000;
  const engine = new Engine(config, { clock: () => now });
  const step = async () => {
    const entry = entryOf(await engine.ask(ask()), "dm:a");
    return entry.reason ?? entry.status;
  };
  assert.equal(await step(), "HTTP 500");
  assert.equal(await step(), "HTTP 500");
  assert.equal(fs.readFileSync(breakerFile(config), "utf8"), '{"dm:a":{"failures":2,"opened_at":null}}\n');
  assert.equal(await step(), "HTTP 500"); // the third consecutive failure opens it
  assert.equal(fs.readFileSync(breakerFile(config), "utf8"), '{"dm:a":{"failures":3,"opened_at":1000}}\n');
  now = 1059;
  assert.equal(await step(), "circuit open");
  assert.equal(await step(), "circuit open");
  assert.equal(server.requests.length, 3, "skips do not call");
  assert.equal(fs.readFileSync(breakerFile(config), "utf8"), '{"dm:a":{"failures":3,"opened_at":1000}}\n');
  now = 1060; // the pause is over: one trial; it fails and re-opens
  assert.equal(await step(), "HTTP 500");
  assert.equal(fs.readFileSync(breakerFile(config), "utf8"), '{"dm:a":{"failures":4,"opened_at":1060}}\n');
  assert.equal(await step(), "circuit open");
  now = 1121; // the trial succeeds and closes
  assert.equal(await step(), "ok");
  assert.equal(await step(), "ok");
  assert.equal(fs.readFileSync(breakerFile(config), "utf8"), "{}\n");
});

test("test_breaker_persists_across_engines", async (t) => {
  const server = await startServer(t, [{ status: 500, body: "oops" }, { body: answerBody("yes") }]);
  const config = makeConfig(workspace(t), {
    text: modelsConfig({
      models: { "dm:a": HTTP(server.url, "breaker = {failures = 1, pause_s = 10}") },
      pointExtra: "sampling = {remote = 1}",
    }),
  });
  const first = await new Engine(config, { clock: () => 500 }).ask(ask());
  assert.equal(entryOf(first, "dm:a").reason, "HTTP 500");
  const second = await new Engine(config, { clock: () => 505 }).ask(ask());
  assert.equal(entryOf(second, "dm:a").reason, "circuit open");
  const third = await new Engine(config, { clock: () => 510 }).ask(ask());
  assert.equal(entryOf(third, "dm:a").status, "ok");
  assert.equal(server.requests.length, 2);
});

test("test_answers_declared_and_type_checked", async (t) => {
  const root = workspace(t);
  const number = 'answer = {type = "number"}';
  const rule = 'rule = {kind = "constant", value = 1}';
  const bad = (models, folder, id = "dm:a") =>
    assert.throws(
      () =>
        new Engine(
          makeConfig(root, { folder, text: modelsConfig({ models, answer: number, rule, champion: id }) })
        ),
      (exc) => exc instanceof VetaError && exc.message.error.includes("number")
    );
  bad({ "dm:a": HTTP("http://127.0.0.1:1/") }, "dm-number"); // decision-model: choice, binary, probability
  bad({ "ext:a": 'kind = "external"\nadapter = "process"\ncommand = ["x"]\nanswers = ["choice"]' }, "declared", "ext:a");
  // the defaults: external answers all five types
  new Engine(
    makeConfig(root, {
      folder: "ok",
      text: modelsConfig({
        models: { "ext:a": 'kind = "external"\nadapter = "process"\ncommand = ["x"]' },
        answer: number,
        rule,
      }),
    })
  );
});

test("test_interval_and_explain_pass_through", async (t) => {
  const server = await startServer(t, [
    { body: answerBody(2.5, { interval: [1, 4], confidence: 0.6, explain: "regression" }) },
  ]);
  const config = makeConfig(workspace(t), {
    text: modelsConfig({
      models: { "dm:n": 'kind = "external"\nadapter = "http"\nurl = "' + server.url + '"' },
      champion: "dm:n",
      answer: 'answer = {type = "number"}',
      rule: 'rule = {kind = "constant", value = 1}',
    }),
  });
  const out = await new Engine(config).ask(ask({ want: { explain: true } }));
  assert.equal(out.answer, 2.5);
  assert.deepEqual(out.interval, [1, 4]);
  assert.equal(out.explain, "regression");
  assert.deepEqual(entryOf(out, "dm:n").interval, [1, 4]);
  const [line] = journalLines(config);
  assert.deepEqual(line.interval, [1, 4]);
  assert.deepEqual(validate(out, loadSchema("answer")), []);
  assert.deepEqual(validate(line, loadSchema("journal")), []);
});

test("test_champion_first_declared_order_listed", async (t) => {
  const order = [];
  const make = (name) => ({ ask: () => (order.push(name), { schema: "veta.answer", answer: "yes" }) });
  const lib = 'kind = "external"\nadapter = "library"';
  const config = makeConfig(workspace(t), {
    text: modelsConfig({ models: { "l:a": lib, "l:b": lib, "l:c": lib }, champion: "l:c" }),
  });
  const out = await new Engine(config, { adapters: { "l:a": make("a"), "l:b": make("b"), "l:c": make("c") } }).ask(ask());
  assert.deepEqual(order, ["c", "a", "b"]);
  assert.deepEqual(out.deciders.map((entry) => entry.model), [undefined, "l:a", "l:b", "l:c"]);
});
