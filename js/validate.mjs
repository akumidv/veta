// A small validator of the schema subset documented in schemas/README.md.
// Same subset and same files as the Python twin; error texts carry the same meaning.

import { readFileSync } from "node:fs";

const SCHEMAS_DIR = new URL("../schemas/", import.meta.url);
const cache = new Map();

export function loadSchema(name) {
  if (!cache.has(name)) {
    const url = new URL(`${name}.schema.json`, SCHEMAS_DIR);
    cache.set(name, JSON.parse(readFileSync(url, "utf8")));
  }
  return cache.get(name);
}

function typeOk(value, name) {
  switch (name) {
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "boolean":
      return typeof value === "boolean";
    case "number":
      return typeof value === "number";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "null":
      return value === null;
    default:
      return true;
  }
}

function eq(a, b) {
  if (typeof a === "boolean" !== (typeof b === "boolean")) return false;
  if (a !== null && b !== null && typeof a === "object" && typeof b === "object") {
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a)) return a.length === b.length && a.every((x, i) => eq(x, b[i]));
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && eq(a[k], b[k]));
  }
  return a === b;
}

export function validate(value, schema, root = schema, path = "$") {
  if (Object.hasOwn(schema, "$ref")) {
    const name = schema.$ref.replace("#/$defs/", "");
    return validate(value, root.$defs[name], root, path);
  }
  const errors = [];
  const expected = schema.type;
  if (expected !== undefined && !typeOk(value, expected)) {
    return [`${path}: expected ${expected}`];
  }
  if (Object.hasOwn(schema, "enum") && !schema.enum.some((v) => eq(value, v))) {
    errors.push(`${path}: not one of ${JSON.stringify(schema.enum)}`);
  }
  if (Object.hasOwn(schema, "const") && !eq(value, schema.const)) {
    errors.push(`${path}: expected ${JSON.stringify(schema.const)}`);
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) errors.push(`${path}: missing '${key}'`);
    }
    for (const [key, sub] of Object.entries(schema.properties ?? {})) {
      if (Object.hasOwn(value, key)) errors.push(...validate(value[key], sub, root, `${path}.${key}`));
    }
  }
  if (Array.isArray(value) && Object.hasOwn(schema, "items")) {
    value.forEach((item, i) => errors.push(...validate(item, schema.items, root, `${path}[${i}]`)));
  }
  if (typeof value === "number") {
    if (Object.hasOwn(schema, "minimum") && value < schema.minimum) {
      errors.push(`${path}: below minimum ${schema.minimum}`);
    }
    if (Object.hasOwn(schema, "maximum") && value > schema.maximum) {
      errors.push(`${path}: above maximum ${schema.maximum}`);
    }
  }
  if (Object.hasOwn(schema, "anyOf")) {
    if (!schema.anyOf.some((sub) => validate(value, sub, root, path).length === 0)) {
      errors.push(`${path}: matches no anyOf branch`);
    }
  }
  return errors;
}