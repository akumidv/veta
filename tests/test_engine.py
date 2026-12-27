"""R3, R4 — the rule always holds; several deciders; every answer type."""

import json
import subprocess
import sys
import time

import jsonschema

import pytest

from conftest import REPO, FakeLibrary, answer_body, ask, point_config
from veta import Engine, VetaError
from veta.engine import _sampled

KNN_CONFIG = """\
schema = "veta.config"

[stores]
local = "r"

[models."knn-lexical:default"]
kind = "knn-lexical"

[point."report.is_defect"]
question = "Is this report a real defect?"
answer = {type = "choice", values = ["yes", "no"]}
rule = {kind = "constant", value = "no"}
deciders = ["knn-lexical:default"]
champion = "knn-lexical:default"
"""

CASES = "\n".join(
    json.dumps({"case_hash": f"sha256:{i:016x}", "text": text, "label": label, "source": "gate"})
    for i, (text, label) in enumerate(
        [
            ("the loop reads the file twice when the cache is cold", "yes"),
            ("the loop reads the file twice when the cache is warm", "yes"),
            ("the loop reads the file twice on a cold start", "yes"),
            ("a loop that reads the file twice with a cold cache", "yes"),
            ("the pricing model reads the market", "no"),
        ]
    )
) + "\n"


def test_core_standard_library_only(tmp_path, make_config):
    config = make_config(KNN_CONFIG, files={"r/cases/report.is_defect.jsonl": CASES})
    code = (
        "import sys\n"
        f"sys.path.insert(0, {str(REPO / 'src')!r})\n"
        f"sys.argv = ['veta', 'ask', '--config', {str(config)!r}]\n"
        "from veta.cli import main\n"
        "sys.exit(main())\n"
    )
    proc = subprocess.run(
        [sys.executable, "-I", "-S", "-c", code],
        input=json.dumps(ask(case={"text": "the loop reads the file twice when the cache is cold"})) + "\n",
        capture_output=True,
        text=True,
        cwd=tmp_path,
    )
    assert proc.returncode == 0, proc.stderr
    answer = json.loads(proc.stdout)
    assert answer["answer"] == "yes"
    assert answer["answered_by"]["decider"] == "knn-lexical"


def test_local_challengers_every_ask(make_config, cli):
    config = make_config(KNN_CONFIG, files={"r/cases/report.is_defect.jsonl": CASES})
    for _ in range(3):
        code, out = cli(config, "ask", [ask(case={"text": "the loop reads the file twice"})])
        assert code == 0
        knn = [entry for entry in out[0]["deciders"] if entry["decider"] == "knn-lexical"]
        assert len(knn) == 1
        assert knn[0]["status"] == "ok"
        assert knn[0]["answer"] == "yes"


def test_answer_types(make_config, cli):
    text = """\
schema = "veta.config"

[stores]
local = "r"

[point."p.choice"]
answer = {type = "choice", values = ["yes", "no"]}
rule = {kind = "constant", value = "yes"}

[point."p.binary"]
answer = {type = "binary"}
rule = {kind = "constant", value = true}

[point."p.number"]
answer = {type = "number"}
rule = {kind = "constant", value = 3.5}

[point."p.probability"]
answer = {type = "probability"}
rule = {kind = "constant", value = 0.7}

[point."p.ranking"]
answer = {type = "ranking", items = ["a", "b", "c"]}
rule = {kind = "constant", value = ["b", "c", "a"]}
"""
    config = make_config(text)
    expected = {
        "p.choice": "yes",
        "p.binary": True,
        "p.number": 3.5,
        "p.probability": 0.7,
        "p.ranking": ["b", "c", "a"],
    }
    schema = json.loads((REPO / "schemas" / "answer.schema.json").read_text(encoding="utf-8"))
    code, out = cli(config, "ask", [ask(point=point) for point in expected])
    assert code == 0
    assert len(out) == len(expected)
    for answer in out:
        jsonschema.validate(answer, schema)
        assert answer["answer"] == expected[answer["point"]]
        assert answer["rule_answer"] == expected[answer["point"]]


