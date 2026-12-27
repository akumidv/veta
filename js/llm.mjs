// The prompt (prompt-v1) and the parsing of a launcher's text into the point's type.

import { canonicalJson } from "./canonical.mjs";
import { readsOf } from "./config.mjs";
import { parseJson } from "./contract.mjs";
import { valueFitsType } from "./rules.mjs";

export const PROMPT_VERSION = "prompt-v1";

const NUMBER = /-?[0-9]+(\.[0-9]+)?([eE][-+]?[0-9]+)?/;
const EDGE = /^[\s.,;:!?"'`()[\]{}*]+|[\s.,;:!?"'`()[\]{}*]+$/g;

function allowedValues(answerType) {
  switch (answerType.type) {
    case "choice":
      return (answerType.values ?? []).join(", ");
    case "binary":
      return "yes, no";
    case "number":
      return "a number";
    case "probability":
      return "a number from 0 to 1";
    default:
      return "a JSON array that is an ordering of " + canonicalJson(answerType.items ?? []);
  }
}

/** The deterministic prompt text for a point and a case. */
export function buildPrompt(pointId, point, case_) {
  const reads = readsOf(point);
  const lines = [
    `Question: ${point.question ?? pointId}`,
    `Answer type: ${point.answer.type}`,
    `Allowed values: ${allowedValues(point.answer)}`,
  ];
  if (reads.includes("text") && typeof case_.text === "string") lines.push(`Text: ${case_.text}`);
  if (reads.includes("facts") && Object.hasOwn(case_, "facts")) lines.push(`Facts: ${canonicalJson(case_.facts)}`);
  if (reads.includes("features") && Object.hasOwn(case_, "features")) {
    lines.push(`Features: ${canonicalJson(case_.features)}`);
  }
  lines.push("Reply with the answer on one line.");
  return lines.join("\n");
}

function firstLine(text) {
  for (const line of text.split("\n")) {
    if (line.trim()) return line.trim();
  }
  return "";
}

/** The answer value in `text` for `answerType`, or undefined when it does not parse. */
export function parseAnswerValue(text, answerType) {
  const line = firstLine(text);
  const kind = answerType.type;
  if (kind === "choice" || kind === "binary") {
    const word = line.replace(EDGE, "").toLowerCase();
    if (kind === "binary") {
      if (word === "yes" || word === "true") return true;
      if (word === "no" || word === "false") return false;
      return undefined;
    }
    return (answerType.values ?? []).find((value) => value.toLowerCase() === word);
  }
  if (kind === "number" || kind === "probability") {
    const match = NUMBER.exec(line);
    if (match === null) return undefined;
    const value = Number(match[0]);
    return Number.isFinite(value) && valueFitsType(value, answerType) ? value : undefined;
  }
  try {
    const value = parseJson(line);
    return valueFitsType(value, answerType) ? value : undefined;
  } catch {
    return undefined;
  }
}
