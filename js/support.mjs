// Test support, the twin of tests/conftest.py. Not a core module and not a
// *.test.mjs file; the separation and no-package checks exclude it.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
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

export function cli(config, command, lines, cwd = undefined) {
  const input = lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line)) + "\n").join("");
  const proc = spawnSync(process.execPath, [CLI, command, "--config", config], { input, encoding: "utf8", cwd });
  const out = proc.stdout.split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line));
  return [proc.status, out];
}

export function ask({ point = "report.is_defect", case: case_ = {}, ...extra } = {}) {
  return { schema: "veta.ask", point, case: case_, ...extra };
}

export function withoutCost(answer) {
  return { ...answer, deciders: answer.deciders.map(({ cost, ...rest }) => rest) };
}