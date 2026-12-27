// Canonical JSON is RFC 8785 (JCS); the vectors are shared with the Python twin.
// Twin of tests/test_canonical.py.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import { canonicalJson, contentHash } from "./canonical.mjs";
import { parseJson } from "./contract.mjs";
import { REPO } from "./support.mjs";

const VECTORS = JSON.parse(
  fs.readFileSync(path.join(REPO, "conformance", "vectors", "canonical.json"), "utf8")
);

test("test_canonical_vectors", () => {
  for (const vector of VECTORS.vectors) {
    assert.equal(canonicalJson(vector.value), vector.canonical, JSON.stringify(vector.value));
  }
});

test("test_int_beyond_double_refused", () => {
  for (const text of VECTORS.refused_ints) {
    // At the JSON boundary (the reviver sees the literal) and in canonical JSON.
    assert.throws(() => parseJson(text), SyntaxError, text);
    assert.throws(() => canonicalJson(BigInt(text)), RangeError, text);
  }
});

test("test_non_finite_refused", () => {
  for (const value of [NaN, Infinity, -Infinity]) {
    assert.throws(() => canonicalJson(value), RangeError);
  }
});

test("test_bool_is_not_a_number", () => {
  assert.equal(canonicalJson({ flag: true, count: 1 }), '{"count":1,"flag":true}');
});

test("test_hash_is_over_canonical_bytes", () => {
  const value = { b: 1.0, a: [2.5, "x"] };
  const digest = createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
  assert.equal(contentHash(value), "sha256:" + digest.slice(0, 16));
});