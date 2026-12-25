// The engine: the champion answers, the rule always holds, every ask is journalled.

import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { Deferral, callHttp, callLauncherCommand, callLibrary, callProcess, launcherResult } from "./adapters.mjs";
import { Breaker } from "./breaker.mjs";
import { contentHash } from "./canonical.mjs";
import { adapterOf, breakerOf, isRemote, loadConfig } from "./config.mjs";
import { PREFIX, VetaError, error, kindError } from "./contract.mjs";
import { appendLine, now } from "./journal.mjs";
import * as knn from "./knn.mjs";
import { PROMPT_VERSION, buildPrompt, parseAnswerValue } from "./llm.mjs";
import * as rules from "./rules.mjs";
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

export class Engine {
  constructor(configPath, { adapters = null, launcher = null, clock = null } = {}) {
    this.config = loadConfig(configPath);
    this.adapters = adapters ?? {};
    this.launcher = launcher;
    this.clock = clock ?? (() => Date.now() / 1000);
    this.breaker = new Breaker(this.config.local, this.clock);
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

  async _launch(modelId, model, prompt) {
    let raw;
    if (this.launcher !== null) {
      try {
        raw = await this.launcher(model.target ?? modelId, prompt);
      } catch (exc) {
        throw new Deferral(`launcher error: ${exc?.message ?? exc}`);
      }
    } else {
      raw = await callLauncherCommand(this.config.launcher, this.config.base, model.target ?? modelId, prompt);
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
    if (adapter === "process") return callProcess(model, this.config.base, ask, answerType);
    if (adapter === "library") return callLibrary(this.adapters[modelId], ask, answerType);
    if (adapter === "http") {
      let secret = null;
      if (model.api_key_env !== undefined) {
        secret = process.env[model.api_key_env] ?? "";
        if (!secret) throw new Deferral(`missing secret ${model.api_key_env}`);
      }
      this._charge(call);
      const result = await callHttp(model, ask, answerType, secret);
      if (secret !== null && typeof result.explain === "string") {
        result.explain = result.explain.split(secret).join("[redacted]");
      }
      return result;
    }
    // launcher
    const prompt = buildPrompt(pointId, point, ask.case);
    context.prompt = contentHash(prompt);
    this._charge(call);
    const { text, tokens } = await this._launch(modelId, model, prompt);
    const answer = parseAnswerValue(text, answerType);
    if (answer === undefined) throw new Deferral("unparsable");
    return tokens === undefined ? { status: "ok", answer } : { status: "ok", answer, tokens };
  }

  _charge(call) {
    // A remote call that starts counts; the adapters that need a secret charge after resolving it.
    if (call.charged || !isRemote(call.model)) return;
    call.charged = true;
    call.budget.calls += 1;
    this.sessionCalls += 1;
  }

  _addTokens(call, tokens) {
    call.budget.tokens += tokens;
    this.sessionTokens += tokens;
  }

  _skip(call) {
    const { model, modelId, isChampion, askId, point, budget } = call;
    const remote = isRemote(model);
    const adapter = adapterOf(model);
    if (remote && !isChampion && !sampled(askId, modelId, point.sampling?.remote ?? 0)) return "sampling";
    if (adapter !== "builtin" && this.breaker.isOpen(modelId, breakerOf(model))) return "circuit open";
    if (remote) {
      if (overBudget(call.askLimits, budget.calls, budget.tokens)) return "over budget";
      if (overBudget(this.config.budget, this.sessionCalls, this.sessionTokens)) return "over budget";
    }
    return null;
  }

  async _runModel(call) {
    const { model, modelId } = call;
    const skipped = this._skip(call);
    if (skipped !== null) return { status: "skipped", reason: skipped };
    const adapter = adapterOf(model);
    try {
      // remote adapters charge inside _callAdapter, after the secret is resolved
      if (adapter === "library" || adapter === "process" || adapter === "builtin") this._charge(call);
      const result = await this._callAdapter(call);
      if (adapter !== "builtin") this.breaker.recordSuccess(modelId);
      if (result.tokens !== undefined && isRemote(model)) this._addTokens(call, result.tokens);
      return result;
    } catch (exc) {
      if (adapter !== "builtin") this.breaker.recordFailure(modelId, breakerOf(model));
      return { status: "deferred", reason: exc instanceof Deferral ? exc.reason : `error: ${exc?.constructor?.name ?? "Error"}` };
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
    const point = this.config.points[pointId];
    if (point === undefined) throw new VetaError(error(`unknown point: ${pointId}`, askId));
    const finalId = askId ?? "a-" + randomBytes(6).toString("hex");
    const case_ = ask.case;
    const sent = { ...ask, ask_id: finalId };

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
      case_hash: contentHash(case_),
      answer,
      answered_by: answeredBy,
      champion,
      deciders,
    };
    if (Object.hasOwn(ask, "artifact")) line.artifact = ask.artifact;
    if (confidence !== null) line.confidence = confidence;
    if (interval !== null) line.interval = interval;
    try {
      appendLine(path.join(this.config.local, "journal.jsonl"), line);
    } catch (exc) {
      if (exc instanceof VetaError) throw exc;
      throw new VetaError(error(`cannot write journal: ${exc.message}`, finalId));
    }
    return response;
  }

  outcome(outcome) {
    if (!isObject(outcome)) throw new VetaError(error("expected a JSON object"));
    const askId = typeof outcome.ask_id === "string" ? outcome.ask_id : null;
    if (outcome.schema !== `${PREFIX}.outcome`) {
      throw new VetaError(kindError(outcome.schema, `${PREFIX}.outcome`, askId));
    }
    const errs = validate(outcome, loadSchema("outcome"));
    if (errs.length) throw new VetaError(error("invalid veta.outcome: " + errs.join("; "), askId));
    const line = { ...outcome, time: now() };
    try {
      appendLine(path.join(this.config.local, "outcomes.jsonl"), line);
    } catch (exc) {
      if (exc instanceof VetaError) throw exc;
      throw new VetaError(error(`cannot write outcomes: ${exc.message}`, askId));
    }
  }
}