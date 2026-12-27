// One configuration file; points from its tables and from the files it names.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { VetaError, error } from "./contract.mjs";
import { checkRule } from "./rules.mjs";
import { parseToml } from "./toml.mjs";
import { loadSchema, validate } from "./validate.mjs";

const ANSWER_TYPES = ["choice", "binary", "number", "probability", "ranking"];
const ALL_TYPES = ANSWER_TYPES;
// kind -> {adapters (allowed besides library), default adapter, default answer types}
const KINDS = {
  "knn-lexical": { adapters: ["builtin"], adapter: "builtin", answers: ["choice", "binary"] },
  external: { adapters: ["process", "http"], adapter: null, answers: ALL_TYPES },
  math: { adapters: ["process", "http"], adapter: null, answers: ALL_TYPES },
  neural: { adapters: ["process", "http"], adapter: null, answers: ALL_TYPES },
  "decision-model": { adapters: ["http"], adapter: "http", answers: ["choice", "binary", "probability"] },
  llm: { adapters: ["launcher"], adapter: "launcher", answers: ALL_TYPES },
};
const REMOTE_ADAPTERS = new Set(["http", "launcher"]);
const SECRET_KEYS = new Set(["api_key", "token", "secret", "password"]);
export const CASE_FIELDS = Object.freeze(["text", "features", "facts"]);
const DEFAULT_SHADOW_S = 10;
const DEFAULT_BREAKER = { failures: 3, pause_s: 60 };
const DEFAULT_TIMEOUT_S = { process: 10, http: 10, launcher: 30 };

export function adapterOf(model) {
  return model.adapter ?? KINDS[model.kind]?.adapter;
}

export function isRemote(model) {
  return typeof model.remote === "boolean" ? model.remote : REMOTE_ADAPTERS.has(adapterOf(model));
}

export function answersOf(model) {
  if (Array.isArray(model.answers)) return new Set(model.answers);
  return new Set(adapterOf(model) === "library" ? ALL_TYPES : KINDS[model.kind].answers);
}

export function breakerOf(model) {
  return { ...DEFAULT_BREAKER, ...(model.breaker ?? {}) };
}

export function timeoutOf(table, adapter) {
  return table.timeout_s ?? DEFAULT_TIMEOUT_S[adapter];
}

function expanduser(raw) {
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/")) return path.join(os.homedir(), raw.slice(2));
  return raw;
}

function resolve(base, raw) {
  const expanded = expanduser(raw);
  return path.isAbsolute(expanded) ? expanded : path.join(base, expanded);
}

function loadToml(filePath, what) {
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (exc) {
    throw new VetaError(error(`cannot load ${what} ${filePath}: ${exc.message}`));
  }
  try {
    return parseToml(text);
  } catch (exc) {
    throw new VetaError(error(`cannot load ${what} ${filePath}: ${exc.message}`));
  }
}

function fail(text) {
  throw new VetaError(error(text));
}

