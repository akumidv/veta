// The store lock: <local>/lock, created exclusively, holding a random token. Held only while a
// store is read and written, never during a model call. The body is synchronous, so asks in
// flight in one process cannot interleave inside it.

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { VetaError, error } from "./contract.mjs";

const RETRY_MS = 10;
const STALE_MS = 10_000; // a lock file older than this is a crash's
const WAIT_MS = 15_000;

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isStale(file, staleMs) {
  try {
    return Date.now() - fs.statSync(file).mtimeMs > staleMs;
  } catch (exc) {
    if (exc.code === "ENOENT") return false;
    throw exc;
  }
}

function acquire(file, token, askId, { staleMs = STALE_MS, waitMs = WAIT_MS }) {
  const started = performance.now();
  for (;;) {
    try {
      fs.writeFileSync(file, token, { flag: "wx" });
      return;
    } catch (exc) {
      if (exc.code !== "EEXIST") throw exc;
    }
    if (performance.now() - started >= waitMs) throw new VetaError(error(`cannot lock ${file}`, askId));
    if (isStale(file, staleMs)) fs.rmSync(file, { force: true });
    else sleep(RETRY_MS);
  }
}

function release(file, token) {
  try {
    if (fs.readFileSync(file, "utf8") === token) fs.unlinkSync(file);
  } catch (exc) {
    if (exc.code !== "ENOENT") throw exc;
  }
}

/** Run the synchronous `body` while holding the lock of `local`; `askId` goes into a refusal. */
export function withLock(local, body, { askId = null, ...limits } = {}) {
  const file = path.join(local, "lock");
  const token = randomBytes(16).toString("hex");
  fs.mkdirSync(local, { recursive: true });
  acquire(file, token, askId, limits);
  try {
    return body();
  } finally {
    release(file, token);
  }
}
