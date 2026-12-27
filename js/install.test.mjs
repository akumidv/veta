// The packed package works once npm has installed it: the command (a symlink) and the import.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));

/** The first fenced block of the language in the README's quick start, so the example cannot rot. */
function readmeBlock(language) {
  const quickStart = fs.readFileSync(path.join(REPO, "README.md"), "utf8").split("## Quick start")[1];
  return quickStart.split("```" + language + "\n")[1].split("```")[0];
}

test("test_installed_package_answers", (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "veta-install-"));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  // `npm test` hands its own settings down as npm_* variables; the host's npm would not have them
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^npm_/i.test(key)));
  const npm = (args, cwd) => execFileSync("npm", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const [{ filename, files }] = JSON.parse(npm(["pack", "--json", "--pack-destination", folder], REPO));
  const packed = files.map((file) => file.path);
  assert.deepEqual(packed.filter((name) => !/^(js|schemas)\/|^(package\.json|README\.md|LICENSE)$/.test(name)), []);
  assert.deepEqual(packed.filter((name) => name.endsWith(".test.mjs")), []);

  fs.writeFileSync(path.join(folder, "package.json"), '{"name": "host", "private": true}');
  npm(["install", "--offline", "--no-audit", "--no-fund", `./${filename}`], folder);

  fs.writeFileSync(path.join(folder, "veta.toml"), readmeBlock("toml"));
  const ask = { schema: "veta.ask", point: "report.is_defect", case: { features: { severity: 4 } } };
  const out = execFileSync(path.join(folder, "node_modules", ".bin", "veta"), ["ask", "--config", "veta.toml"], {
    cwd: folder,
    input: JSON.stringify(ask) + "\n",
    encoding: "utf8",
  });
  assert.equal(JSON.parse(out).answer, "yes");

  fs.writeFileSync(path.join(folder, "host.mjs"), readmeBlock("js") + "\nconsole.log(answer.answer, engine.pending().length);\n");
  assert.equal(execFileSync("node", ["host.mjs"], { cwd: folder, encoding: "utf8" }), "yes 1\n");
});