function isTable(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function refuseSecrets(modelId, value) {
  // Any depth, any case: a secret is named by an env var, never held.
  if (Array.isArray(value)) {
    for (const item of value) refuseSecrets(modelId, item);
  } else if (isTable(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (SECRET_KEYS.has(key.toLowerCase())) {
        fail(`model '${modelId}': key '${key}' holds a secret; secrets are named by env var (${key}_env)`);
      }
      refuseSecrets(modelId, item);
    }
  }
}

function checkCommand(what, command) {
  if (!Array.isArray(command) || !command.length || !command.every((part) => typeof part === "string")) {
    fail(`${what}: 'command' must be a non-empty array of strings`);
  }
}

function checkTimeout(what, table) {
  const timeout = table.timeout_s;
  if (timeout !== undefined && (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0)) {
    fail(`${what}: timeout_s must be a positive number`);
  }
}

function checkModel(modelId, model) {
  const spec = KINDS[model.kind];
  const what = `model '${modelId}'`;
  const adapter = adapterOf(model);
  if (adapter === undefined || adapter === null) {
    fail(`${what}: kind '${model.kind}' needs an 'adapter' (${[...spec.adapters, "library"].join(", ")})`);
  }
  if (typeof adapter !== "string" || (adapter !== "library" && !spec.adapters.includes(adapter))) {
    fail(`${what}: adapter ${JSON.stringify(adapter)} is not valid for kind '${model.kind}'`);
  }
  if (Object.hasOwn(model, "answers")) {
    const answers = model.answers;
    if (!Array.isArray(answers) || !answers.length || !answers.every((type) => ANSWER_TYPES.includes(type))) {
      fail(`${what}: 'answers' must be a non-empty list of ${ANSWER_TYPES.join(", ")}`);
    }
  }
  if (Object.hasOwn(model, "remote") && typeof model.remote !== "boolean") fail(`${what}: 'remote' must be a boolean`);
  if (Object.hasOwn(model, "breaker")) {
    const breaker = model.breaker;
    if (!isTable(breaker)) fail(`${what}: 'breaker' must be a table`);
    const { failures, pause_s: pause } = breaker;
    if (failures !== undefined && !(Number.isInteger(failures) && failures >= 1)) {
      fail(`${what}: breaker failures must be a positive integer`);
    }
    if (pause !== undefined && !(typeof pause === "number" && Number.isFinite(pause) && pause >= 0)) {
      fail(`${what}: breaker pause_s must be a non-negative number`);
    }
  }
  if (adapter === "process") {
    checkCommand(what, model.command);
    checkTimeout(what, model);
  } else if (adapter === "http") {
    if (typeof model.url !== "string" || !model.url) fail(`${what}: http needs a string 'url'`);
    checkTimeout(what, model);
    if (Object.hasOwn(model, "api_key_env") && (typeof model.api_key_env !== "string" || !model.api_key_env)) {
      fail(`${what}: 'api_key_env' must be a non-empty string`);
    }
  }
  if (Object.hasOwn(model, "target") && typeof model.target !== "string") fail(`${what}: 'target' must be a string`);
}

function checkLauncher(launcher) {
  if (launcher === undefined) return null;
  if (!isTable(launcher)) fail("[launcher] must be a table");
  checkCommand("[launcher]", launcher.command);
  checkTimeout("[launcher]", launcher);
  return launcher;
}

function checkShadow(shadow = {}) {
  const time = isTable(shadow) ? (shadow.time_s ?? DEFAULT_SHADOW_S) : null;
  if (typeof time !== "number" || !Number.isFinite(time) || time <= 0) {
    fail("[shadow]: time_s must be a positive number");
  }
  return { time_s: time };
}

/** The case fields a point's deciders receive; without `reads`, all of them. */
export function readsOf(point) {
  return point.reads ?? CASE_FIELDS;
}

function checkRuleReads(pointId, point) {
  const reads = readsOf(point);
  const { kind } = point.rule;
  if ((kind === "match" || kind === "table") && !reads.includes("facts")) {
    fail(`point '${pointId}': rule needs 'facts', which reads does not declare`);
  }
  if (kind === "threshold" && !reads.includes("features") && !reads.includes("facts")) {
    fail(`point '${pointId}': rule needs 'features' or 'facts', which reads does not declare`);
  }
}

function checkPoint(pointId, point, models) {
  const errs = validate(point, loadSchema("point"));
  if (errs.length) throw new VetaError(error(`invalid point '${pointId}': ` + errs.join("; ")));
  const answerType = point.answer;
  if (answerType.type === "choice" && !(answerType.values ?? []).length) {
    throw new VetaError(error(`point '${pointId}': choice needs non-empty 'values'`));
  }
  if (answerType.type === "ranking" && !Object.hasOwn(answerType, "items")) {
    throw new VetaError(error(`point '${pointId}': ranking needs 'items'`));
  }
  try {
    checkRule(point.rule, answerType);
  } catch (exc) {
    throw new VetaError(error(`point '${pointId}': ${exc.message}`));
  }
  checkRuleReads(pointId, point);
  const deciders = point.deciders ?? [];
  for (const modelId of deciders) {
    if (!Object.hasOwn(models, modelId)) {
      throw new VetaError(error(`point '${pointId}' names unknown model '${modelId}'`));
    }
    const model = models[modelId];
    const kind = model.kind;
    if (!Object.hasOwn(KINDS, kind)) {
      throw new VetaError(error(`point '${pointId}' names model '${modelId}' of unsupported kind '${kind}'`));
    }
    checkModel(modelId, model);
    if (!answersOf(model).has(answerType.type)) {
      throw new VetaError(
        error(`decider '${modelId}' (kind '${kind}') cannot answer type '${answerType.type}' of point '${pointId}'`)
      );
    }
    if (kind === "knn-lexical") {
      if (!readsOf(point).includes("text")) {
        fail(`point '${pointId}': decider '${modelId}' needs 'text', which reads does not declare`);
      }
      const k = model.k ?? 5;
      if (typeof k !== "number" || !Number.isFinite(k) || !Number.isInteger(k) || k < 1) {
        throw new VetaError(error(`model '${modelId}': k must be a positive integer`));
      }
      model.k = Math.trunc(k);
    }
  }
  const champion = point.champion ?? "rule";
  if (champion !== "rule" && !deciders.includes(champion)) {
    throw new VetaError(error(`point '${pointId}': champion '${champion}' is not 'rule' or one of its deciders`));
  }
  return point;
}

export function loadConfig(configPath) {
  const filePath = path.resolve(expanduser(String(configPath)));
  const data = loadToml(filePath, "config");
  const errs = validate(data, loadSchema("config"));
  if (errs.length) throw new VetaError(error(`invalid config ${filePath}: ` + errs.join("; ")));
  const base = path.dirname(filePath);
  const local = resolve(base, data.stores.local);

  const models = {};
  for (const [modelId, model] of Object.entries(data.models ?? {})) {
    if (model === null || typeof model !== "object" || Array.isArray(model) || typeof model.kind !== "string") {
      throw new VetaError(error(`model '${modelId}' needs a string 'kind'`));
    }
    refuseSecrets(modelId, model);
    models[modelId] = model;
  }
  const launcher = checkLauncher(data.launcher);

  const sources = [[filePath, data.point ?? {}]];
  for (const raw of data.points?.files ?? []) {
    const pointsPath = resolve(base, raw);
    sources.push([pointsPath, loadToml(pointsPath, "points file").point ?? {}]);
  }

  const points = {};
  for (const [source, table] of sources) {
    if (table === null || typeof table !== "object" || Array.isArray(table)) {
      throw new VetaError(error(`invalid [point] table in ${source}`));
    }
    for (const [pointId, point] of Object.entries(table)) {
      if (Object.hasOwn(points, pointId)) throw new VetaError(error(`duplicate point id '${pointId}'`));
      points[pointId] = checkPoint(pointId, point, models);
    }
  }

  const shadow = checkShadow(data.shadow);
  return { path: filePath, base, local, points, models, launcher, shadow, budget: data.budget ?? {} };
}