ASK = {"schema": "veta.ask", "point": "report.is_defect", "case": {"text": "boom"}}


def lib_models(*names, extra=""):
    """Remote library models (the stand-in for a remote decider that needs no network)."""
    return "".join(
        f'[models."{name}"]\nkind = "external"\nadapter = "library"\nremote = true\n{extra}\n' for name in names
    )


def entries(answer):
    return {e["model"]: e for e in answer["deciders"] if "model" in e}


def test_rule_holds_on_timeout(make_config, fake_server):
    server = fake_server([{"body": answer_body("yes"), "delay_s": 2}])
    models = (
        f'[models."dm:one"]\nkind = "decision-model"\nadapter = "http"\nurl = "{server.url}"\ntimeout_s = 0.3\n'
    )
    config = make_config(point_config(models, ["dm:one"], champion="dm:one"))
    answer = Engine(config).ask(dict(ASK, ask_id="a-1"))
    assert answer["answer"] == "no"
    assert answer["answered_by"]["decider"] == "rule"
    assert entries(answer)["dm:one"]["status"] == "deferred"
    assert entries(answer)["dm:one"]["reason"] == "timeout"
    journal = json.loads((config.parent / "r" / "journal.jsonl").read_text(encoding="utf-8"))
    assert journal["deciders"][1]["reason"] == "timeout"
    assert journal["answer"] == "no"


def sampled_config(make_config, models, deciders, champion=None, head="", rate=1, folder="conf"):
    extra = f"sampling = {{remote = {rate}}}"
    return make_config(point_config(models, deciders, champion=champion, extra=extra, head=head), folder=folder)


def test_budget_skip_listed(make_config):
    config = sampled_config(make_config, lib_models("m:a", "m:b"), ["m:a", "m:b"], head="\n[budget]\ncalls = 1\n")
    fakes = {"m:a": FakeLibrary(["yes"]), "m:b": FakeLibrary(["yes"])}
    answer = Engine(config, adapters=fakes).ask(ASK)
    seen = entries(answer)
    assert (seen["m:a"]["status"], seen["m:b"]["status"]) == ("ok", "skipped")
    assert seen["m:b"]["reason"] == "over budget"
    assert fakes["m:b"].calls == []
    journal = json.loads((config.parent / "r" / "journal.jsonl").read_text(encoding="utf-8"))
    assert journal["deciders"][2]["reason"] == "over budget"
    assert answer["deciders"][1]["model"] == "m:a"  # declared order


def test_session_budget_across_asks(make_config):
    config = sampled_config(make_config, lib_models("m:a"), ["m:a"], head="\n[budget]\ncalls = 2\n")
    engine = Engine(config, adapters={"m:a": FakeLibrary(["yes"])})
    statuses = [entries(engine.ask(ASK))["m:a"]["status"] for _ in range(3)]
    assert statuses == ["ok", "ok", "skipped"]
    # a new Engine is a new session
    engine = Engine(config, adapters={"m:a": FakeLibrary(["yes"])})
    assert entries(engine.ask(ASK))["m:a"]["status"] == "ok"


def test_ask_budget_tokens_and_calls(make_config):
    config = sampled_config(make_config, lib_models("m:a", "m:b"), ["m:a", "m:b"])
    fakes = {"m:a": FakeLibrary(["yes"], tokens=10), "m:b": FakeLibrary(["yes"], tokens=10)}
    engine = Engine(config, adapters=fakes)
    seen = entries(engine.ask(dict(ASK, budget={"tokens": 10})))
    assert (seen["m:a"]["status"], seen["m:a"]["cost"]["tokens"]) == ("ok", 10)
    assert (seen["m:b"]["status"], seen["m:b"]["reason"]) == ("skipped", "over budget")
    seen = entries(engine.ask(dict(ASK, budget={"calls": 0})))
    assert seen["m:a"]["reason"] == "over budget"
    seen = entries(engine.ask(ASK))
    assert seen["m:b"]["status"] == "ok"

    # session tokens
    tokened = sampled_config(
        make_config, lib_models("m:a", "m:b"), ["m:a", "m:b"], head="\n[budget]\ntokens = 10\n", folder="tok"
    )
    seen = entries(Engine(tokened, adapters=fakes).ask(ASK))
    assert seen["m:b"]["reason"] == "over budget"


