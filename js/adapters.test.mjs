// R7 — the registry reaches every model through a closed set of adapters.
// Twin of tests/test_adapters.py.

import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import { contentHash } from "./canonical.mjs";
import { Engine, VetaError } from "./index.mjs";
import { REPO, answerBody, ask, makeConfig, modelsConfig, startServer, workspace } from "./support.mjs";

function script(config, name, body) {
  const file = path.join(path.dirname(config), name);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, "utf8");
  fs.chmodSync(file, 0o755);
}

function processConfig(root, body, extra = "", folder = "conf") {
  const text = modelsConfig({
    models: { "ext:proc": `kind = "external"\nadapter = "process"\ncommand = ["./m.sh"]\n${extra}` },
    champion: "ext:proc",
  });
  const config = makeConfig(root, { text, folder });
  script(config, "m.sh", body);
  return config;
}

function modelEntry(answer) {
  return answer.deciders.find((entry) => entry.model !== undefined);
}

test("test_process_adapter", async (t) => {
  const root = workspace(t);
  const config = processConfig(
    root,
    `cat > "$(dirname "$0")/seen.json"\necho '{"schema":"veta.answer","answer":"yes","confidence":0.8,"cost":{"tokens":7},"explain":"sure"}'`
  );
  const engine = new Engine(config);
  const answer = await engine.ask(ask({ ask_id: "a-1", case: { text: "x" }, want: { explain: true } }));
  assert.equal(answer.answer, "yes");
  assert.equal(answer.answered_by.model, "ext:proc");
  assert.equal(answer.confidence, 0.8);
  assert.equal(answer.explain, "sure");
  assert.equal(modelEntry(answer).cost.tokens, 7);
  // the ask arrives canonical, on one line, with its ask_id
  const seen = fs.readFileSync(path.join(path.dirname(config), "seen.json"), "utf8");
  assert.equal(
    seen,
    '{"ask_id":"a-1","case":{"text":"x"},"point":"report.is_defect","schema":"veta.ask","want":{"explain":true}}\n'
  );

  const failures = [
    ["exit 3", "exit code 3"],
    ["echo not-json", "not JSON"],
    [`echo '{"schema":"veta.ask"}'`, "not a veta.answer"],
    [`echo '{"schema":"veta.answer"}'`, "no answer"],
    [`echo '{"schema":"veta.answer","answer":"maybe"}'`, "answer does not fit type choice"],
    [`echo '{"schema":"veta.answer","answer":"yes","confidence":2}'`, "invalid confidence"],
    [`echo '{"schema":"veta.answer","answer":"yes","interval":[1]}'`, "invalid interval"],
    [`echo '{"schema":"veta.answer","answer":"yes","cost":{"tokens":-1}}'`, "invalid cost"],
  ];
  for (const [i, [body, reason]] of failures.entries()) {
    const bad = new Engine(processConfig(root, body, "", `bad${i}`));
    const out = await bad.ask(ask());
    assert.equal(out.answer, "no", reason);
    assert.equal(out.answered_by.model, "rule");
    assert.equal(modelEntry(out).status, "deferred");
    assert.equal(modelEntry(out).reason, reason);
  }

  const missing = makeConfig(root, {
    text: modelsConfig({
      models: { "ext:proc": 'kind = "external"\nadapter = "process"\ncommand = ["./nope.sh"]' },
      champion: "ext:proc",
    }),
    folder: "missing",
  });
  const lost = await new Engine(missing).ask(ask());
  assert.equal(modelEntry(lost).reason, "cannot start process");
});

test("test_process_timeout_kills_group", async (t) => {
  const root = workspace(t);
  const marker = path.join(root, "alive");
  const config = processConfig(root, `(sleep 1; touch "${marker}") &\nsleep 30`, "timeout_s = 0.3\n");
  const started = Date.now();
  const out = await new Engine(config).ask(ask());
  assert.ok(Date.now() - started < 5000);
  assert.equal(modelEntry(out).reason, "timeout");
  assert.equal(out.answer, "no");
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.ok(!fs.existsSync(marker), "the background child of the group was killed");
});

