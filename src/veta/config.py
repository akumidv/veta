"""One configuration file; points from its tables and from the files it names."""

import math
import tomllib
from pathlib import Path

from . import validate
from .contract import VetaError, error
from .rules import check_rule

ANSWER_TYPES = ["choice", "binary", "number", "probability", "ranking"]
# Which adapters each kind runs on; a `library` model may be of any kind.
KIND_ADAPTERS = {
    "knn-lexical": {"builtin"},
    "external": {"process", "http"},
    "math": {"process", "http"},
    "neural": {"process", "http"},
    "decision-model": {"http"},
    "llm": {"launcher"},
}
DEFAULT_ADAPTERS = {"knn-lexical": "builtin", "decision-model": "http", "llm": "launcher"}
KIND_ANSWER_TYPES = {
    "knn-lexical": ["choice", "binary"],
    "decision-model": ["choice", "binary", "probability"],
}
REMOTE_ADAPTERS = {"http", "launcher"}
SECRET_KEYS = {"api_key", "token", "secret", "password"}
DEFAULT_BREAKER = {"failures": 3, "pause_s": 60}
DEFAULT_SHADOW_TIME_S = 10
CASE_FIELDS = ("text", "features", "facts")


class Config:
    def __init__(self, path, local, points, models, launcher=None, budget=None, shadow_time_s=DEFAULT_SHADOW_TIME_S):
        self.path = path
        self.local = local
        self.points = points
        self.models = models
        self.launcher = launcher
        self.budget = budget or {}
        self.shadow_time_s = shadow_time_s


def model_adapter(model):
    return model.get("adapter", DEFAULT_ADAPTERS.get(model["kind"]))


def model_answers(model):
    if "answers" in model:
        return list(model["answers"])
    if model_adapter(model) == "library":
        return list(ANSWER_TYPES)
    return list(KIND_ANSWER_TYPES.get(model["kind"], ANSWER_TYPES))


def model_is_remote(model):
    if "remote" in model:
        return model["remote"]
    return model_adapter(model) in REMOTE_ADAPTERS


def model_breaker(model):
    """(failures, pause_s) with the defaults filled in."""
    table = model.get("breaker", {})
    return table.get("failures", DEFAULT_BREAKER["failures"]), table.get("pause_s", DEFAULT_BREAKER["pause_s"])


def point_reads(point):
    """The case fields the point declares; `reads` absent means all of them."""
    return point.get("reads", CASE_FIELDS)


def resolve_command(base, command):
    """A command element starting with ./, ../ or ~/ is a path relative to the config folder."""
    return [
        str(_resolve(base, part)) if part.startswith(("./", "../", "~/")) else part for part in command
    ]


def _resolve(base, raw):
    path = Path(raw).expanduser()
    return path if path.is_absolute() else base / path


def _load_toml(path, what):
    try:
        with open(path, "rb") as handle:
            return tomllib.load(handle)
    except (OSError, tomllib.TOMLDecodeError) as exc:
        raise VetaError(error(f"cannot load {what} {path}: {exc}")) from exc


def _is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _refuse_secrets(model_id, table):
    """R2.3: a secret is named by an environment variable, never held in the file."""
    for key, value in table.items():
        if key.lower() in SECRET_KEYS:
            raise VetaError(
                error(f"model '{model_id}': key '{key}' holds a secret; secrets are named by env var ({key}_env)")
            )
        children = value if isinstance(value, list) else [value]
        for child in children:
            if isinstance(child, dict):
                _refuse_secrets(model_id, child)


def _check_command(what, table):
    command = table.get("command")
    if not isinstance(command, list) or not command or not all(isinstance(p, str) for p in command):
        raise VetaError(error(f"{what}: 'command' must be a non-empty array of strings"))
    _check_timeout(what, table)


def _check_timeout(what, table):
    if "timeout_s" in table and (not _is_number(table["timeout_s"]) or table["timeout_s"] <= 0):
        raise VetaError(error(f"{what}: timeout_s must be a positive number"))