def test_champion_obeys_budget_and_goes_first(make_config):
    config = sampled_config(
        make_config, lib_models("m:a", "m:b"), ["m:a", "m:b"], champion="m:b", head="\n[budget]\ncalls = 1\n"
    )
    fakes = {"m:a": FakeLibrary(["yes"]), "m:b": FakeLibrary(["yes"])}
    answer = Engine(config, adapters=fakes).ask(ASK)
    assert answer["answered_by"]["model"] == "m:b"
    assert entries(answer)["m:a"]["reason"] == "over budget"
    # the champion is not sampled out, but over budget the rule answers
    zero = sampled_config(
        make_config, lib_models("m:b"), ["m:b"], champion="m:b", head="\n[budget]\ncalls = 0\n", rate=0, folder="z"
    )
    answer = Engine(zero, adapters={"m:b": FakeLibrary(["yes"])}).ask(ASK)
    assert answer["answered_by"]["decider"] == "rule"
    assert entries(answer)["m:b"]["reason"] == "over budget"


def test_sampling_is_deterministic(make_config):
    # a known value pins the formula both implementations share
    assert _sampled("a-1", "m", 0.89) and not _sampled("a-1", "m", 0.88)
    assert not _sampled("a-1", "m", 0)
    assert _sampled("a-1", "m", 1)

    fake = FakeLibrary(["yes"])
    never = sampled_config(make_config, lib_models("m"), ["m"], rate=0)
    answer = Engine(never, adapters={"m": fake}).ask(dict(ASK, ask_id="a-1"))
    assert (entries(answer)["m"]["status"], entries(answer)["m"]["reason"]) == ("skipped", "sampling")
    always = sampled_config(make_config, lib_models("m"), ["m"], rate=1, folder="always")
    assert entries(Engine(always, adapters={"m": fake}).ask(ASK))["m"]["status"] == "ok"
    # default rate 0 for remote; local models are never sampled
    default = make_config(point_config(lib_models("m"), ["m"]), folder="default")
    assert entries(Engine(default, adapters={"m": fake}).ask(ASK))["m"]["reason"] == "sampling"
    local = make_config(point_config(lib_models("m").replace("remote = true", "remote = false"), ["m"]), folder="loc")
    assert entries(Engine(local, adapters={"m": fake}).ask(ASK))["m"]["status"] == "ok"


def breaker_config(make_config, failures, pause_s=60, folder="conf"):
    extra = f"breaker = {{failures = {failures}, pause_s = {pause_s}}}"
    return sampled_config(make_config, lib_models("m", extra=extra), ["m"], folder=folder)


class Clock:
    def __init__(self, now=1000.0):
        self.now = now

    def __call__(self):
        return self.now


def test_failure_is_per_ask(make_config):
    # one failure in ten asks: nine answers, the breaker (limit 3) never opens
    fake = FakeLibrary([RuntimeError("blip"), "yes"])
    engine = Engine(breaker_config(make_config, 3), adapters={"m": fake}, clock=Clock())
    results = [entries(engine.ask(ASK))["m"] for _ in range(10)]
    assert [r["status"] for r in results] == ["deferred"] + ["ok"] * 9
    assert len(fake.calls) == 10

    # a limit of 2: opens after two consecutive failures, closes after the pause
    clock = Clock()
    fake = FakeLibrary([RuntimeError("x"), RuntimeError("y"), "yes"])
    engine = Engine(breaker_config(make_config, 2, folder="two"), adapters={"m": fake}, clock=clock)
    statuses = []
    for step in range(6):
        if step == 3:
            clock.now += 61
        statuses.append(entries(engine.ask(ASK))["m"])
    assert [s["status"] for s in statuses] == ["deferred", "deferred", "skipped", "ok", "ok", "ok"]
    assert statuses[2]["reason"] == "circuit open"
    assert len(fake.calls) == 5  # the open ask never reached the model


