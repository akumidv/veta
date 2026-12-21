"""One configuration file; points from its tables and from the files it names."""

import math
import tomllib
from pathlib import Path

from . import validate
from .contract import VetaError, error
from .rules import check_rule

SUPPORTED_KINDS = {"knn-lexical"}
KIND_ANSWER_TYPES = {"knn-lexical": {"choice", "binary"}}


class Config:
    def __init__(self, path, local, points, models):
        self.path = path
        self.local = local
        self.points = points
        self.models = models


def _resolve(base, raw):
    path = Path(raw).expanduser()
    return path if path.is_absolute() else base / path


def _load_toml(path, what):
    try:
        with open(path, "rb") as handle:
            return tomllib.load(handle)
    except (OSError, tomllib.TOMLDecodeError) as exc:
        raise VetaError(error(f"cannot load {what} {path}: {exc}")) from exc


def _check_point(point_id, point, models):
    errs = validate.validate(point, validate.load_schema("point"))
    if errs:
        raise VetaError(error(f"invalid point '{point_id}': " + "; ".join(errs)))
    answer_type = point["answer"]
    if answer_type["type"] == "choice" and not answer_type.get("values"):
        raise VetaError(error(f"point '{point_id}': choice needs non-empty 'values'"))
    if answer_type["type"] == "ranking" and "items" not in answer_type:
        raise VetaError(error(f"point '{point_id}': ranking needs 'items'"))
    try:
        check_rule(point["rule"], answer_type)
    except ValueError as exc:
        raise VetaError(error(f"point '{point_id}': {exc}")) from exc
    deciders = point.get("deciders", [])
    for model_id in deciders:
        if model_id not in models:
            raise VetaError(error(f"point '{point_id}' names unknown model '{model_id}'"))
        model = models[model_id]
        kind = model["kind"]
        if kind not in SUPPORTED_KINDS:
            raise VetaError(error(f"point '{point_id}' names model '{model_id}' of unsupported kind '{kind}'"))
        if answer_type["type"] not in KIND_ANSWER_TYPES[kind]:
            raise VetaError(
                error(
                    f"decider '{model_id}' (kind '{kind}') cannot answer "
                    f"type '{answer_type['type']}' of point '{point_id}'"
                )
            )
        if kind == "knn-lexical":
            k = model.get("k", 5)
            if (
                isinstance(k, bool)
                or not isinstance(k, (int, float))
                or not math.isfinite(k)
                or not float(k).is_integer()
                or k < 1
            ):
                raise VetaError(error(f"model '{model_id}': k must be a positive integer"))
            model["k"] = int(k)
    champion = point.get("champion", "rule")
    if champion != "rule" and champion not in deciders:
        raise VetaError(error(f"point '{point_id}': champion '{champion}' is not 'rule' or one of its deciders"))
    return point


def load_config(config_path):
    path = Path(config_path).expanduser().resolve()
    data = _load_toml(path, "config")
    errs = validate.validate(data, validate.load_schema("config"))
    if errs:
        raise VetaError(error(f"invalid config {path}: " + "; ".join(errs)))
    base = path.parent
    local = _resolve(base, data["stores"]["local"])

    models = {}
    for model_id, model in data.get("models", {}).items():
        if not isinstance(model, dict) or not isinstance(model.get("kind"), str):
            raise VetaError(error(f"model '{model_id}' needs a string 'kind'"))
        models[model_id] = model

    sources = [(path, data.get("point", {}))]
    for raw in data.get("points", {}).get("files", []):
        file_path = _resolve(base, raw)
        sources.append((file_path, _load_toml(file_path, "points file").get("point", {})))

    points = {}
    for source, table in sources:
        if not isinstance(table, dict):
            raise VetaError(error(f"invalid [point] table in {source}"))
        for point_id, point in table.items():
            if point_id in points:
                raise VetaError(error(f"duplicate point id '{point_id}'"))
            points[point_id] = _check_point(point_id, point, models)

    return Config(path, local, points, models)