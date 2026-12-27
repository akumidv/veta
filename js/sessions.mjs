// A session's budget counters, shared by processes: <local>/sessions.json, one canonical JSON
// line {"<session>": {"calls", "tokens", "time"}}. Every change is made under the store lock.
// A session name is data, so the entries are kept in a Map ("__proto__" is a key like another).

import fs from "node:fs";
import path from "node:path";

import { canonicalJson } from "./canonical.mjs";
import { VetaError, error, parseJson } from "./contract.mjs";
import { withLock } from "./lock.mjs";

const KEEP_S = 7 * 24 * 60 * 60;

function isEntry(value) {
  return value !== null && typeof value === "object" && ["calls", "tokens", "time"].every((key) => Number.isFinite(value[key]));
}

export class Sessions {
  constructor(local, clock) {
    this.local = local;
    this.file = path.join(local, "sessions.json");
    this.clock = clock;
  }

  _read() {
    let text;
    try {
      text = fs.readFileSync(this.file, "utf8");
    } catch (exc) {
      if (exc.code === "ENOENT") return new Map();
      throw exc;
    }
    try {
      const state = parseJson(text);
      if (state === null || typeof state !== "object" || Array.isArray(state)) return new Map();
      const oldest = this.clock() - KEEP_S; // an expired entry counts for nothing
      return new Map(Object.entries(state).filter(([, entry]) => isEntry(entry) && entry.time >= oldest));
    } catch {
      return new Map(); // damaged: no charges, as for the breaker
    }
  }

  _write(state) {
    const temp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, canonicalJson(Object.fromEntries(state)) + "\n", "utf8");
    fs.renameSync(temp, this.file);
  }

  _locked(askId, body) {
    try {
      return withLock(this.local, body, { askId });
    } catch (exc) {
      if (exc instanceof VetaError) throw exc;
      throw new VetaError(error(`cannot write sessions: ${exc.message}`, askId));
    }
  }

  _add(name, calls, tokens, askId) {
    this._locked(askId, () => {
      const state = this._read();
      const entry = state.get(name) ?? { calls: 0, tokens: 0 };
      state.set(name, {
        calls: Math.max(0, entry.calls + calls),
        tokens: entry.tokens + tokens,
        time: this.clock(),
      });
      this._write(state);
    });
  }

  /** Check the budget and count one call in one hold of the lock; false when exhausted. */
  reserve(name, exhausted, askId = null) {
    return this._locked(askId, () => {
      const state = this._read();
      const { calls, tokens } = state.get(name) ?? { calls: 0, tokens: 0 };
      if (exhausted(calls, tokens)) return false;
      state.set(name, { calls: calls + 1, tokens, time: this.clock() });
      this._write(state);
      return true;
    });
  }

  /** Return a reserved call that did not start. */
  giveBack(name, askId = null) {
    this._add(name, -1, 0, askId);
  }

  addTokens(name, tokens, askId = null) {
    this._add(name, 0, tokens, askId);
  }
}