function httpConfig(root, url, extra = "", folder = "conf") {
  return makeConfig(root, {
    text: modelsConfig({
      models: { "dm:remote": `kind = "decision-model"\nurl = "${url}"\n${extra}` },
      champion: "dm:remote",
    }),
    folder,
  });
}

test("test_http_adapter", async (t) => {
  const root = workspace(t);
  const server = await startServer(t, [
    { body: answerBody("yes", { confidence: 0.7, interval: [0, 1] }) },
    { status: 503, body: "busy" },
    { body: "{not json" },
    { body: answerBody("yes"), delay_ms: 1500 },
  ]);
  const engine = new Engine(httpConfig(root, server.url, "timeout_s = 0.4\n"));
  const first = await engine.ask(ask({ ask_id: "a-1", case: { text: "x" } }));
  assert.equal(first.answer, "yes");
  assert.equal(first.answered_by.decider, "decision-model");
  assert.deepEqual(first.interval, [0, 1]);
  assert.equal(server.requests[0].headers["content-type"], "application/json");
  assert.equal(JSON.parse(server.requests[0].body).ask_id, "a-1");
  assert.equal(server.requests[0].headers.authorization, undefined);

  const reasons = [];
  for (let i = 0; i < 3; i++) {
    const out = await engine.ask(ask());
    assert.equal(out.answer, "no");
    reasons.push(modelEntry(out).reason);
  }
  assert.deepEqual(reasons, ["HTTP 503", "not JSON", "timeout"]);

  const dead = httpConfig(root, "http://127.0.0.1:1/", "", "dead");
  const refused = await new Engine(dead).ask(ask());
  assert.equal(modelEntry(refused).reason, "connection failed");
});

test("test_http_api_key_env", async (t) => {
  const root = workspace(t);
  const server = await startServer(t, [{ body: answerBody("yes") }]);
  const config = httpConfig(root, server.url, 'api_key_env = "VETA_TEST_KEY_X"\n');
  delete process.env.VETA_TEST_KEY_X;
  const engine = new Engine(config);
  const missing = await engine.ask(ask());
  assert.equal(modelEntry(missing).reason, "missing secret VETA_TEST_KEY_X");
  assert.equal(server.requests.length, 0);
  t.after(() => delete process.env.VETA_TEST_KEY_X);
  process.env.VETA_TEST_KEY_X = "s3cret";
  const out = await engine.ask(ask());
  assert.equal(out.answer, "yes");
  assert.equal(server.requests[0].headers.authorization, "Bearer s3cret");
});

