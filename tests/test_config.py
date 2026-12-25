"""R2 — one configuration file; nothing read of the module's own accord."""

import json

import pytest

from conftest import CHOICE_CONFIG, ask, answer_body, point_config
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

def test_secret_by_env_name(make_config, fake_server, monkeypatch, cli):
    base = '[models."m"]\nkind = "external"\nadapter = "process"\ncommand = ["x"]\n'
    for i, (key, nested) in enumerate(
        [("api_key", False), ("Token", False), ("SECRET", False), ("password", False), ("API_KEY", True)]
    ):
        models = base + (f'[models."m".headers]\n{key} = "v"\n' if nested else f'{key} = "v"\n')
        config = make_config(point_config(models, ["m"]), folder=f"s{i}")
        with pytest.raises(VetaError) as excinfo:
            Engine(config)
        message = excinfo.value.message["error"]
        assert f"key '{key}' holds a secret" in message
        assert "secrets are named by env var" in message
    # an unreferenced model is checked too
    config = make_config(point_config("", [], head='\n[models."u"]\nkind = "llm"\ntoken = "v"\n'), folder="u")
    with pytest.raises(VetaError):
        Engine(config)

    # the value never reaches a journal, an answer or stdout, even when the server echoes it
    secret = "s3cr3t-value-xyz"
    monkeypatch.setenv("VETA_TEST_KEY", secret)
    server = fake_server([{"body": answer_body("yes", explain=f"you sent {secret}")}])
    models = (
        f'[models."dm"]\nkind = "decision-model"\nadapter = "http"\nurl = "{server.url}"\n'
        'api_key_env = "VETA_TEST_KEY"\n'
    )
    config = make_config(point_config(models, ["dm"], champion="dm"), folder="echo")
    wanted = dict(ask(case={"text": "x"}), want={"explain": True})
    answer = Engine(config).ask(wanted)
    assert answer["explain"] == "you sent [redacted]"
    code, out = cli(config, "ask", [wanted])
    assert code == 0
    assert "Bearer " + secret == server.requests[0]["headers"]["Authorization"]
    root = config.parent / "r"
    assert secret not in (root / "journal.jsonl").read_text(encoding="utf-8")
    assert secret not in json.dumps(answer) + json.dumps(out)


def test_adapter_registry_checked(make_config):
    def refused(models, folder, deciders=("m",)):
        with pytest.raises(VetaError) as excinfo:
            Engine(make_config(point_config(models, list(deciders)), folder=folder))
        return excinfo.value.message["error"]

    assert "adapter" in refused('[models."m"]\nkind = "external"\n', "a")
    assert "does not run on adapter" in refused('[models."m"]\nkind = "llm"\nadapter = "http"\nurl = "http://x/"\n', "b")
    assert "does not run on adapter" in refused('[models."m"]\nkind = "decision-model"\nadapter = "process"\ncommand = ["x"]\n', "c")
    assert "does not run on adapter" in refused('[models."m"]\nkind = "external"\nadapter = "builtin"\n', "d")
    assert "command" in refused('[models."m"]\nkind = "math"\nadapter = "process"\ncommand = []\n', "e")
    assert "url" in refused('[models."m"]\nkind = "neural"\nadapter = "http"\nurl = "file:///etc/passwd"\n', "f")
    assert "timeout_s" in refused('[models."m"]\nkind = "neural"\nadapter = "http"\nurl = "http://x/"\ntimeout_s = 0\n', "g")
    assert "breaker" in refused('[models."m"]\nkind = "math"\nadapter = "library"\nbreaker = {failures = 0}\n', "h")
    assert "answers" in refused('[models."m"]\nkind = "math"\nadapter = "library"\nanswers = ["maybe"]\n', "i")
    assert "remote" in refused('[models."m"]\nkind = "math"\nadapter = "library"\nremote = "yes"\n', "j")
    assert "unsupported kind" in refused('[models."m"]\nkind = "embedding"\n', "k")
    with pytest.raises(VetaError):
        Engine(make_config(point_config("", [], head='\n[launcher]\ncommand = "sh"\n'), folder="m"))
    # any kind may run on the library adapter
    Engine(make_config(point_config('[models."m"]\nkind = "embedding"\nadapter = "library"\n', ["m"]), folder="n"), adapters={"m": object()})
