"""Rules are data: the closed set of kinds the module interprets."""

import math
import re

_COMPARATORS = {
    "at_least": lambda v, t: v >= t,
    "above": lambda v, t: v > t,
    "at_most": lambda v, t: v <= t,
    "below": lambda v, t: v < t,
}

# Constructs Python re and JS RegExp (u flag) do not share; refused at load in both.
_PATTERN_OUTSIDE_SUBSET = re.compile(r"\(\?P<|\(\?<|\\p|\(\?[aiLmsux]+[:)]")


def check_pattern(pattern):
    if _PATTERN_OUTSIDE_SUBSET.search(pattern):
        raise ValueError(f"pattern uses constructs outside the shared regex subset: {pattern!r}")
    re.compile(pattern)


def value_fits_type(value, answer_type):
    kind = answer_type["type"]
    numeric = isinstance(value, (int, float)) and not isinstance(value, bool)
    if kind == "choice":
        return isinstance(value, str) and value in answer_type.get("values", [])
    if kind == "binary":
        return isinstance(value, bool)
    if kind == "number":
        return numeric
    if kind == "probability":
        return numeric and 0 <= value <= 1
    if kind == "ranking":
        return isinstance(value, list) and sorted(value) == sorted(answer_type.get("items", []))
    return False


def _rule_values(rule):
    kind = rule["kind"]
    if kind == "constant":
        return [rule["value"]]
    if kind in ("threshold", "match"):
        return [rule["then"], rule["else"]]
    return list(rule["map"].values()) + [rule["default"]]


def check_rule(rule, answer_type):
    """Load-time checks; raises ValueError naming the problem."""
    kind = rule["kind"]
    if kind == "order":
        raise ValueError("rule kind 'order' is not yet supported")
    if kind == "constant":
        if "value" not in rule:
            raise ValueError("constant rule needs 'value'")
    elif kind == "threshold":
        if "feature" not in rule and "fact" not in rule:
            raise ValueError("threshold rule needs 'feature' (or 'fact')")
        present = [c for c in _COMPARATORS if c in rule]
        if len(present) != 1:
            raise ValueError("threshold rule needs exactly one of at_least, above, at_most, below")
        if "then" not in rule or "else" not in rule:
            raise ValueError("threshold rule needs 'then' and 'else'")
    elif kind == "match":
        if "fact" not in rule:
            raise ValueError("match rule needs 'fact'")
        present = [o for o in ("equals", "in", "pattern") if o in rule]
        if len(present) != 1:
            raise ValueError("match rule needs exactly one of equals, in, pattern")
        if "pattern" in rule:
            check_pattern(rule["pattern"])
        if "then" not in rule or "else" not in rule:
            raise ValueError("match rule needs 'then' and 'else'")
    elif kind == "table":
        for key in ("fact", "map", "default"):
            if key not in rule:
                raise ValueError(f"table rule needs '{key}'")
    else:
        raise ValueError(f"unknown rule kind: {kind}")
    for value in _rule_values(rule):
        if not value_fits_type(value, answer_type):
            raise ValueError(f"rule value {value!r} does not fit answer type {answer_type['type']!r}")


def _numeric(case, name):
    features = case.get("features", {})
    if name in features:
        value = features[name]
        if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value):
            return value
        return None
    facts = case.get("facts", {})
    value = facts.get(name)
    if isinstance(value, str):
        try:
            number = float(value)
        except ValueError:
            return None
        if math.isfinite(number):
            return number
    return None


def evaluate(rule, case):
    kind = rule["kind"]
    if kind == "constant":
        return rule["value"]
    if kind == "threshold":
        name = rule.get("feature", rule.get("fact"))
        value = _numeric(case, name)
        if value is None:
            return rule["else"]
        for comparator, holds in _COMPARATORS.items():
            if comparator in rule:
                return rule["then"] if holds(value, rule[comparator]) else rule["else"]
    if kind == "match":
        fact = case.get("facts", {}).get(rule["fact"])
        if not isinstance(fact, str):
            return rule["else"]
        if "equals" in rule:
            hit = fact == rule["equals"]
        elif "in" in rule:
            hit = fact in rule["in"]
        else:
            hit = re.search(rule["pattern"], fact) is not None
        return rule["then"] if hit else rule["else"]
    fact = case.get("facts", {}).get(rule["fact"])
    if isinstance(fact, str) and fact in rule["map"]:
        return rule["map"][fact]
    return rule["default"]