test("test_launcher_adapter", async (t) => {
  const root = workspace(t);
  const text = modelsConfig({
    models: { "llm:large": 'kind = "llm"\ntarget = "big"' },
    champion: "llm:large",
    pointExtra: 'reads = ["text"]',
  });
  const config = makeConfig(root, { text });
  const calls = [];
  const replies = ["  Yes.  ", { text: "No!\nbecause", tokens: 12 }, "perhaps", "yes"];
  const launcher = async (target, prompt) => {
    calls.push([target, prompt]);
    const reply = replies[calls.length - 1];
    if (calls.length === 4) throw new Error("host down");
    return reply;
  };
  const engine = new Engine(config, { launcher });
  const one = await engine.ask(ask({ case: { text: "boom" } }));
  assert.equal(one.answer, "yes");
  assert.equal(one.answered_by.params, "prompt-v1");
  assert.equal(calls[0][0], "big");
  assert.ok(calls[0][1].includes("Text: boom"));
  const entry = modelEntry(one);
  assert.match(entry.prompt, /^sha256:[0-9a-f]{16}$/);
  assert.ok(!JSON.stringify(one).includes("boom"));
  const two = await engine.ask(ask({ case: { text: "boom" } }));
  assert.equal(two.answer, "no");
  assert.equal(modelEntry(two).cost.tokens, 12);
  assert.equal(modelEntry(two).prompt, entry.prompt);
  const three = await engine.ask(ask());
  assert.equal(three.answer, "no");
  assert.equal(modelEntry(three).status, "deferred");
  assert.equal(modelEntry(three).reason, "unparsable");
  const four = await engine.ask(ask());
  assert.equal(modelEntry(four).reason, "launcher error: host down");
  const journal = fs.readFileSync(path.join(path.dirname(config), "r", "journal.jsonl"), "utf8");
  assert.ok(!journal.includes("boom") && !journal.includes("Reply with"));
  assert.ok(journal.includes('"prompt":"sha256:'));

  // the [launcher] command variant: JSON {target, prompt} on stdin
  const viaCommand = makeConfig(root, {
    text: text + '\n[launcher]\ncommand = ["./launch.sh"]\n',
    folder: "cmd",
  });
  script(
    viaCommand,
    "launch.sh",
    `cat > "$(dirname "$0")/seen.json"\necho '{"text":"yes","tokens":3}'`
  );
  const out = await new Engine(viaCommand).ask(ask({ case: { text: "boom" } }));
  assert.equal(out.answer, "yes");
  assert.equal(modelEntry(out).cost.tokens, 3);
  const seen = JSON.parse(fs.readFileSync(path.join(path.dirname(viaCommand), "seen.json"), "utf8"));
  assert.deepEqual(Object.keys(seen), ["prompt", "target"]);
  assert.equal(seen.target, "big");
  assert.equal(seen.prompt, calls[0][1]);

  // a launcher process that prints plain, unparsable text defers
  script(viaCommand, "launch.sh", "echo 'I cannot say'");
  const lost = await new Engine(viaCommand).ask(ask());
  assert.equal(modelEntry(lost).reason, "unparsable");
  assert.equal(lost.answered_by.model, "rule");

  // a callable takes precedence over [launcher]
  const preferred = await new Engine(viaCommand, { launcher: () => "no" }).ask(ask());
  assert.equal(preferred.answer, "no");
  assert.equal(preferred.answered_by.model, "llm:large");
});

test("test_launcher_refused_without_one", (t) => {
  const config = makeConfig(workspace(t), {
    text: modelsConfig({ models: { "llm:large": 'kind = "llm"' }, champion: "llm:large" }),
  });
  assert.throws(
    () => new Engine(config),
    (exc) => exc instanceof VetaError && exc.message.error.includes("llm:large") && exc.message.error.includes("launcher")
  );
});

test("test_library_adapter_explicit", async (t) => {
  const root = workspace(t);
  const text = modelsConfig({
    models: { "lib:one": 'kind = "external"\nadapter = "library"', "lib:two": 'kind = "math"\nadapter = "library"' },
    champion: "lib:one",
  });
  const config = makeConfig(root, { text });
  assert.throws(
    () => new Engine(config),
    (exc) => exc instanceof VetaError && exc.message.error.includes("lib:one") && exc.message.error.includes("library")
  );
  assert.throws(() => new Engine(config, { adapters: { "lib:one": {} } }), VetaError);

  const seen = [];
  const adapters = {
    "lib:one": { ask: async (message) => (seen.push(message), { schema: "veta.answer", answer: "yes" }) },
    "lib:two": {
      ask() {
        throw new Error("boom");
      },
    },
  };
  const engine = new Engine(config, { adapters });
  const out = await engine.ask(ask({ case: { text: "x" } }));
  assert.equal(out.answer, "yes");
  assert.equal(out.answered_by.model, "lib:one");
  assert.equal(seen[0].case.text, "x");
  assert.match(seen[0].ask_id, /^a-/);
  const second = out.deciders.find((entry) => entry.model === "lib:two");
  assert.equal(second.status, "deferred");
  assert.equal(second.reason, "library error: boom");
});

