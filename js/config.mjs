// One configuration file; points from its tables and from the files it names.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { VetaError, error } from "./contract.mjs";
import { checkRule } from "./rules.mjs";
import { parseToml } from "./toml.mjs";
import { loadSchema, validate } from "./validate.mjs";

const SUPPORTED_KINDS = new Set(["knn-lexical"]);
const KIND_ANSWER_TYPES = { "knn-lexical": new Set(["choice", "binary"]) };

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
  const deciders = point.deciders ?? [];
  for (const modelId of deciders) {
    if (!Object.hasOwn(models, modelId)) {
      throw new VetaError(error(`point '${pointId}' names unknown model '${modelId}'`));
    }
    const model = models[modelId];
    const kind = model.kind;
    if (!SUPPORTED_KINDS.has(kind)) {
      throw new VetaError(error(`point '${pointId}' names model '${modelId}' of unsupported kind '${kind}'`));
    }
    if (!KIND_ANSWER_TYPES[kind].has(answerType.type)) {
      throw new VetaError(
        error(`decider '${modelId}' (kind '${kind}') cannot answer type '${answerType.type}' of point '${pointId}'`)
      );
    }
    if (kind === "knn-lexical") {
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
    models[modelId] = model;
  }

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

  return { path: filePath, local, points, models };
}