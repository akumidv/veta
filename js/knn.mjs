// Lexical kNN: BM25 over the labelled case cache, node built-ins only.

import path from "node:path";

import { compareCodePoints } from "./canonical.mjs";
import { readLines } from "./journal.mjs";

const TOKEN = /[\p{L}\p{N}_]+/gu;
const K1 = 1.2;
const B = 0.75;

export function tokens(text) {
  return text.toLowerCase().match(TOKEN) ?? [];
}

export function loadCases(local, point) {
  return readLines(path.join(local, "cases", `${point}.jsonl`));
}

function bm25Scores(query, docs) {
  const n = docs.length;
  const avgdl = docs.reduce((sum, d) => sum + d.length, 0) / n;
  const df = new Map();
  const tfs = docs.map((doc) => {
    const tf = new Map();
    for (const token of doc) tf.set(token, (tf.get(token) ?? 0) + 1);
    for (const token of tf.keys()) df.set(token, (df.get(token) ?? 0) + 1);
    return tf;
  });
  // Sum over unique query tokens in code-point order, exactly as Python does.
  const unique = [...new Set(query)].sort(compareCodePoints);
  return docs.map((doc, i) => {
    const tf = tfs[i];
    const dl = doc.length;
    let score = 0.0;
    for (const token of unique) {
      const freq = tf.get(token);
      if (freq === undefined) continue;
      const idf = Math.log(1 + (n - df.get(token) + 0.5) / (df.get(token) + 0.5));
      score += (idf * freq * (K1 + 1)) / (freq + K1 * (1 - B + (B * dl) / avgdl));
    }
    return score;
  });
}

function labelKey(label) {
  if (typeof label === "string") return label;
  if (typeof label === "boolean") return label ? "true" : "false";
  return JSON.stringify(label);
}

export function answer(cases, text, k = 5) {
  if (cases.length === 0) return { status: "skipped", reason: "no labelled cases" };
  const docs = cases.map((c) => tokens(c.text));
  const scores = bm25Scores(tokens(text), docs);
  const order = cases
    .map((c, i) => i)
    .sort((a, b) => scores[b] - scores[a] || compareCodePoints(cases[a].case_hash ?? "", cases[b].case_hash ?? ""));
  const neighbours = order.filter((i) => scores[i] > 0).slice(0, k);
  if (neighbours.length === 0) return { status: "skipped", reason: "no neighbour" };
  const votes = new Map();
  const totals = new Map();
  const labels = new Map();
  for (const i of neighbours) {
    const label = cases[i].label;
    const key = labelKey(label);
    labels.set(key, label);
    votes.set(key, (votes.get(key) ?? 0) + 1);
    totals.set(key, (totals.get(key) ?? 0.0) + scores[i]);
  }
  const winner = [...votes.keys()].sort(
    (a, b) => votes.get(b) - votes.get(a) || totals.get(b) - totals.get(a) || compareCodePoints(a, b)
  )[0];
  const label = labels.get(winner);
  return {
    status: "ok",
    answer: label,
    confidence: votes.get(winner) / neighbours.length,
    explain:
      `${votes.get(winner)} of ${neighbours.length} nearest labelled cases ` +
      `say ${labelKey(label)} (k=${k})`,
  };
}