test("test_core_has_no_dynamic_import", () => {
  // R7.4: nothing is loaded by name.
  const dir = path.join(REPO, "js");
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".mjs") && !f.endsWith(".test.mjs") && f !== "support.mjs");
  assert.ok(files.includes("adapters.mjs"));
  for (const file of files) {
    const source = fs.readFileSync(path.join(dir, file), "utf8");
    assert.ok(!/\bimport\s*\(/.test(source), `${file}: dynamic import()`);
    assert.ok(!/\brequire\b|createRequire/.test(source), `${file}: require`);
  }
});

test("test_unexpected_adapter_exception_names_only_its_type", async (t) => {
  const root = workspace(t);
  const text = modelsConfig({ models: { "lib:one": 'kind = "math"\nadapter = "library"' }, champion: "lib:one" });
  const config = makeConfig(root, { text });
  const engine = new Engine(config, { adapters: { "lib:one": { ask: async () => ({}) } } });
  engine._callAdapter = async () => {
    throw new TypeError("token=hunter2");
  };
  const out = await engine.ask(ask({ case: { text: "x" } }));
  const lib = out.deciders.find((entry) => entry.model === "lib:one");
  assert.equal(lib.reason, "error: TypeError");
  assert.equal(out.answer, "no");
});

const FULL_CASE = { text: "zebra", features: { n: 1 }, facts: { severity: "4" } };

// Ask one decider of each kind that receives the case; return what each got.
async function received(t, pointExtra, extra) {
  const root = workspace(t);
  const server = await startServer(t, [{ body: answerBody("yes") }]);
  const text = modelsConfig({
    models: {
      "ext:proc": 'kind = "external"\nadapter = "process"\ncommand = ["./m.sh"]',
      "ext:http": `kind = "external"\nadapter = "http"\nurl = "${server.url}"`,
      "llm:a": 'kind = "llm"',
      "lib:a": 'kind = "external"\nadapter = "library"',
    },
    pointExtra: `sampling = {remote = 1}\n${pointExtra}`,
  });
  const config = makeConfig(root, { text });
  script(config, "m.sh", `cat > "$(dirname "$0")/seen.json"\necho '{"schema":"veta.answer","answer":"yes"}'`);
  let library, prompt;
  const engine = new Engine(config, {
    adapters: { "lib:a": { ask: (message) => ((library = message), { schema: "veta.answer", answer: "yes" }) } },
    launcher: (target, text_) => ((prompt = text_), "yes"),
  });
  const out = await engine.ask(ask({ ask_id: "a-1", case: { ...FULL_CASE, other: "x" }, ...extra }));
  assert.ok(out.deciders.every((entry) => entry.status === "ok"));
  const process_ = JSON.parse(fs.readFileSync(path.join(path.dirname(config), "seen.json"), "utf8"));
  const journal = fs.readFileSync(path.join(path.dirname(config), "r", "journal.jsonl"), "utf8");
  return {
    sent: [process_, JSON.parse(server.requests[0].body), library],
    prompt,
    caseHash: JSON.parse(journal).case_hash,
  };
}

test("test_only_read_fields_sent", async (t) => {
  const extra = { artifact: "pr:1", subject: "s:1", session: "sess-1", want: { explain: false }, other: 1 };
  const { sent, prompt, caseHash } = await received(t, 'reads = ["facts"]', extra);
  const expected = {
    schema: "veta.ask",
    ask_id: "a-1",
    point: "report.is_defect",
    case: { facts: { severity: "4" } },
    want: { explain: false },
  };
  for (const message of sent) assert.deepEqual(message, expected);
  assert.ok(prompt.includes("Facts:") && !prompt.includes("zebra") && !prompt.includes("Features:"));
  assert.equal(caseHash, contentHash({ ...FULL_CASE, other: "x" }), "the hash is of the case as received");
});

test("test_reads_absent_sends_all", async (t) => {
  const { sent } = await received(t, "", {});
  for (const message of sent) {
    assert.deepEqual(message, {
      schema: "veta.ask",
      ask_id: "a-1",
      point: "report.is_defect",
      case: FULL_CASE,
    });
  }
});
