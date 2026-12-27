"""The engine: the champion answers, the rule always holds, every ask is journalled."""

import hashlib
import secrets
import time

from . import adapters as adapter_kinds
from . import knn, llm, rules, validate
from .breaker import Breaker
from .budget import Budget, SessionBudget
from .canonical import content_hash
from .config import CASE_FIELDS, load_config, model_adapter, model_breaker, model_is_remote, point_reads
from .contract import PREFIX, VetaError, error, kind_error
from .journal import append_line, find_line, now, read_lines
from .lock import locked


def _ms(since):
    return max(0, round((time.perf_counter() - since) * 1000))


def _sampled(ask_id, model_id, rate):
    """Deterministic, so the twin implementations sample the same asks."""
    digest = hashlib.sha256(f"{ask_id}\n{model_id}".encode("utf-8")).hexdigest()
    return int(digest[:8], 16) / 2**32 < rate


def _params(model):
    return llm.PROMPT_VERSION if model["kind"] == "llm" else "default"


def _reduced_case(case, point):
    """What a decider receives: the fields the point declares and the case has."""
    reads = point_reads(point)
    return {key: case[key] for key in CASE_FIELDS if key in reads and key in case}


def _label_fits(label, answer_type):
    if answer_type["type"] == "probability" and isinstance(label, bool):
        return True  # the event the point estimated
    try:
        return rules.value_fits_type(label, answer_type)
    except TypeError:
        return False


def _value_fits(value, answer_type):
    return answer_type["type"] in ("number", "probability") and rules.value_fits_type(value, answer_type)


