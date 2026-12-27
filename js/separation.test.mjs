// R14.1 — the module imports nothing from a host. Twin of tests/test_separation.py.

import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import { REPO } from "./support.mjs";

test("test_no_host_import", () => {
  const dir = path.join(REPO, "js");
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".mjs") && !f.endsWith(".test.mjs") && f !== "support.mjs")
    .sort();
  for (const file of files) {
    const source = fs.readFileSync(path.join(dir, file), "utf8");
    assert.ok(!source.toLowerCase().includes("akmon"), file);
    for (const match of source.matchAll(/from\s+["']([^"']+)["']|^import\s+["']([^"']+)["']/gm)) {
      const specifier = match[1] ?? match[2];
      assert.ok(
        specifier.startsWith("./") || specifier.startsWith("../") || specifier.startsWith("node:"),
        `${file}: import ${specifier}`
      );
    }
  }
});