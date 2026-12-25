// The circuit-breaker: per-model consecutive failures, kept in <local>/breaker.json so it
// holds across CLI runs. State is read before each use and written only when it changes.

import fs from "node:fs";
import path from "node:path";

import { canonicalJson } from "./canonical.mjs";
import { parseJson } from "./contract.mjs";

export class Breaker {
  constructor(local, clock) {
    this.file = path.join(local, "breaker.json");
    this.clock = clock;
  }

  _read() {
    let text;
    try {
      text = fs.readFileSync(this.file, "utf8");
    } catch (exc) {
      if (exc.code === "ENOENT") return {};
      throw exc;
    }
    try {
      const state = parseJson(text);
      return state !== null && typeof state === "object" && !Array.isArray(state) ? state : {};
    } catch {
      return {}; // a damaged state file must not stop an ask: the rule always holds
    }
  }

  _write(before, after) {
    if (canonicalJson(before) === canonicalJson(after)) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, canonicalJson(after) + "\n", "utf8");
    fs.renameSync(temp, this.file);
  }

  /** True while the model's breaker is open: `failures` reached and the pause not over. */
  isOpen(modelId, limits) {
    const entry = this._read()[modelId];
    if (entry === undefined || entry.failures < limits.failures) return false;
    return this.clock() - entry.opened_at < limits.pause_s;
  }

  recordFailure(modelId, limits) {
    const state = this._read();
    const failures = (state[modelId]?.failures ?? 0) + 1;
    const opened = failures >= limits.failures ? this.clock() : null;
    this._write(state, { ...state, [modelId]: { failures, opened_at: opened } });
  }

  recordSuccess(modelId) {
    const state = this._read();
    if (!Object.hasOwn(state, modelId)) return;
    const { [modelId]: _closed, ...rest } = state;
    this._write(state, rest);
  }
}
