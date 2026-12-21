"""The engine: the champion answers, the rule always holds, every ask is journalled."""

import secrets
import time

from . import knn, rules, validate
from .canonical import content_hash
from .config import load_config
from .contract import PREFIX, VetaError, error, kind_error
from .journal import append_line, now


def _ms(since):
    return max(0, round((time.perf_counter() - since) * 1000))


class Engine:
    def __init__(self, config_path, adapters=None):
        self.config = load_config(config_path)
        self.adapters = adapters
        self._state_hashes = {}

    def _state_hash(self, point_id):
        if point_id not in self._state_hashes:
            point = self.config.points[point_id]
            models = {
                model_id: {
                    k: v for k, v in self.config.models[model_id].items() if not k.endswith("_env")
                }
                for model_id in point.get("deciders", [])
            }
            params = {model_id: "default" for model_id in point.get("deciders", [])}
            self._state_hashes[point_id] = content_hash({"point": point, "models": models, "params": params})
        return self._state_hashes[point_id]

    def _run_model(self, point_id, model_id, model, case):
        if model["kind"] == "knn-lexical":
            cases = knn.load_cases(self.config.local, point_id)
            return knn.answer(cases, case.get("text", ""), model.get("k", 5))
        raise ValueError(f"unsupported kind: {model['kind']}")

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
        results = {}
        for model_id in point.get("deciders", []):
            model = self.config.models[model_id]
            started = time.perf_counter()
            try:
                result = self._run_model(point_id, model_id, model, case)
            except Exception as exc:
                result = {"status": "deferred", "reason": str(exc)}
            entry = {"decider": model["kind"], "model": model_id, "status": result["status"]}
            if result["status"] == "ok":
                entry["answer"] = result["answer"]
                if "confidence" in result:
                    entry["confidence"] = result["confidence"]
            else:
                entry["reason"] = result["reason"]
            entry["cost"] = {"ms": _ms(started)}
            deciders.append(entry)
            results[model_id] = result

        champion = point.get("champion", "rule")
        chosen = results.get(champion) if champion != "rule" else None
        if chosen is not None and chosen["status"] == "ok":
            answer = chosen["answer"]
            confidence = chosen.get("confidence")
            explain = chosen.get("explain")
            answered_by = {
                "decider": self.config.models[champion]["kind"],
                "model": champion,
                "params": "default",
            }
        else:
            answer = rule_answer
            confidence = None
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