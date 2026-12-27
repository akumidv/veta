// The engine: the champion answers, the rule always holds, every ask is journalled.

import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { Deferral, callHttp, callLauncherCommand, callLibrary, callProcess, launcherResult } from "./adapters.mjs";
import { Breaker } from "./breaker.mjs";
import { contentHash } from "./canonical.mjs";
import { CASE_FIELDS, adapterOf, breakerOf, isRemote, loadConfig, readsOf, timeoutOf } from "./config.mjs";
import { PREFIX, VetaError, error, kindError } from "./contract.mjs";
import { appendLine, now, readLines, scanLines } from "./journal.mjs";
import * as knn from "./knn.mjs";
import { PROMPT_VERSION, buildPrompt, parseAnswerValue } from "./llm.mjs";
import { withLock } from "./lock.mjs";
import * as rules from "./rules.mjs";
import { Sessions } from "./sessions.mjs";
import { loadSchema, validate } from "./validate.mjs";

function ms(since) {
  return Math.max(0, Math.round(performance.now() - since));
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sampled(askId, modelId, rate) {
  // Deterministic, identical in the twins: the first 8 hex digits of sha256 as a fraction of 2^32.
  const digest = createHash("sha256").update(`${askId}\n${modelId}`, "utf8").digest("hex");
  return parseInt(digest.slice(0, 8), 16) / 2 ** 32 < rate;
}

function paramsOf(model) {
  return model.kind === "llm" ? PROMPT_VERSION : "default";
}

function overBudget(limits, calls, tokens) {
  return (
    (limits.calls !== undefined && calls >= limits.calls) || (limits.tokens !== undefined && tokens >= limits.tokens)
  );
}

const SHADOW_LIMIT = "shadow time limit";

/** The case a decider may see: the fields the point reads that the ask's case has. */
function reducedCase(case_, reads) {
  return Object.fromEntries(
    CASE_FIELDS.filter((key) => reads.includes(key) && Object.hasOwn(case_, key)).map((key) => [key, case_[key]])
  );
}

/** The challengers the shadow limit bounds: the champion and `builtin` deciders are exempt. */
function inShadow(call) {
  return !call.isChampion && adapterOf(call.model) !== "builtin";
}

/** The smaller of the call's own timeout and the shadow time left, with the reason it defers by. */
function limitOf(call, ownS) {
  if (inShadow(call)) {
    const leftS = Math.max(0, call.shadow.deadline - performance.now()) / 1000;
    if (leftS < ownS) return { seconds: leftS, reason: SHADOW_LIMIT };
  }
  return { seconds: ownS, reason: "timeout" };
}

/** Whether `label` can label an answer of the type; a probability also takes the event itself. */
function labelFits(label, answerType) {
  return rules.valueFitsType(label, answerType) || (answerType.type === "probability" && typeof label === "boolean");
}

function valueFits(value, answerType) {
  return (answerType.type === "number" || answerType.type === "probability") && rules.valueFitsType(value, answerType);
}

export class Engine {
  constructor(configPath, { adapters = null, launcher = null, clock = null } = {}) {
    this.config = loadConfig(configPath);
    this.adapters = adapters ?? {};
    this.launcher = launcher;
    this.clock = clock ?? (() => Date.now() / 1000);
    this.breaker = new Breaker(this.config.local, this.clock);
    this.sessions = new Sessions(this.config.local, this.clock);
    this.sessionCalls = 0;
    this.sessionTokens = 0;
    this._stateHashes = new Map();
    this._checkCreation();
  }

  _checkCreation() {
    for (const point of Object.values(this.config.points)) {
      for (const modelId of point.deciders ?? []) {
        const model = this.config.models[modelId];
        const adapter = adapterOf(model);
        if (adapter === "library" && typeof this.adapters[modelId]?.ask !== "function") {
          throw new VetaError(error(`model '${modelId}': library adapter needs the API (an object in adapters)`));
        }
        if (adapter === "launcher" && this.launcher === null && this.config.launcher === null) {
          throw new VetaError(
            error(`model '${modelId}' (kind '${model.kind}') needs a launcher: pass one to the Engine or configure [launcher]`)
          );
        }
      }
    }
  }

  _stateHash(pointId) {
    if (!this._stateHashes.has(pointId)) {
      const point = this.config.points[pointId];
      const deciders = point.deciders ?? [];
      const models = {};
      for (const modelId of deciders) {
        models[modelId] = Object.fromEntries(
          Object.entries(this.config.models[modelId]).filter(([key]) => !key.endsWith("_env"))
        );
      }
      const params = Object.fromEntries(deciders.map((modelId) => [modelId, paramsOf(this.config.models[modelId])]));
      this._stateHashes.set(pointId, contentHash({ point, models, params }));
    }
    return this._stateHashes.get(pointId);
  }

  async _launch(call, prompt) {
    const { modelId, model } = call;
    let raw;
    if (this.launcher !== null) {
      try {
        raw = await this.launcher(model.target ?? modelId, prompt);
      } catch (exc) {
        throw new Deferral(`launcher error: ${exc?.message ?? exc}`);
      }
    } else {
      const { launcher, base } = this.config;
      const limit = limitOf(call, timeoutOf(launcher, "launcher"));
      raw = await callLauncherCommand(launcher, base, model.target ?? modelId, prompt, limit);
    }
    return launcherResult(raw);
  }

  async _callAdapter(call) {
    const { pointId, point, modelId, model, ask, context } = call;
    const adapter = adapterOf(model);
    const answerType = point.answer;
    if (adapter === "builtin") {
      const cases = knn.loadCases(this.config.local, pointId);
      return knn.answer(cases, ask.case.text ?? "", model.k ?? 5);
    }
    if (adapter === "process") {
      const limit = limitOf(call, timeoutOf(model, "process"));
      return callProcess(model, this.config.base, ask, answerType, limit);
    }
    if (adapter === "library") return callLibrary(this.adapters[modelId], ask, answerType);
    if (adapter === "http") {
      let secret = null;
      if (model.api_key_env !== undefined) {
        secret = process.env[model.api_key_env] ?? "";
        if (!secret) throw new Deferral(`missing secret ${model.api_key_env}`);
      }
      this._charge(call);
      const result = await callHttp(model, ask, answerType, secret, limitOf(call, timeoutOf(model, "http")));
      if (secret !== null && typeof result.explain === "string") {
        result.explain = result.explain.split(secret).join("[redacted]");
      }
      return result;
    }
    // launcher
    const prompt = buildPrompt(pointId, point, ask.case);
    context.prompt = contentHash(prompt);
    this._charge(call);
    const { text, tokens } = await this._launch(call, prompt);
    const answer = parseAnswerValue(text, answerType);
    if (answer === undefined) throw new Deferral("unparsable");
    return tokens === undefined ? { status: "ok", answer } : { status: "ok", answer, tokens };
  }

  _charge(call) {
    // A remote call that starts counts; the adapters that need a secret charge after resolving it.
    if (call.charged || !isRemote(call.model)) return;
    call.charged = true;
    call.budget.calls += 1;
    // a stored session was counted before the call, in _skip
    if (call.session === null) this.sessionCalls += 1;
  }

  _addTokens(call, tokens) {
    call.budget.tokens += tokens;
    if (call.session === null) this.sessionTokens += tokens;
    else this.sessions.addTokens(call.session, tokens, call.givenId);
  }

  _skip(call) {
    const { model, modelId, isChampion, askId, point, budget } = call;
    const remote = isRemote(model);
    const adapter = adapterOf(model);
    if (remote && !isChampion && !sampled(askId, modelId, point.sampling?.remote ?? 0)) return "sampling";
    if (inShadow(call) && performance.now() >= call.shadow.deadline) return SHADOW_LIMIT;
    if (adapter !== "builtin" && this.breaker.isOpen(modelId, breakerOf(model))) return "circuit open";
    if (remote) {
      if (overBudget(call.askLimits, budget.calls, budget.tokens)) return "over budget";
      const exhausted = (calls, tokens) => overBudget(this.config.budget, calls, tokens);
      if (call.session === null) {
        if (exhausted(this.sessionCalls, this.sessionTokens)) return "over budget";
      } else if (!this.sessions.reserve(call.session, exhausted, call.givenId)) {
        return "over budget";
      }
    }
    return null;
  }

  async _runModel(call) {
    const skipped = this._skip(call);
    if (skipped !== null) return { status: "skipped", reason: skipped };
    const result = await this._attempt(call);
    if (isRemote(call.model)) {
      // a reserved call that did not start (a missing secret) is given back
      if (call.session !== null && !call.charged) this.sessions.giveBack(call.session, call.givenId);
      if (result.tokens !== undefined) this._addTokens(call, result.tokens);
    }
    return result;
  }

  async _attempt(call) {
    const { model, modelId } = call;
    const adapter = adapterOf(model);
    try {
      // remote adapters charge inside _callAdapter, after the secret is resolved
      if (adapter === "library" || adapter === "process" || adapter === "builtin") this._charge(call);
      const result = await this._callAdapter(call);
      if (adapter !== "builtin") this.breaker.recordSuccess(modelId);
      return result;
    } catch (exc) {
      if (adapter !== "builtin") this.breaker.recordFailure(modelId, breakerOf(model));
      const reason = exc instanceof Deferral ? exc.reason : `error: ${exc?.constructor?.name ?? "Error"}`;
      // the limit is spent, whatever the timer's rounding left of it
      if (reason === SHADOW_LIMIT) call.shadow.deadline = -Infinity;
      return { status: "deferred", reason };
    }
  }

  _refuseRepeated(askId) {
    if (this._journalled(askId).length) {
      throw new VetaError(error(`repeated ask_id: ${askId}`, askId));
    }
  }

  /** The journal lines with the id. */
  _journalled(askId) {
    try {
      return scanLines(path.join(this.config.local, "journal.jsonl")).filter((row) => row.ask_id === askId);
    } catch (exc) {
      throw new VetaError(error(`cannot read journal: ${exc.message}`, askId));
    }
  }

  /** Append to a store under the lock, after `check` has passed in the same hold. */
  _append(name, line, askId, check = () => {}) {
    try {
      withLock(
        this.config.local,
        () => {
          check();
          appendLine(path.join(this.config.local, `${name}.jsonl`), line);
        },
        { askId }
      );
    } catch (exc) {
      if (exc instanceof VetaError) throw exc;
      throw new VetaError(error(`cannot write ${name}: ${exc.message}`, askId));
    }
  }

  async ask(ask) {
    if (!isObject(ask)) throw new VetaError(error("expected a JSON object"));
    const askId = typeof ask.ask_id === "string" ? ask.ask_id : null;
    if (ask.schema !== `${PREFIX}.ask`) {
      throw new VetaError(kindError(ask.schema, `${PREFIX}.ask`, askId));
    }
    const errs = validate(ask, loadSchema("ask"));
    if (errs.length) throw new VetaError(error("invalid veta.ask: " + errs.join("; "), askId));
    const pointId = ask.point;
    if (!Object.hasOwn(this.config.points, pointId)) throw new VetaError(error(`unknown point: ${pointId}`, askId));
    const point = this.config.points[pointId];
    // only an id the host gave is checked; the same check runs again as the line is written
    if (askId !== null) this._refuseRepeated(askId);
    const finalId = askId ?? "a-" + randomBytes(6).toString("hex");
    const caseHash = contentHash(ask.case);
    const case_ = reducedCase(ask.case, readsOf(point));
    const sent = { schema: ask.schema, ask_id: finalId, point: pointId, case: case_ };
    if (Object.hasOwn(ask, "want")) sent.want = ask.want;
    const limited = this.config.budget.calls !== undefined || this.config.budget.tokens !== undefined;
    const session = Object.hasOwn(ask, "session") && limited ? ask.session : null;
    // the clock of the shadow limit starts at the first challenger, after the champion's call
    const shadow = { deadline: null };

    let started = performance.now();
    const ruleAnswer = rules.evaluate(point.rule, case_);
    const ruleExplain = `rule (${point.rule.kind})`;
    const ruleEntry = { decider: "rule", answer: ruleAnswer, status: "ok", cost: { ms: ms(started) } };
    const champion = point.champion ?? "rule";
    const declared = point.deciders ?? [];
    const order = champion !== "rule" ? [champion, ...declared.filter((id) => id !== champion)] : declared;

    const budget = { calls: 0, tokens: 0 };
    const results = {};
    const entries = {};
    for (const modelId of order) {
      const model = this.config.models[modelId];
      started = performance.now();
      if (modelId !== champion) shadow.deadline ??= started + this.config.shadow.time_s * 1000;
      const call = {
        pointId,
        point,
        modelId,
        model,
        ask: sent,
        askId: finalId,
        isChampion: modelId === champion,
        askLimits: ask.budget ?? {},
        budget,
        context: {},
        charged: false,
        givenId: askId,
        session,
        shadow,
      };
      const result = await this._runModel(call);
      const entry = { decider: model.kind, model: modelId, status: result.status };
      if (result.status === "ok") {
        entry.answer = result.answer;
        if (Object.hasOwn(result, "confidence")) entry.confidence = result.confidence;
        if (Object.hasOwn(result, "interval")) entry.interval = result.interval;
      } else {
        entry.reason = result.reason;
      }
      if (call.context.prompt !== undefined) entry.prompt = call.context.prompt;
      entry.cost = { ms: ms(started) };
      if (result.status === "ok" && result.tokens !== undefined) entry.cost.tokens = result.tokens;
      entries[modelId] = entry;
      results[modelId] = result;
    }
    const deciders = [ruleEntry, ...declared.map((modelId) => entries[modelId])];

    const chosen = champion !== "rule" ? results[champion] : undefined;
    let answer, confidence, interval, explain, answeredBy;
    if (chosen !== undefined && chosen.status === "ok") {
      answer = chosen.answer;
      confidence = chosen.confidence ?? null;
      interval = chosen.interval ?? null;
      explain = chosen.explain;
      const model = this.config.models[champion];
      answeredBy = { decider: model.kind, model: champion, params: paramsOf(model) };
    } else {
      answer = ruleAnswer;
      confidence = null;
      interval = null;
      explain = ruleExplain;
      answeredBy = { decider: "rule", model: "rule", params: "default" };
    }

    const response = {
      schema: `${PREFIX}.answer`,
      ask_id: finalId,
      point: pointId,
      answer,
      answered_by: answeredBy,
      rule_answer: ruleAnswer,
      deciders,
    };
    if (confidence !== null) response.confidence = confidence;
    if (interval !== null) response.interval = interval;
    if (ask.want?.explain && explain) response.explain = explain;

    const line = {
      schema: `${PREFIX}.journal`,
      ask_id: finalId,
      point: pointId,
      time: now(),
      state_hash: this._stateHash(pointId),
      case_hash: caseHash,
      answer,
      answered_by: answeredBy,
      champion,
      deciders,
    };
    if (Object.hasOwn(ask, "artifact")) line.artifact = ask.artifact;
    if (Object.hasOwn(ask, "subject")) line.subject = ask.subject;
    if (confidence !== null) line.confidence = confidence;
    if (interval !== null) line.interval = interval;
    this._append("journal", line, askId, () => {
      if (askId !== null) this._refuseRepeated(askId);
    });
    return response;
  }

  /** Refuse a label or a value that does not fit the type of the journalled ask's point. */
  _checkLabel(outcome) {
    const askId = outcome.ask_id;
    const line = this._journalled(askId).at(-1);
    if (line === undefined || !Object.hasOwn(this.config.points, line.point)) return;
    const answerType = this.config.points[line.point].answer;
    for (const [field, fits] of [["label", labelFits], ["value", valueFits]]) {
      if (Object.hasOwn(outcome, field) && !fits(outcome[field], answerType)) {
        throw new VetaError(error(`${field} does not fit type ${answerType.type}`, askId));
      }
    }
  }

  outcome(outcome) {
    if (!isObject(outcome)) throw new VetaError(error("expected a JSON object"));
    const askId = typeof outcome.ask_id === "string" ? outcome.ask_id : null;
    if (outcome.schema !== `${PREFIX}.outcome`) {
      throw new VetaError(kindError(outcome.schema, `${PREFIX}.outcome`, askId));
    }
    const errs = validate(outcome, loadSchema("outcome"));
    if (errs.length) throw new VetaError(error("invalid veta.outcome: " + errs.join("; "), askId));
    this._checkLabel(outcome);
    this._append("outcomes", { ...outcome, time: now() }, askId);
  }

  /** The journalled asks with no outcome of any source, in the journal's order. */
  pending(point = null) {
    if (point !== null && !Object.hasOwn(this.config.points, point)) {
      throw new VetaError(error(`unknown point: ${point}`));
    }
    const journal = readLines(path.join(this.config.local, "journal.jsonl"));
    const labelled = new Set(readLines(path.join(this.config.local, "outcomes.jsonl")).map((row) => row?.ask_id));
    return journal
      .filter((row) => isObject(row) && !labelled.has(row.ask_id) && (point === null || row.point === point))
      .map((row) => {
        const item = { schema: `${PREFIX}.pending`, ask_id: row.ask_id, point: row.point };
        for (const key of ["artifact", "subject"]) {
          if (Object.hasOwn(row, key)) item[key] = row[key];
        }
        item.answer = row.answer;
        item.case_hash = row.case_hash;
        return item;
      });
  }
}