class Engine:
    """An ask that names no session shares the Engine's own counters, which live as long as it does."""

    def __init__(self, config_path, adapters=None, launcher=None, clock=time.time):
        self.config = load_config(config_path)
        self.adapters = adapters or {}
        self.clock = clock
        self.breaker = Breaker(self.config.local / "breaker.json", clock)
        self.counters = Budget(self.config.budget)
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

    def _session_budget(self, ask):
        """The counters the config's [budget] is kept in for this ask."""
        limited = any(key in self.config.budget for key in ("calls", "tokens"))
        if "session" not in ask or not limited:
            return self.counters
        return SessionBudget(self.config.local, ask["session"], self.config.budget, self.clock)

    def _call(self, model_id, model, ask, point_id, point, budgets, limit_s):
        """Call a non-builtin model; a deferral feeds the breaker, a success closes it."""
        started = True
        try:
            result = self._callers[model_id].call(ask, point_id, point, limit_s)
        except adapter_kinds.Deferral as deferral:
            started = deferral.started
            result = {"status": "deferred", "reason": deferral.reason}
            if deferral.prompt:
                result["prompt"] = deferral.prompt
        except Exception as exc:
            result = {"status": "deferred", "reason": f"error: {type(exc).__name__}"}
        for budget in budgets:
            if not started:
                budget.release()
            budget.charge_tokens(result.get("tokens", 0))
        if result["status"] == "ok":
            self.breaker.record_success(model_id)
        else:
            self.breaker.record_failure(model_id, model_breaker(model)[0])
        return result

    def _run_model(self, point_id, point, model_id, ask, is_champion, session_budget, ask_budget, deadline):
        """Gate and call one model (order: sampling, shadow limit, breaker, budget).

        `deadline` is the shadow limit's end on the monotonic clock, None for the champion.
        """
        model = self.config.models[model_id]
        if model_adapter(model) == "builtin":
            try:
                cases = knn.load_cases(self.config.local, point_id)
                return knn.answer(cases, ask["case"].get("text", ""), model.get("k", 5))
            except Exception as exc:
                return {"status": "deferred", "reason": str(exc)}
        remote = model_is_remote(model)
        rate = point.get("sampling", {}).get("remote", 0)
        if remote and not is_champion and not _sampled(ask["ask_id"], model_id, rate):
            return self._skipped("sampling")
        if deadline is not None and time.monotonic() >= deadline:
            return self._skipped(adapter_kinds.SHADOW_LIMIT)
        failures, pause_s = model_breaker(model)
        if self.breaker.is_open(model_id, failures, pause_s):
            return self._skipped("circuit open")
        budgets = []
        if remote:
            # The session's check and count are one step; the call is counted before it starts.
            if ask_budget.exhausted() or not session_budget.reserve():
                return self._skipped("over budget")
            ask_budget.reserve()
            budgets = [session_budget, ask_budget]
        limit_s = None if deadline is None else max(deadline - time.monotonic(), 0.001)
        return self._call(model_id, model, ask, point_id, point, budgets, limit_s)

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
        try:
            return self._answer(ask, point_id, point)
        except VetaError as exc:
            if ask_id is not None:
                exc.message.setdefault("ask_id", ask_id)
            raise

    def _refuse_repeated(self, ask_id):
        if find_line(self.config.local / "journal.jsonl", ask_id) is not None:
            raise VetaError(error(f"repeated ask_id: {ask_id}", ask_id))

    def _answer(self, ask, point_id, point):
        given_id = ask.get("ask_id")
        if given_id is None:
            ask_id = "a-" + secrets.token_hex(6)
        else:
            ask_id = given_id
            try:
                self._refuse_repeated(given_id)
            except OSError as exc:
                raise VetaError(error(f"cannot read journal: {exc}", ask_id)) from exc
        case = ask["case"]
        reduced = _reduced_case(case, point)

        started = time.perf_counter()
        rule_answer = rules.evaluate(point["rule"], reduced)
        rule_explain = f"rule ({point['rule']['kind']})"
        deciders = [
            {"decider": "rule", "answer": rule_answer, "status": "ok", "cost": {"ms": _ms(started)}}
        ]
        champion = point.get("champion", "rule")
        session_budget = self._session_budget(ask)
        ask_budget = Budget(ask.get("budget"))
        sent = {"schema": ask["schema"], "ask_id": ask_id, "point": point_id, "case": reduced}
        if "want" in ask:
            sent["want"] = ask["want"]
        # The champion goes first so it gets the budget before the challengers; entries keep declared order.
        declared = point.get("deciders", [])
        order = sorted(declared, key=lambda model_id: model_id != champion)
        results = {}
        shadow_end = None
        for model_id in order:
            is_champion = model_id == champion
            if not is_champion and shadow_end is None:
                # The shadow limit's clock starts after the champion's call.
                shadow_end = time.monotonic() + self.config.shadow_time_s
            started = time.perf_counter()
            results[model_id] = self._run_model(
                point_id,
                point,
                model_id,
                sent,
                is_champion,
                session_budget,
                ask_budget,
                None if is_champion else shadow_end,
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
        for key in ("artifact", "subject"):
            if key in ask:
                line[key] = ask[key]
        if confidence is not None:
            line["confidence"] = confidence
        if interval is not None:
            line["interval"] = interval
        try:
            with locked(self.config.local):
                # Again under the lock: a parallel ask may have written the id meanwhile.
                if given_id is not None:
                    self._refuse_repeated(given_id)
                append_line(self.config.local / "journal.jsonl", line)
        except OSError as exc:
            raise VetaError(error(f"cannot write journal: {exc}", ask_id)) from exc
        return response

    def _check_label(self, outcome):
        """A known ask's outcome must fit its point's type; an unknown one is accepted unchecked."""
        ask_id = outcome["ask_id"]
        try:
            asked = find_line(self.config.local / "journal.jsonl", ask_id)
        except OSError as exc:
            raise VetaError(error(f"cannot read journal: {exc}", ask_id)) from exc
        point_id = asked.get("point") if asked is not None else None
        point = self.config.points.get(point_id) if isinstance(point_id, str) else None
        if point is None:
            return
        answer_type = point["answer"]
        for key, fits in (("label", _label_fits), ("value", _value_fits)):
            if key in outcome and not fits(outcome[key], answer_type):
                raise VetaError(error(f"{key} does not fit type {answer_type['type']}", ask_id))

    def outcome(self, outcome):
        if not isinstance(outcome, dict):
            raise VetaError(error("expected a JSON object"))
        ask_id = outcome.get("ask_id") if isinstance(outcome.get("ask_id"), str) else None
        if outcome.get("schema") != f"{PREFIX}.outcome":
            raise VetaError(kind_error(outcome.get("schema"), f"{PREFIX}.outcome", ask_id))
        errs = validate.validate(outcome, validate.load_schema("outcome"))
        if errs:
            raise VetaError(error("invalid veta.outcome: " + "; ".join(errs), ask_id))
        self._check_label(outcome)
        line = dict(outcome)
        line["time"] = now()
        try:
            with locked(self.config.local):
                append_line(self.config.local / "outcomes.jsonl", line)
        except VetaError as exc:
            exc.message.setdefault("ask_id", ask_id)
            raise
        except OSError as exc:
            raise VetaError(error(f"cannot write outcomes: {exc}", ask_id)) from exc

    def pending(self, point=None):
        """The journalled asks with no outcome of any source, as `veta.pending` dicts in journal order."""
        if point is not None and point not in self.config.points:
            raise VetaError(error(f"unknown point: {point}"))
        try:
            asked = read_lines(self.config.local / "journal.jsonl")
            outcomes = read_lines(self.config.local / "outcomes.jsonl")
        except OSError as exc:
            raise VetaError(error(f"cannot read the stores: {exc}")) from exc
        labelled = {
            row["ask_id"] for row in outcomes if isinstance(row, dict) and isinstance(row.get("ask_id"), str)
        }
        required = ("ask_id", "point", "answer", "case_hash")
        lines = []
        for row in asked:
            if not isinstance(row, dict) or not all(key in row for key in required):
                continue
            if row["ask_id"] in labelled or (point is not None and row["point"] != point):
                continue
            line = {"schema": f"{PREFIX}.pending"}
            line.update((key, row[key]) for key in (*required, "artifact", "subject") if key in row)
            lines.append(line)
        return lines
