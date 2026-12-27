// Adapters: the closed set through which the registry reaches a model. A failure is
// a Deferral (raised); the engine turns it into a `deferred` entry with its reason.

import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

import { canonicalJson } from "./canonical.mjs";
import { parseJson } from "./contract.mjs";
import { timeoutOf } from "./config.mjs";
import { valueFitsType } from "./rules.mjs";

export class Deferral extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function resolveElement(base, element) {
  if (element.startsWith("~/")) return path.join(os.homedir(), element.slice(2));
  if (element.startsWith("./") || element.startsWith("../")) return path.join(base, element);
  return element;
}

export function resolveCommand(command, base) {
  return command.map((element) => resolveElement(base, element));
}

function signalNumber(signal) {
  return signal === null ? 1 : (os.constants.signals[signal] ?? 1);
}

// The longest delay a timer takes; a longer one would fire at once.
const MAX_TIMER_MS = 2 ** 31 - 1;

function timerMs(seconds) {
  return Math.min(MAX_TIMER_MS, Math.ceil(seconds * 1000));
}

/** A call's limit: `seconds`, and the reason of the deferral when they run out. */
function ownLimit(seconds) {
  return { seconds, reason: "timeout" };
}

/** Run a command: write `input` to stdin, return stdout. Raises Deferral. */
export function runCommand(command, base, input, limit) {
  const [program, ...args] = resolveCommand(command, base);
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(program, args, { stdio: ["pipe", "pipe", "ignore"], detached: true });
    } catch {
      reject(new Deferral("cannot start process"));
      return;
    }
    const chunks = [];
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
      child.stdout.destroy();
      finish(reject, new Deferral(limit.reason));
    }, timerMs(limit.seconds));
    child.on("error", () => finish(reject, new Deferral("cannot start process")));
    child.stdin.on("error", () => {});
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.on("close", (code, signal) => {
      if (code === 0) finish(resolve, Buffer.concat(chunks).toString("utf8"));
      else finish(reject, new Deferral(`exit code ${code ?? -signalNumber(signal)}`));
    });
    child.stdin.end(input + "\n");
  });
}

function validNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

/** Check a veta.answer message against the point's type; return the fields taken from it. */
export function interpretAnswer(message, answerType) {
  if (!isObject(message) || message.schema !== "veta.answer") throw new Deferral("not a veta.answer");
  if (!Object.hasOwn(message, "answer")) throw new Deferral("no answer");
  if (!valueFitsType(message.answer, answerType)) {
    throw new Deferral(`answer does not fit type ${answerType.type}`);
  }
  const result = { status: "ok", answer: message.answer };
  if (Object.hasOwn(message, "confidence")) {
    const { confidence } = message;
    if (!validNumber(confidence) || confidence < 0 || confidence > 1) throw new Deferral("invalid confidence");
    result.confidence = confidence;
  }
  if (Object.hasOwn(message, "interval")) {
    const { interval } = message;
    if (!Array.isArray(interval) || interval.length !== 2 || !interval.every(validNumber)) {
      throw new Deferral("invalid interval");
    }
    result.interval = interval;
  }
  if (isObject(message.cost) && Object.hasOwn(message.cost, "tokens")) {
    const { tokens } = message.cost;
    if (!Number.isInteger(tokens) || tokens < 0) throw new Deferral("invalid cost");
    result.tokens = tokens;
  }
  if (typeof message.explain === "string") result.explain = message.explain;
  return result;
}

function parseAnswerText(text) {
  try {
    return parseJson(text.trim());
  } catch {
    throw new Deferral("not JSON");
  }
}

/** `process`: the ask on stdin, one veta.answer on stdout. */
export async function callProcess(model, base, ask, answerType, limit = ownLimit(timeoutOf(model, "process"))) {
  const output = await runCommand(model.command, base, canonicalJson(ask), limit);
  return interpretAnswer(parseAnswerText(output), answerType);
}

/**
 * `http`: POST the ask, the response body is a veta.answer. `secret` is the bearer value or null.
 * The limit covers the whole exchange, the body included.
 */
export async function callHttp(model, ask, answerType, secret, limit = ownLimit(timeoutOf(model, "http"))) {
  const headers = { "Content-Type": "application/json" };
  if (secret !== null) headers.Authorization = `Bearer ${secret}`;
  const signal = AbortSignal.timeout(timerMs(limit.seconds));
  let text;
  try {
    const response = await fetch(model.url, {
      method: "POST",
      headers,
      body: canonicalJson(ask),
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Deferral(`HTTP ${response.status}`);
    }
    text = await response.text();
  } catch (exc) {
    if (exc instanceof Deferral) throw exc;
    throw new Deferral(signal.aborted ? limit.reason : "connection failed");
  }
  return interpretAnswer(parseAnswerText(text), answerType);
}

/** `library`: an object the host passed in; nothing is imported by name (R7.4). */
export async function callLibrary(adapter, ask, answerType) {
  let message;
  try {
    message = await adapter.ask(ask);
  } catch (exc) {
    throw new Deferral(`library error: ${exc?.message ?? exc}`);
  }
  return interpretAnswer(message, answerType);
}

/** The `[launcher] command` variant: {target, prompt} on stdin, text or {text, tokens} on stdout. */
export async function callLauncherCommand(
  launcher,
  base,
  target,
  prompt,
  limit = ownLimit(timeoutOf(launcher, "launcher"))
) {
  const output = await runCommand(launcher.command, base, canonicalJson({ target, prompt }), limit);
  try {
    const parsed = parseJson(output.trim());
    if (isObject(parsed) && typeof parsed.text === "string") return parsed;
  } catch {
    // plain text
  }
  return output;
}

/** Normalize what a launcher returned to {text, tokens?}; raises Deferral. */
export function launcherResult(raw) {
  const value = typeof raw === "string" ? { text: raw } : raw;
  if (!isObject(value) || typeof value.text !== "string") {
    throw new Deferral("launcher error: result must be a string or {text, tokens}");
  }
  const result = { text: value.text };
  if (value.tokens !== undefined && value.tokens !== null) {
    if (!Number.isInteger(value.tokens) || value.tokens < 0) throw new Deferral("invalid cost");
    result.tokens = value.tokens;
  }
  return result;
}
