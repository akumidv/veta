// Append-only JSONL stores in local: the journal and the outcomes.

import fs from "node:fs";
import path from "node:path";

import { canonicalJson } from "./canonical.mjs";
import { VetaError, error, parseJson } from "./contract.mjs";

export function now() {
  return new Date().toISOString();
}

export function appendLine(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const line = Buffer.from(canonicalJson(obj) + "\n", "utf8");
  const fd = fs.openSync(filePath, "a+");
  try {
    const size = fs.fstatSync(fd).size;
    if (size > 0) {
      const last = Buffer.alloc(1);
      fs.readSync(fd, last, 0, 1, size - 1);
      if (last[0] !== 0x0a) {
        // A torn tail would swallow this line; drop it (reads ignore it anyway).
        const data = fs.readFileSync(filePath);
        fs.ftruncateSync(fd, data.lastIndexOf(0x0a) + 1);
      }
    }
    fs.writeSync(fd, line);
  } finally {
    fs.closeSync(fd);
  }
}

/** The object lines that parse, for a scan that skips the rest; no file, no lines. */
export function scanLines(filePath) {
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (exc) {
    if (exc.code === "ENOENT" || exc.code === "ENOTDIR") return [];
    throw exc;
  }
  const rows = [];
  for (const line of text.split("\n")) {
    try {
      const row = parseJson(line);
      if (row !== null && typeof row === "object" && !Array.isArray(row)) rows.push(row);
    } catch {
      // torn or broken: not this scan's business
    }
  }
  return rows;
}

export function readLines(filePath) {
  // A torn last line is ignored; a broken line before it is an error (R6.4).
  if (!fs.existsSync(filePath)) return [];
  // Split on \n only: a JCS string may contain a literal U+2028/U+2029.
  const lines = fs.readFileSync(filePath, "utf8").split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const rows = [];
  for (let i = 0; i < lines.length; i++) {
    try {
      rows.push(parseJson(lines[i]));
    } catch (exc) {
      if (i === lines.length - 1) continue;
      throw new VetaError(error(`broken line ${i + 1} in ${filePath}: ${exc.message}`));
    }
  }
  return rows;
}