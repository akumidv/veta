"""R2 — one configuration file; nothing read of the module's own accord."""

import json

import pytest

from conftest import CHOICE_CONFIG, ask
from veta import Engine, VetaError


def test_relative_paths(tmp_path, make_config, cli):
    config = make_config(folder="conf")
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    code, out = cli(config, "ask", [ask()], cwd=elsewhere)
    assert code == 0
    assert (tmp_path / "conf" / "r" / "journal.jsonl").exists()
    assert not (elsewhere / "r").exists()


def test_unknown_model_refused_at_load(make_config):
    text = CHOICE_CONFIG + 'deciders = ["ghost:1"]\n'
    config = make_config(text)
    with pytest.raises(VetaError) as excinfo:
        Engine(config)
    assert "ghost:1" in excinfo.value.message["error"]

    named = CHOICE_CONFIG + 'deciders = ["llm:large"]\n\n[models."llm:large"]\nkind = "llm"\n'
    config = make_config(named, folder="named")
    with pytest.raises(VetaError) as excinfo:
        Engine(config)
    assert "llm" in excinfo.value.message["error"]

    unnamed = CHOICE_CONFIG + '\n[models."llm:large"]\nkind = "llm"\n'
    Engine(make_config(unnamed, folder="unnamed"))


def test_answer_type_checked(make_config):
    text = """\
schema = "veta.config"

[stores]
local = "r"

[models."knn-lexical:default"]
kind = "knn-lexical"

[point."p.number"]
answer = {type = "number"}
rule = {kind = "constant", value = 3.5}
deciders = ["knn-lexical:default"]
"""
    with pytest.raises(VetaError) as excinfo:
        Engine(make_config(text))
    assert "number" in excinfo.value.message["error"]

    bad_rule = CHOICE_CONFIG.replace('then = "yes", else = "no"', 'then = true, else = false')
    with pytest.raises(VetaError):
        Engine(make_config(bad_rule, folder="bad-rule"))

    order_rule = CHOICE_CONFIG.replace(
        'rule = {kind = "threshold", fact = "severity", at_least = 3, then = "yes", else = "no"}',
        'rule = {kind = "order"}',
    )
    with pytest.raises(VetaError) as excinfo:
        Engine(make_config(order_rule, folder="order"))
    assert "not yet supported" in excinfo.value.message["error"]


def test_match_pattern_subset_refused(make_config):
    template = CHOICE_CONFIG.replace(
        'rule = {kind = "threshold", fact = "severity", at_least = 3, then = "yes", else = "no"}',
        'rule = {kind = "match", fact = "channel", pattern = {pattern}, then = "yes", else = "no"}',
    )
    outside = ["(?P<x>y)", "(?<x>y)", "(?<=x)y", "(?<!x)y", "\\p{L}", "(?i)x", "(?im:x)"]
    for i, pattern in enumerate(outside):
        text = template.replace("{pattern}", json.dumps(pattern))
        with pytest.raises(VetaError) as excinfo:
            Engine(make_config(text, folder=f"pat{i}"))
        assert "subset" in excinfo.value.message["error"]
    ok = template.replace("{pattern}", json.dumps("^flurb-[0-9]+$"))
    Engine(make_config(ok, folder="pat-ok"))


def test_k_integral_float(make_config):
    template = """\
schema = "veta.config"

[stores]
local = "r"

[models."knn-lexical:default"]
kind = "knn-lexical"
k = {k}

[point."p.choice"]
answer = {type = "choice", values = ["yes", "no"]}
rule = {kind = "constant", value = "no"}
deciders = ["knn-lexical:default"]
"""
    engine = Engine(make_config(template.replace("{k}", "5.0"), folder="k-float"))
    k = engine.config.models["knn-lexical:default"]["k"]
    assert k == 5 and isinstance(k, int)
    for i, value in enumerate(["5.5", "0", "true", "-2.0"]):
        with pytest.raises(VetaError) as excinfo:
            Engine(make_config(template.replace("{k}", value), folder=f"k-bad{i}"))
        assert "positive integer" in excinfo.value.message["error"]