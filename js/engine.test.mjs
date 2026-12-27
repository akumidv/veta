// R3, R4, R16.3 — the rule always holds; several deciders; every answer type;
// the core needs no package. Twin of tests/test_engine.py.

import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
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
  cliAsync,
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

const LIB = 'kind = "external"\nadapter = "library"';

function sessionsFile(config) {
  return path.join(path.dirname(config), "r", "sessions.json");
}

function sessionConfig(t, url, { tables = "[budget]\ncalls = 1\n", model = HTTP(url) } = {}) {
  return makeConfig(workspace(t), {
    text: modelsConfig({ models: { "dm:a": model }, pointExtra: "sampling = {remote = 1}", tables }),
  });
}

async function reasonOf(engine, extra) {
  const entry = entryOf(await engine.ask(ask(extra)), "dm:a");
  return entry.reason ?? entry.status;
}

test("test_session_budget_across_processes", async (t) => {
  const server = await startServer(t, [{ body: answerBody("yes") }]);
  const config = sessionConfig(t, server.url);
  const run = async (session) => {
    const [code, out] = await cliAsync(config, "ask", [ask({ session })]);
    assert.equal(code, 0);
    return entryOf(out[0], "dm:a").reason ?? "ok";
  };
  assert.equal(await run("s-1"), "ok");
  assert.equal(await run("s-1"), "over budget");
  assert.equal(await run("s-2"), "ok");
  assert.equal(server.requests.length, 2);
});

test("test_session_counters", async (t) => {
  const server = await startServer(t, [{ body: answerBody("yes", { cost: { tokens: 30 } }) }]);
  const config = sessionConfig(t, server.url, { tables: "[budget]\ncalls = 2\n" });
  const engine = new Engine(config, { clock: () => 1000 });
  // asks in flight together still respect the limit
  const reasons = await Promise.all([0, 1, 2].map(() => reasonOf(engine, { session: "s" })));
  assert.deepEqual(reasons, ["ok", "ok", "over budget"]);
  assert.equal(fs.readFileSync(sessionsFile(config), "utf8"), '{"s":{"calls":2,"time":1000,"tokens":60}}\n');
  // the session's counters replaced the engine's own
  assert.deepEqual([engine.sessionCalls, engine.sessionTokens], [0, 0]);
  assert.equal(await reasonOf(engine), "ok");

  const unlimited = sessionConfig(t, server.url, { tables: "" });
  assert.equal(await reasonOf(new Engine(unlimited), { session: "s" }), "ok");
  assert.ok(!fs.existsSync(sessionsFile(unlimited)));
});

test("test_session_call_given_back", async (t) => {
  delete process.env.VETA_TEST_KEY_Y;
  const url = "http://127.0.0.1:1/";
  const config = sessionConfig(t, url, { model: HTTP(url, 'api_key_env = "VETA_TEST_KEY_Y"') });
  const engine = new Engine(config, { clock: () => 1000 });
  assert.equal(await reasonOf(engine, { session: "s" }), "missing secret VETA_TEST_KEY_Y");
  assert.equal(fs.readFileSync(sessionsFile(config), "utf8"), '{"s":{"calls":0,"time":1000,"tokens":0}}\n');
});

test("test_session_expiry", async (t) => {
  const server = await startServer(t, [{ body: answerBody("yes") }]);
  const config = sessionConfig(t, server.url);
  const week = 7 * 24 * 60 * 60;
  let now = 1000;
  const engine = new Engine(config, { clock: () => now });
  assert.equal(await reasonOf(engine, { session: "old" }), "ok");
  now = 1000 + week; // not more than 7 days: kept
  assert.equal(await reasonOf(engine, { session: "other" }), "ok");
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(sessionsFile(config), "utf8"))), ["old", "other"]);
  now = 1001 + week;
  assert.equal(await reasonOf(engine, { session: "third" }), "ok");
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(sessionsFile(config), "utf8"))), ["other", "third"]);
  assert.equal(await reasonOf(engine, { session: "old" }), "ok");
  // an exhausted session opens again by age alone, with no write in between
  assert.equal(await reasonOf(engine, { session: "old" }), "over budget");
  now += week + 1;
  assert.equal(await reasonOf(engine, { session: "old" }), "ok");
});