def test_breaker_trial_failure_reopens(make_config):
    clock = Clock()
    fake = FakeLibrary([RuntimeError("x")])
    engine = Engine(breaker_config(make_config, 2), adapters={"m": fake}, clock=clock)
    statuses = []
    for advance in (0, 0, 0, 30, 31):
        clock.now += advance
        statuses.append(entries(engine.ask(ASK))["m"]["status"])
    # fail, fail (open), skipped, still inside the pause, trial after it (fails and re-opens)
    assert statuses == ["deferred", "deferred", "skipped", "skipped", "deferred"]
    clock.now += 10
    assert entries(engine.ask(ASK))["m"]["reason"] == "circuit open"


def test_breaker_persists_across_engines(make_config):
    config = breaker_config(make_config, 2)
    clock = Clock()
    fake = FakeLibrary([RuntimeError("x")])
    first = Engine(config, adapters={"m": fake}, clock=clock)
    first.ask(ASK)
    first.ask(ASK)
    state = config.parent / "r" / "breaker.json"
    assert state.read_text(encoding="utf-8") == '{"m":{"failures":2,"opened_at":1000}}\n'
    second = Engine(config, adapters={"m": fake}, clock=clock)
    assert entries(second.ask(ASK))["m"]["reason"] == "circuit open"
    assert len(fake.calls) == 2
    # a success clears the entry; a success with nothing to clear writes nothing
    clock.now += 61
    ok = Engine(config, adapters={"m": FakeLibrary(["yes"])}, clock=clock)
    ok.ask(ASK)
    assert state.read_text(encoding="utf-8") == "{}\n"
    clean = breaker_config(make_config, 2, folder="clean")
    Engine(clean, adapters={"m": FakeLibrary(["yes"])}, clock=clock).ask(ASK)
    assert not (clean.parent / "r" / "breaker.json").exists()


def test_answer_type_checked_with_answers(make_config):
    models = '[models."m"]\nkind = "external"\nadapter = "library"\nanswers = ["binary"]\n'
    with pytest.raises(VetaError) as excinfo:
        Engine(make_config(point_config(models, ["m"])), adapters={"m": FakeLibrary(["yes"])})
    assert "cannot answer type 'choice'" in excinfo.value.message["error"]
    ok = point_config(models, ["m"], answer='{type = "binary"}', rule_value="true")
    Engine(make_config(ok, folder="ok"), adapters={"m": FakeLibrary([True])})
    # defaults: a decision-model has no number; a library model has all five
    dm = '[models."d"]\nkind = "decision-model"\nurl = "http://127.0.0.1:1/"\n'
    with pytest.raises(VetaError):
        Engine(make_config(point_config(dm, ["d"], answer='{type = "number"}', rule_value="1"), folder="dm"))
    lib = '[models."m"]\nkind = "external"\nadapter = "library"\n'
    number = point_config(lib, ["m"], answer='{type = "number"}', rule_value="1")
    Engine(make_config(number, folder="lib"), adapters={"m": FakeLibrary([2])})


def test_answer_that_does_not_fit_is_deferred(make_config):
    config = sampled_config(make_config, lib_models("m"), ["m"], champion="m")
    answer = Engine(config, adapters={"m": FakeLibrary(["maybe"])}).ask(ASK)
    assert entries(answer)["m"]["reason"] == "answer does not fit type choice"
    assert answer["answer"] == "no"


