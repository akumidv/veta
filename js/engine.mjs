// The engine: the champion answers, the rule always holds, every ask is journalled.

import { randomBytes } from "node:crypto";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { contentHash } from "./canonical.mjs";
import { loadConfig } from "./config.mjs";
import { PREFIX, VetaError, error, kindError } from "./contract.mjs";
import { appendLine, now } from "./journal.mjs";
import * as knn from "./knn.mjs";
import * as rules from "./rules.mjs";
import { loadSchema, validate } from "./validate.mjs";

function ms(since) {
  return Math.max(0, Math.round(performance.now() - since));
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export class Engine {
  constructor(configPath, adapters = null) {
    this.config = loadConfig(configPath);
    this.adapters = adapters;
    this._stateHashes = new Map();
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
      const params = Object.fromEntries(deciders.map((modelId) => [modelId, "default"]));
      this._stateHashes.set(pointId, contentHash({ point, models, params }));
    }
    return this._stateHashes.get(pointId);
  }

  _runModel(pointId, modelId, model, case_) {
    if (model.kind === "knn-lexical") {
      const cases = knn.loadCases(this.config.local, pointId);
      return knn.answer(cases, case_.text ?? "", model.k ?? 5);
    }
    throw new Error(`unsupported kind: ${model.kind}`);
  }

  ask(ask) {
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

    let started = performance.now();
    const ruleAnswer = rules.evaluate(point.rule, case_);
    const ruleExplain = `rule (${point.rule.kind})`;
    const deciders = [
      { decider: "rule", answer: ruleAnswer, status: "ok", cost: { ms: ms(started) } },
    ];
    const results = {};
    for (const modelId of point.deciders ?? []) {
      const model = this.config.models[modelId];
      started = performance.now();
      let result;
      try {
        result = this._runModel(pointId, modelId, model, case_);
      } catch (exc) {
        result = { status: "deferred", reason: exc.message };
      }
      const entry = { decider: model.kind, model: modelId, status: result.status };
      if (result.status === "ok") {
        entry.answer = result.answer;
        if (Object.hasOwn(result, "confidence")) entry.confidence = result.confidence;
      } else {
        entry.reason = result.reason;
      }
      entry.cost = { ms: ms(started) };
      deciders.push(entry);
      results[modelId] = result;
    }

    const champion = point.champion ?? "rule";
    const chosen = champion !== "rule" ? results[champion] : undefined;
    let answer, confidence, explain, answeredBy;
    if (chosen !== undefined && chosen.status === "ok") {
      answer = chosen.answer;
      confidence = chosen.confidence ?? null;
      explain = chosen.explain;
      answeredBy = { decider: this.config.models[champion].kind, model: champion, params: "default" };
    } else {
      answer = ruleAnswer;
      confidence = null;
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