def _check_adapter_keys(model_id, model, adapter):
    what = f"model '{model_id}'"
    if adapter == "process":
        _check_command(what, model)
    elif adapter == "http":
        url = model.get("url")
        if not isinstance(url, str) or not url.startswith(("http://", "https://")):
            raise VetaError(error(f"{what}: 'url' must be an http:// or https:// string"))
        _check_timeout(what, model)
        env = model.get("api_key_env")
        if "api_key_env" in model and (not isinstance(env, str) or not env):
            raise VetaError(error(f"{what}: api_key_env must name an environment variable"))
    elif adapter == "launcher" and not isinstance(model.get("target", ""), str):
        raise VetaError(error(f"{what}: target must be a string"))


def _check_model_options(model_id, model):
    what = f"model '{model_id}'"
    if "remote" in model and not isinstance(model["remote"], bool):
        raise VetaError(error(f"{what}: remote must be true or false"))
    answers = model.get("answers")
    if "answers" in model and (
        not isinstance(answers, list) or not answers or not all(a in ANSWER_TYPES for a in answers)
    ):
        raise VetaError(error(f"{what}: answers must be a non-empty subset of {ANSWER_TYPES}"))
    table = model.get("breaker", {})
    failures = table.get("failures", 1) if isinstance(table, dict) else None
    pause = table.get("pause_s", 0) if isinstance(table, dict) else None
    if (
        failures is None
        or isinstance(failures, bool)
        or not isinstance(failures, int)
        or failures < 1
        or not _is_number(pause)
        or pause < 0
    ):
        raise VetaError(error(f"{what}: breaker needs failures >= 1 (integer) and pause_s >= 0"))


def _check_model(point_id, model_id, model, answer_type):
    """A model a point names: its kind/adapter pair, its keys, its answer types."""
    kind = model["kind"]
    adapter = model_adapter(model)
    if adapter != "library" and kind not in KIND_ADAPTERS:
        raise VetaError(error(f"point '{point_id}' names model '{model_id}' of unsupported kind '{kind}'"))
    if adapter is None:
        raise VetaError(error(f"model '{model_id}' (kind '{kind}') must name its adapter"))
    if adapter != "library" and (not isinstance(adapter, str) or adapter not in KIND_ADAPTERS[kind]):
        raise VetaError(error(f"model '{model_id}': kind '{kind}' does not run on adapter {adapter!r}"))
    _check_adapter_keys(model_id, model, adapter)
    _check_model_options(model_id, model)
    if answer_type["type"] not in model_answers(model):
        raise VetaError(
            error(
                f"decider '{model_id}' (kind '{kind}') cannot answer "
                f"type '{answer_type['type']}' of point '{point_id}'"
            )
        )


def _check_rule_reads(point_id, point):
    reads = point_reads(point)
    kind = point["rule"]["kind"]
    if kind in ("match", "table") and "facts" not in reads:
        raise VetaError(error(f"point '{point_id}': rule needs 'facts', which reads does not declare"))
    if kind == "threshold" and "features" not in reads and "facts" not in reads:
        raise VetaError(
            error(f"point '{point_id}': rule needs 'features' or 'facts', which reads does not declare")
        )


def _shadow_time_s(data):
    table = data.get("shadow", {})
    time_s = table.get("time_s", DEFAULT_SHADOW_TIME_S) if isinstance(table, dict) else None
    if not _is_number(time_s) or time_s <= 0:
        raise VetaError(error("[shadow]: time_s must be a positive number"))
    return time_s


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
    _check_rule_reads(point_id, point)
    deciders = point.get("deciders", [])
    for model_id in deciders:
        if model_id not in models:
            raise VetaError(error(f"point '{point_id}' names unknown model '{model_id}'"))
        model = models[model_id]
        kind = model["kind"]
        _check_model(point_id, model_id, model, answer_type)
        if kind == "knn-lexical":
            if "text" not in point_reads(point):
                raise VetaError(
                    error(f"point '{point_id}': decider '{model_id}' needs 'text', which reads does not declare")
                )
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
        _refuse_secrets(model_id, model)
        models[model_id] = model

    launcher = data.get("launcher")
    if launcher is not None:
        if not isinstance(launcher, dict):
            raise VetaError(error("invalid [launcher] table"))
        _check_command("[launcher]", launcher)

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

    return Config(path, local, points, models, launcher, data.get("budget"), _shadow_time_s(data))