def test_ask_id_reaches_the_model(make_config):
    config = sampled_config(make_config, lib_models("m"), ["m"])
    fake = FakeLibrary(["yes"])
    answer = Engine(config, adapters={"m": fake}).ask(ASK)
    assert fake.calls[0]["ask_id"] == answer["ask_id"]


SESSION_CONFIG_HEAD = "\n[budget]\ncalls = 1\n"


def session_status(engine, session):
    return entries(engine.ask(dict(ASK, session=session)))["m"]["status"]


def test_session_budget_across_processes(make_config, cli):
    models = '[models."m"]\nkind = "external"\nadapter = "process"\ncommand = ["sh", "./m.sh"]\nremote = true\n'
    text = point_config(models, ["m"], head=SESSION_CONFIG_HEAD, extra="sampling = {remote = 1.0}")
    config = make_config(text, files={"m.sh": f"cat >/dev/null\necho '{answer_body('yes')}'\n"})
    seen = []
    for session in ("s-1", "s-1", "s-2"):
        code, out = cli(config, "ask", [dict(ASK, session=session)])
        assert code == 0
        seen.append(entries(out[0])["m"])
    assert [e["status"] for e in seen] == ["ok", "skipped", "ok"]
    assert seen[1]["reason"] == "over budget"


def test_session_missing_secret_is_given_back_and_tokens_added(make_config, monkeypatch):
    monkeypatch.delenv("VETA_TEST_KEY", raising=False)
    models = (
        '[models."m"]\nkind = "external"\nadapter = "http"\nurl = "http://127.0.0.1:1/"\n'
        'api_key_env = "VETA_TEST_KEY"\n'
    )
    text = point_config(models, ["m"], head=SESSION_CONFIG_HEAD, extra="sampling = {remote = 1}")
    config = make_config(text)
    Engine(config, clock=Clock()).ask(dict(ASK, session="__proto__"))
    state = config.parent / "r" / "sessions.json"
    assert state.read_text(encoding="utf-8") == '{"__proto__":{"calls":0,"time":1000,"tokens":0}}\n'

    tokened = sampled_config(make_config, lib_models("m"), ["m"], head=SESSION_CONFIG_HEAD, folder="tok")
    Engine(tokened, adapters={"m": FakeLibrary(["yes"], tokens=7)}, clock=Clock()).ask(dict(ASK, session="s"))
    assert (tokened.parent / "r" / "sessions.json").read_text(encoding="utf-8") == (
        '{"s":{"calls":1,"time":1000,"tokens":7}}\n'
    )


def test_session_without_limit_or_name_stores_nothing(make_config):
    config = sampled_config(make_config, lib_models("m"), ["m"])
    Engine(config, adapters={"m": FakeLibrary(["yes"])}).ask(dict(ASK, session="s"))
    limited = sampled_config(make_config, lib_models("m"), ["m"], head=SESSION_CONFIG_HEAD, folder="limited")
    Engine(limited, adapters={"m": FakeLibrary(["yes"])}).ask(ASK)
    for made in (config, limited):
        assert not (made.parent / "r" / "sessions.json").exists()


def test_sessions_expire_after_seven_days(make_config):
    config = sampled_config(make_config, lib_models("m"), ["m"], head=SESSION_CONFIG_HEAD)
    clock = Clock()
    engine = Engine(config, adapters={"m": FakeLibrary(["yes"])}, clock=clock)
    assert session_status(engine, "s-1") == "ok"
    clock.now += 7 * 86400
    assert session_status(engine, "s-1") == "skipped"
    clock.now += 1
    assert session_status(engine, "s-2") == "ok"
    state = json.loads((config.parent / "r" / "sessions.json").read_text(encoding="utf-8"))
    assert list(state) == ["s-2"]
    clock.now += 7 * 86400 + 1
    assert session_status(engine, "s-2") == "ok"