test("test_session_file_damaged", async (t) => {
  const server = await startServer(t, [{ body: answerBody("yes") }]);
  const config = sessionConfig(t, server.url);
  fs.mkdirSync(path.dirname(sessionsFile(config)), { recursive: true });
  for (const damaged of ["{not json", "[1]", '{"s":null}']) {
    fs.writeFileSync(sessionsFile(config), damaged);
    assert.equal(await reasonOf(new Engine(config), { session: "s" }), "ok", damaged);
  }
});

test("test_session_named_as_a_prototype_key", async (t) => {
  const server = await startServer(t, [{ body: answerBody("yes") }]);
  const config = sessionConfig(t, server.url);
  const engine = new Engine(config);
  for (const session of ["__proto__", "constructor"]) {
    assert.equal(await reasonOf(engine, { session }), "ok", session);
    assert.equal(await reasonOf(new Engine(config), { session }), "over budget", session);
  }
  const stored = JSON.parse(fs.readFileSync(sessionsFile(config), "utf8"));
  assert.ok(Object.hasOwn(stored, "__proto__") && Object.hasOwn(stored, "constructor"));
});

test("test_shadow_time_limit", async (t) => {
  const root = workspace(t);
  const sleeper = 'kind = "external"\nadapter = "process"\ncommand = ["sleep", "5"]';
  const config = makeConfig(root, {
    text: modelsConfig({
      models: { "lib:c": LIB, "ext:a": sleeper, "ext:b": sleeper },
      champion: "lib:c",
      tables: "[shadow]\ntime_s = 0.4\n",
    }),
  });
  const adapters = { "lib:c": { ask: () => ({ schema: "veta.answer", answer: "yes" }) } };
  const started = Date.now();
  const out = await new Engine(config, { adapters }).ask(ask());
  assert.ok(Date.now() - started < 3000);
  assert.equal(out.answer, "yes");
  assert.deepEqual(
    ["ext:a", "ext:b"].map((id) => [entryOf(out, id).status, entryOf(out, id).reason]),
    [["deferred", "shadow time limit"], ["skipped", "shadow time limit"]]
  );
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(breakerFile(config), "utf8"))), ["ext:a"]);
});

test("test_shadow_limit_covers_the_http_body_and_the_launcher", async (t) => {
  // headers at once, the body never
  const server = http.createServer((req, res) => {
    res.writeHead(200);
    res.write("{");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${server.address().port}/`;
  const run = async (models, tables, champion = "rule") => {
    const config = makeConfig(workspace(t), {
      text: modelsConfig({ models, champion, pointExtra: "sampling = {remote = 1}", tables }),
    });
    const out = await new Engine(config).ask(ask());
    return out.deciders.slice(1).map((entry) => entry.reason);
  };
  const short = "[shadow]\ntime_s = 0.3\n";
  assert.deepEqual(await run({ "dm:a": HTTP(url) }, short), ["shadow time limit"]);
  // the call's own timeout is the smaller, and it bounds the champion alone
  assert.deepEqual(await run({ "dm:a": HTTP(url, "timeout_s = 0.2") }, "[shadow]\ntime_s = 5\n"), ["timeout"]);
  assert.deepEqual(await run({ "dm:a": HTTP(url, "timeout_s = 0.3") }, "[shadow]\ntime_s = 0.05\n", "dm:a"), ["timeout"]);
  const launcher = '[launcher]\ncommand = ["sleep", "5"]\n';
  assert.deepEqual(await run({ "llm:a": 'kind = "llm"' }, short + launcher), ["shadow time limit"]);
});

test("test_shadow_limit_does_not_cut_off_the_host", async (t) => {
  const later = (value) => new Promise((resolve) => setTimeout(resolve, 150, value));
  const config = makeConfig(workspace(t), {
    text: modelsConfig({
      models: { "lib:a": LIB, "llm:b": 'kind = "llm"\nremote = false', "lib:c": LIB },
      tables: "[shadow]\ntime_s = 0.05\n",
    }),
  });
  const adapters = {
    "lib:a": { ask: () => later({ schema: "veta.answer", answer: "yes" }) },
    "lib:c": { ask: () => ({ schema: "veta.answer", answer: "yes" }) },
  };
  const out = await new Engine(config, { adapters, launcher: () => later("yes") }).ask(ask());
  assert.deepEqual(
    out.deciders.slice(1).map((entry) => entry.reason ?? entry.status),
    ["ok", "shadow time limit", "shadow time limit"]
  );
});
