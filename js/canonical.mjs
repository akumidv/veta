// Canonical JSON per RFC 8785 (JCS) and content hashes (schemas/README.md, Conventions).
// JSON.stringify already serializes numbers and strings exactly as JCS requires;
// object keys sort by UTF-16 code units, which is JS string order.

import { createHash } from "node:crypto";

const TWO_POW_53 = 2 ** 53;

export function canonicalJson(value) {
  if (value === null) return "null";
  const kind = typeof value;
  if (kind === "boolean") return value ? "true" : "false";
  if (kind === "string") return JSON.stringify(value);
  if (kind === "number") {
    if (!Number.isFinite(value)) throw new RangeError(`non-finite number: ${value}`);
    return JSON.stringify(value);
  }
  if (kind === "bigint") {
    if (value > BigInt(TWO_POW_53) || value < -BigInt(TWO_POW_53)) {
      throw new RangeError(`integer beyond 2^53, not an IEEE-754 double: ${value}`);
    }
    return value.toString();
  }
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (kind === "object") {
    const keys = Object.keys(value).sort();
    return "{" + keys.map((key) => JSON.stringify(key) + ":" + canonicalJson(value[key])).join(",") + "}";
  }
  throw new TypeError(`not a JSON value: ${value}`);
}

export function contentHash(value) {
  const digest = createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
  return "sha256:" + digest.slice(0, 16);
}

// Python sorts strings by code point; JS string order is UTF-16 code units.
// BM25 sums over query tokens in Python's order, so the twin sorts the same way.
export function compareCodePoints(a, b) {
  const aa = Array.from(a);
  const bb = Array.from(b);
  const n = Math.min(aa.length, bb.length);
  for (let i = 0; i < n; i++) {
    const x = aa[i].codePointAt(0);
    const y = bb[i].codePointAt(0);
    if (x !== y) return x - y;
  }
  return aa.length - bb.length;
}