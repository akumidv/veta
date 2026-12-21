// Rules are data: the closed set of kinds the module interprets.

import { compareCodePoints } from "./canonical.mjs";

const COMPARATORS = {
  at_least: (v, t) => v >= t,
  above: (v, t) => v > t,
  at_most: (v, t) => v <= t,
  below: (v, t) => v < t,
};

// Constructs Python re and JS RegExp (u flag) do not share; refused at load in both.
const PATTERN_OUTSIDE_SUBSET = /\(\?P<|\(\?<|\\p|\(\?[aiLmsux]+[:)]/;

export function checkPattern(pattern) {
  if (PATTERN_OUTSIDE_SUBSET.test(pattern)) {
    throw new Error(`pattern uses constructs outside the shared regex subset: ${JSON.stringify(pattern)}`);
  }
  new RegExp(pattern, "u");
}

export function valueFitsType(value, answerType) {
  const kind = answerType.type;
  const numeric = typeof value === "number";
  if (kind === "choice") return typeof value === "string" && (answerType.values ?? []).includes(value);
  if (kind === "binary") return typeof value === "boolean";
  if (kind === "number") return numeric;
  if (kind === "probability") return numeric && value >= 0 && value <= 1;
  if (kind === "ranking") {
    if (!Array.isArray(value)) return false;
    const items = answerType.items ?? [];
    const a = [...value].sort(compareCodePoints);
    const b = [...items].sort(compareCodePoints);
    return a.length === b.length && a.every((x, i) => x === b[i]);
  }
  return false;
}

function ruleValues(rule) {
  const kind = rule.kind;
  if (kind === "constant") return [rule.value];
  if (kind === "threshold" || kind === "match") return [rule.then, rule.else];
  return [...Object.values(rule.map), rule.default];
}

export function checkRule(rule, answerType) {
  // Load-time checks; throws naming the problem.
  const kind = rule.kind;
  if (kind === "order") throw new Error("rule kind 'order' is not yet supported");
  if (kind === "constant") {
    if (!Object.hasOwn(rule, "value")) throw new Error("constant rule needs 'value'");
  } else if (kind === "threshold") {
    if (!Object.hasOwn(rule, "feature") && !Object.hasOwn(rule, "fact")) {
      throw new Error("threshold rule needs 'feature' (or 'fact')");
    }
    const present = Object.keys(COMPARATORS).filter((c) => Object.hasOwn(rule, c));
    if (present.length !== 1) {
      throw new Error("threshold rule needs exactly one of at_least, above, at_most, below");
    }
    if (!Object.hasOwn(rule, "then") || !Object.hasOwn(rule, "else")) {
      throw new Error("threshold rule needs 'then' and 'else'");
    }
  } else if (kind === "match") {
    if (!Object.hasOwn(rule, "fact")) throw new Error("match rule needs 'fact'");
    const present = ["equals", "in", "pattern"].filter((o) => Object.hasOwn(rule, o));
    if (present.length !== 1) throw new Error("match rule needs exactly one of equals, in, pattern");
    if (Object.hasOwn(rule, "pattern")) checkPattern(rule.pattern);
    if (!Object.hasOwn(rule, "then") || !Object.hasOwn(rule, "else")) {
      throw new Error("match rule needs 'then' and 'else'");
    }
  } else if (kind === "table") {
    for (const key of ["fact", "map", "default"]) {
      if (!Object.hasOwn(rule, key)) throw new Error(`table rule needs '${key}'`);
    }
  } else {
    throw new Error(`unknown rule kind: ${kind}`);
  }
  for (const value of ruleValues(rule)) {
    if (!valueFitsType(value, answerType)) {
      throw new Error(`rule value ${JSON.stringify(value)} does not fit answer type '${answerType.type}'`);
    }
  }
}

// Python float() on a facts string: digits with underscores between them, an
// optional fraction and exponent; anything else (empty, words, inf, nan) is not a number.
const PYTHON_FLOAT = /^[+-]?(\d(_?\d)*(\.(\d(_?\d)*)?)?|\.\d(_?\d)*)([eE][+-]?\d(_?\d)*)?$/;

// Python float() accepts every Unicode decimal digit (Nd), not just ASCII;
// each Nd run is ten contiguous code points starting at the script's zero.
function asciiDigits(text) {
  let out = "";
  for (const ch of text) {
    if (/\p{Nd}/u.test(ch)) {
      let zero = ch.codePointAt(0);
      while (/\p{Nd}/u.test(String.fromCodePoint(zero - 1))) zero--;
      out += String(ch.codePointAt(0) - zero);
    } else {
      out += ch;
    }
  }
  return out;
}

function parseFloatLikePython(text) {
  const trimmed = asciiDigits(text.trim());
  if (!PYTHON_FLOAT.test(trimmed)) return null;
  const value = Number(trimmed.replaceAll("_", ""));
  return Number.isFinite(value) ? value : null;
}

function numeric(case_, name) {
  const features = case_.features ?? {};
  if (Object.hasOwn(features, name)) {
    const value = features[name];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    return null;
  }
  const facts = case_.facts ?? {};
  const value = facts[name];
  if (typeof value === "string") return parseFloatLikePython(value);
  return null;
}

export function evaluate(rule, case_) {
  const kind = rule.kind;
  if (kind === "constant") return rule.value;
  if (kind === "threshold") {
    const name = rule.feature ?? rule.fact;
    const value = numeric(case_, name);
    if (value === null) return rule.else;
    for (const [comparator, holds] of Object.entries(COMPARATORS)) {
      if (Object.hasOwn(rule, comparator)) {
        return holds(value, rule[comparator]) ? rule.then : rule.else;
      }
    }
  }
  if (kind === "match") {
    const fact = (case_.facts ?? {})[rule.fact];
    if (typeof fact !== "string") return rule.else;
    let hit;
    if (Object.hasOwn(rule, "equals")) hit = fact === rule.equals;
    else if (Object.hasOwn(rule, "in")) hit = rule.in.includes(fact);
    else hit = new RegExp(rule.pattern, "u").test(fact);
    return hit ? rule.then : rule.else;
  }
  const fact = (case_.facts ?? {})[rule.fact];
  if (typeof fact === "string" && Object.hasOwn(rule.map, fact)) return rule.map[fact];
  return rule.default;
}