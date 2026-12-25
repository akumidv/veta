// Test support, the twin of tests/conftest.py. Not a core module and not a
// *.test.mjs file; the separation and no-package checks exclude it.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const CLI = path.join(REPO, "js", "cli.mjs");

export const CHOICE_CONFIG = `schema = "veta.config"

[stores]
local = "r"

[point."report.is_defect"]
question = "Is this report a real defect?"
answer = {type = "choice", values = ["yes", "no"]}
rule = {kind = "threshold", fact = "severity", at_least = 3, then = "yes", else = "no"}
`;

export const KNN_CONFIG = `schema = "veta.config"

[stores]
local = "r"

[models."knn-lexical:default"]
kind = "knn-lexical"

[point."report.is_defect"]
question = "Is this report a real defect?"
answer = {type = "choice", values = ["yes", "no"]}
rule = {kind = "constant", value = "no"}
deciders = ["knn-lexical:default"]
champion = "knn-lexical:default"
`;

export const CASES =
  [
    ["the loop reads the file twice when the cache is cold", "yes"],
    ["the loop reads the file twice when the cache is warm", "yes"],
    ["the loop reads the file twice on a cold start", "yes"],
    ["a loop that reads the file twice with a cold cache", "yes"],
    ["the pricing model reads the market", "no"],
  ]
    .map(([text, label], i) =>
      JSON.stringify({ case_hash: `sha256:${i.toString(16).padStart(16, "0")}`, text, label, source: "gate" })
    )
    .join("\n") + "\n";

export function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "veta-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

export function makeConfig(root, { text = CHOICE_CONFIG, files = {}, folder = "conf" } = {}) {
  const conf = path.join(root, folder);
  fs.mkdirSync(conf, { recursive: true });
  const config = path.join(conf, "config.toml");
  fs.writeFileSync(config, text, "utf8");
  for (const [rel, content] of Object.entries(files)) {
    const filePath = path.join(conf, rel);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, "utf8");
  }
  return config;
}

export function cli(config, command, lines, cwd = undefined, env = undefined) {
  const input = lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line)) + "\n").join("");
  const proc = spawnSync(process.execPath, [CLI, command, "--config", config], { input, encoding: "utf8", cwd, env: env === undefined ? process.env : { ...process.env, ...env } });
  const out = proc.stdout.split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line));
  return [proc.status, out];
}

// Like cli(), but does not block the event loop: needed when the fake server lives in this process.
export function cliAsync(config, command, lines, env = undefined) {
  const input = lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line)) + "\n").join("");
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, command, "--config", config], {
      env: env === undefined ? process.env : { ...process.env, ...env },
    });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve([code, stdout.split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line))]);
    });
    child.stdin.end(input);
  });
}

export function ask({ point = "report.is_defect", case: case_ = {}, ...extra } = {}) {
  return { schema: "veta.ask", point, case: case_, ...extra };
}

export function withoutCost(answer) {
  return { ...answer, deciders: answer.deciders.map(({ cost, ...rest }) => rest) };
}

// A slice-2 configuration: models by id (TOML lines), one choice point naming them.
export function modelsConfig({
  models,
  deciders = Object.keys(models),
  champion = "rule",
  answer = 'answer = {type = "choice", values = ["yes", "no"]}',
  rule = 'rule = {kind = "constant", value = "no"}',
  pointExtra = "",
  tables = "",
}) {
  const modelTables = Object.entries(models)
    .map(([id, body]) => `[models."${id}"]\n${body}\n`)
    .join("\n");
  const deciderList = deciders.map((id) => JSON.stringify(id)).join(", ");
  return `schema = "veta.config"

[stores]
local = "r"

${modelTables}
[point."report.is_defect"]
question = "Is this report a real defect?"
${answer}
${rule}
deciders = [${deciderList}]
champion = ${JSON.stringify(champion)}
${pointExtra}

${tables}
`;
}

export function answerBody(answer, extra = {}) {
  return JSON.stringify({ schema: "veta.answer", answer, ...extra });
}

// A local HTTP server on 127.0.0.1 that replies from a queue ({status, body, delay_ms});
// the last reply repeats. Records every request.
export async function startServer(t, replies) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      requests.push({ headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
      const reply = replies[Math.min(requests.length, replies.length) - 1];
      setTimeout(() => {
        res.writeHead(reply.status ?? 200, { "Content-Type": "application/json" });
        res.end(reply.body ?? "");
      }, reply.delay_ms ?? 0);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { url: `http://127.0.0.1:${server.address().port}/`, requests };
}