@pytest.mark.parametrize(
    "content", ["{broken", "[1]", '{"s": 3}', '{"s": {"calls": "x", "tokens": 0, "time": 1000}}']
)
def test_damaged_sessions_file_means_no_charges(make_config, content):
    config = sampled_config(make_config, lib_models("m"), ["m"], head=SESSION_CONFIG_HEAD)
    state = config.parent / "r" / "sessions.json"
    state.parent.mkdir()
    state.write_text(content, encoding="utf-8")
    engine = Engine(config, adapters={"m": FakeLibrary(["yes"])}, clock=Clock())
    assert [session_status(engine, "s"), session_status(engine, "s")] == ["ok", "skipped"]


def sleepers(make_config, shadow, champion=None, extra_model="", folder="conf"):
    """A quick champion-capable library model and two process models that sleep."""
    command = 'kind = "external"\nadapter = "process"\ncommand = ["sh", "./m.sh"]'
    models = (
        f'[models."a"]\n{command}\n{extra_model}\n[models."b"]\n{command}\n'
        '[models."c"]\nkind = "math"\nadapter = "library"\n'
    )
    text = point_config(models, ["a", "b", "c"], champion=champion, head=f"\n[shadow]\ntime_s = {shadow}\n")
    return make_config(text, files={"m.sh": "sleep 5\n"}, folder=folder)


def test_shadow_time_limit(make_config):
    config = sleepers(make_config, 0.3, champion="c")
    started = time.monotonic()
    answer = Engine(config, adapters={"c": FakeLibrary(["yes"])}).ask(ASK)
    assert time.monotonic() - started < 3
    assert answer["answer"] == "yes"
    seen = entries(answer)
    assert (seen["a"]["status"], seen["a"]["reason"]) == ("deferred", "shadow time limit")
    assert (seen["b"]["status"], seen["b"]["reason"]) == ("skipped", "shadow time limit")
    breaker = json.loads((config.parent / "r" / "breaker.json").read_text(encoding="utf-8"))
    assert list(breaker) == ["a"]

    # a model's own, smaller timeout is still `timeout`; the champion is exempt
    own = sleepers(make_config, 3, extra_model="timeout_s = 0.2\n", champion="c", folder="own")
    own.write_text(own.read_text(encoding="utf-8").replace('["a", "b", "c"]', '["a", "c"]'), encoding="utf-8")
    assert entries(Engine(own, adapters={"c": FakeLibrary(["yes"])}).ask(ASK))["a"]["reason"] == "timeout"
    exempt = sleepers(make_config, 0.1, champion="a", extra_model="timeout_s = 0.4\n", folder="exempt")
    seen = entries(Engine(exempt, adapters={"c": FakeLibrary(["yes"])}).ask(ASK))
    assert seen["a"]["reason"] == "timeout"


def test_shadow_limit_cuts_http_and_the_launcher_command_only(make_config, fake_server):
    server = fake_server([{"body": answer_body("yes"), "delay_s": 1}])
    models = f'[models."h"]\nkind = "external"\nadapter = "http"\nurl = "{server.url}"\n'
    head = "\n[shadow]\ntime_s = 0.2\n"
    config = make_config(point_config(models, ["h"], head=head, extra="sampling = {remote = 1}"))
    assert entries(Engine(config).ask(ASK))["h"]["reason"] == "shadow time limit"

    llm = '[models."l"]\nkind = "llm"\n'
    launched = head + '[launcher]\ncommand = ["sh", "./l.sh"]\n'
    command = make_config(
        point_config(llm, ["l"], head=launched, extra="sampling = {remote = 1}"),
        files={"l.sh": "sleep 5\n"},
        folder="command",
    )
    seen = entries(Engine(command).ask(ASK))["l"]
    assert (seen["status"], seen["reason"]) == ("deferred", "shadow time limit")
    assert "prompt" in seen

    def slow(target, prompt):
        time.sleep(0.4)
        return "yes"

    assert entries(Engine(command, launcher=slow).ask(ASK))["l"]["status"] == "ok"
