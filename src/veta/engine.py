"""The engine: the champion answers, the rule always holds, every ask is journalled."""

import hashlib
import secrets
import time

from . import adapters as adapter_kinds
from . import knn, llm, rules, validate
from .breaker import Breaker
from .budget import Budget
from .canonical import content_hash
from .config import load_config, model_adapter, model_breaker, model_is_remote
from .contract import PREFIX, VetaError, error, kind_error
from .journal import append_line, now


def _ms(since):
    return max(0, round((time.perf_counter() - since) * 1000))


def _sampled(ask_id, model_id, rate):
    """Deterministic, so the twin implementations sample the same asks."""
    digest = hashlib.sha256(f"{ask_id}\n{model_id}".encode("utf-8")).hexdigest()
    return int(digest[:8], 16) / 2**32 < rate


def _params(model):
    return llm.PROMPT_VERSION if model["kind"] == "llm" else "default"


class Engine:
    """One Engine is one session: the budget counters live as long as it does."""

    def __init__(self, config_path, adapters=None, launcher=None, clock=time.time):
        self.config = load_config(config_path)
        self.adapters = adapters or {}
        self.clock = clock
        self.breaker = Breaker(self.config.local / "breaker.json", clock)
        self.session = Budget(self.config.budget)
        self._launcher = launcher or self._config_launcher()
        self._callers = self._build_callers()
        self._state_hashes = {}

    def _config_launcher(self):
        if self.config.launcher is None:
            return None
        return adapter_kinds.ProcessLauncher(self.config.launcher, self.config.path.parent)

    def _build_callers(self):
        callers = {}
        for point in self.config.points.values():
            for model_id in point.get("deciders", []):
                if model_id not in callers:
                    callers[model_id] = self._build_caller(model_id, self.config.models[model_id])
        return callers

    def _build_caller(self, model_id, model):
        adapter = model_adapter(model)
        if adapter == "builtin":
            return None
        if adapter == "library":
            if model_id not in self.adapters:
                raise VetaError(error(f"model '{model_id}': library adapter needs the API (an object in adapters)"))
            return adapter_kinds.LibraryCaller(self.adapters[model_id])
        if adapter == "process":
            return adapter_kinds.ProcessCaller(model, self.config.path.parent)
        if adapter == "http":
            return adapter_kinds.HttpCaller(model)
        if self._launcher is None:
            raise VetaError(
                error(f"model '{model_id}': llm needs a launcher (Engine launcher or [launcher] in the config)")
            )
        return llm.LauncherCaller(model.get("target", model_id), self._launcher)

    def _state_hash(self, point_id):
        if point_id not in self._state_hashes:
            point = self.config.points[point_id]
            models = {
                model_id: {
                    k: v for k, v in self.config.models[model_id].items() if not k.endswith("_env")
                }
                for model_id in point.get("deciders", [])
            }
            params = {
                model_id: _params(self.config.models[model_id]) for model_id in point.get("deciders", [])
            }
            self._state_hashes[point_id] = content_hash({"point": point, "models": models, "params": params})
        return self._state_hashes[point_id]

    def _skipped(self, reason):
        return {"status": "skipped", "reason": reason}

    def _gate(self, model_id, model, ask_id, is_champion, rate, budgets):
        """The reason to skip this model for this ask, or None (order: sampling, breaker, budget)."""
        remote = model_is_remote(model)
        if remote and not is_champion and not _sampled(ask_id, model_id, rate):
            return "sampling"
        failures, pause_s = model_breaker(model)
        if self.breaker.is_open(model_id, failures, pause_s):
            return "circuit open"
        if remote and any(budget.exhausted() for budget in budgets):
            return "over budget"
        return None

    def _call(self, model_id, model, ask, point_id, point, budgets):
        """Call a non-builtin model; a deferral feeds the breaker, a success closes it."""
        started = True
        try:
            result = self._callers[model_id].call(ask, point_id, point)
        except adapter_kinds.Deferral as deferral:
            started = deferral.started
            result = {"status": "deferred", "reason": deferral.reason}
            if deferral.prompt:
                result["prompt"] = deferral.prompt
        except Exception as exc:
            result = {"status": "deferred", "reason": f"error: {type(exc).__name__}"}
        if model_is_remote(model):
            if started:
                for budget in budgets:
                    budget.charge_call()
            for budget in budgets:
                budget.charge_tokens(result.get("tokens", 0))
        if result["status"] == "ok":
            self.breaker.record_success(model_id)
        else:
            self.breaker.record_failure(model_id, model_breaker(model)[0])
        return result

    def _run_model(self, point_id, point, model_id, ask, is_champion, ask_budget):
        model = self.config.models[model_id]
        if model_adapter(model) == "builtin":
            try:
                cases = knn.load_cases(self.config.local, point_id)
                return knn.answer(cases, ask["case"].get("text", ""), model.get("k", 5))
            except Exception as exc:
                return {"status": "deferred", "reason": str(exc)}
        budgets = [self.session, ask_budget]
        rate = point.get("sampling", {}).get("remote", 0)
        reason = self._gate(model_id, model, ask["ask_id"], is_champion, rate, budgets)
        if reason is not None:
            return self._skipped(reason)
        return self._call(model_id, model, ask, point_id, point, budgets)

    def _entry(self, model_id, result):
        entry = {"decider": self.config.models[model_id]["kind"], "model": model_id, "status": result["status"]}
        if result["status"] == "ok":
            entry["answer"] = result["answer"]
            for key in ("confidence", "interval"):
                if key in result:
                    entry[key] = result[key]
        else:
            entry["reason"] = result["reason"]
        if "prompt" in result:
            entry["prompt"] = result["prompt"]
        entry["cost"] = {"ms": result["ms"]}
        if "tokens" in result:
            entry["cost"]["tokens"] = result["tokens"]
        return entry

    def ask(self, ask):
        if not isinstance(ask, dict):
            raise VetaError(error("expected a JSON object"))
        ask_id = ask.get("ask_id") if isinstance(ask.get("ask_id"), str) else None
        if ask.get("schema") != f"{PREFIX}.ask":
            raise VetaError(kind_error(ask.get("schema"), f"{PREFIX}.ask", ask_id))
        errs = validate.validate(ask, validate.load_schema("ask"))
        if errs:
            raise VetaError(error("invalid veta.ask: " + "; ".join(errs), ask_id))
        point_id = ask["point"]
        point = self.config.points.get(point_id)
        if point is None:
            raise VetaError(error(f"unknown point: {point_id}", ask_id))
        if ask_id is None:
            ask_id = "a-" + secrets.token_hex(6)
        case = ask["case"]

        started = time.perf_counter()
        rule_answer = rules.evaluate(point["rule"], case)
        rule_explain = f"rule ({point['rule']['kind']})"
        deciders = [
            {"decider": "rule", "answer": rule_answer, "status": "ok", "cost": {"ms": _ms(started)}}
        ]
        champion = point.get("champion", "rule")
        ask_budget = Budget(ask.get("budget"))
        message = dict(ask, ask_id=ask_id)
        # The champion goes first so it gets the budget before the challengers; entries keep declared order.
        declared = point.get("deciders", [])
        order = sorted(declared, key=lambda model_id: model_id != champion)
        results = {}
        for model_id in order:
            started = time.perf_counter()
            results[model_id] = self._run_model(
                point_id, point, model_id, message, model_id == champion, ask_budget
            )
            results[model_id]["ms"] = _ms(started)
        for model_id in declared:
            deciders.append(self._entry(model_id, results[model_id]))

        chosen = results.get(champion) if champion != "rule" else None
        if chosen is not None and chosen["status"] == "ok":
            answer = chosen["answer"]
            confidence = chosen.get("confidence")
            interval = chosen.get("interval")
            explain = chosen.get("explain")
            champion_model = self.config.models[champion]
            answered_by = {"decider": champion_model["kind"], "model": champion, "params": _params(champion_model)}
        else:
            answer = rule_answer
            confidence = None
            interval = None
            explain = rule_explain
            answered_by = {"decider": "rule", "model": "rule", "params": "default"}

        response = {
            "schema": f"{PREFIX}.answer",
            "ask_id": ask_id,
            "point": point_id,
            "answer": answer,
            "answered_by": answered_by,
            "rule_answer": rule_answer,
            "deciders": deciders,
        }
        if confidence is not None:
            response["confidence"] = confidence
        if interval is not None:
            response["interval"] = interval
        if ask.get("want", {}).get("explain") and explain:
            response["explain"] = explain

        line = {
            "schema": f"{PREFIX}.journal",
            "ask_id": ask_id,
            "point": point_id,
            "time": now(),
            "state_hash": self._state_hash(point_id),
            "case_hash": content_hash(case),
            "answer": answer,
            "answered_by": answered_by,
            "champion": champion,
            "deciders": deciders,
        }
        if "artifact" in ask:
            line["artifact"] = ask["artifact"]
        if confidence is not None:
            line["confidence"] = confidence
        if interval is not None:
            line["interval"] = interval
        try:
            append_line(self.config.local / "journal.jsonl", line)
        except OSError as exc:
            raise VetaError(error(f"cannot write journal: {exc}", ask_id)) from exc
        return response

    def outcome(self, outcome):
        if not isinstance(outcome, dict):
            raise VetaError(error("expected a JSON object"))
        ask_id = outcome.get("ask_id") if isinstance(outcome.get("ask_id"), str) else None
        if outcome.get("schema") != f"{PREFIX}.outcome":
            raise VetaError(kind_error(outcome.get("schema"), f"{PREFIX}.outcome", ask_id))
        errs = validate.validate(outcome, validate.load_schema("outcome"))
        if errs:
            raise VetaError(error("invalid veta.outcome: " + "; ".join(errs), ask_id))
        line = dict(outcome)
        line["time"] = now()
        try:
            append_line(self.config.local / "outcomes.jsonl", line)
        except OSError as exc:
            raise VetaError(error(f"cannot write outcomes: {exc}", ask_id)) from exc