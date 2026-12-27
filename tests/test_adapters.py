"""R7 — the registry reaches every model through a closed set of adapters."""

import json
import re
import socket
import stat
import threading
import time

import pytest

from conftest import REPO, FakeLibrary, answer_body, ask, point_config
from veta import Engine, VetaError
from veta.canonical import canonical_json, content_hash

ASK = {"schema": "veta.ask", "point": "report.is_defect", "case": {"text": "boom"}, "ask_id": "a-1"}


def script(config, name, body):
    path = config.parent / name
    path.write_text("#!/bin/sh\n" + body, encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IXUSR)
    return path


def entry(answer, model):
    return next(e for e in answer["deciders"] if e.get("model") == model)


def process_config(make_config, body, extra_model="", folder="conf", champion=None):
    models = f'[models."ext:one"]\nkind = "external"\nadapter = "process"\ncommand = ["sh", "./m.sh"]\n{extra_model}\n'
    config = make_config(point_config(models, ["ext:one"], champion=champion), folder=folder)
    script(config, "m.sh", body)
    return config


def test_process_adapter(make_config):
    reply = answer_body("yes", confidence=0.9, interval=[0.5, 1], cost={"tokens": 4}, explain="because")
    body = f'cat > "$(dirname "$0")/stdin.txt"\nprintf \'%s\\n\' \'{reply}\'\n'
    config = process_config(make_config, body, champion="ext:one")
    engine = Engine(config)
    answer = engine.ask(dict(ASK, want={"explain": True}))
    assert answer["answer"] == "yes"
    assert answer["answered_by"] == {"decider": "external", "model": "ext:one", "params": "default"}
    assert answer["confidence"] == 0.9
    assert answer["interval"] == [0.5, 1]
    assert answer["explain"] == "because"
    seen = entry(answer, "ext:one")
    assert seen["status"] == "ok"
    assert seen["cost"]["tokens"] == 4
    # stdin is the canonical ask as received, ask_id set, one line
    sent = canonical_json(dict(ASK, want={"explain": True})) + "\n"
    assert (config.parent / "stdin.txt").read_text(encoding="utf-8") == sent
    journal = json.loads((config.parent / "r" / "journal.jsonl").read_text(encoding="utf-8"))
    assert journal["interval"] == [0.5, 1]


DEFERRALS = [
    ("exit 3", "exit code 3"),
    ("echo hello", "not JSON"),
    ("echo '[1]'", "not a veta.answer"),
    ("echo '{\"schema\": \"veta.ask\"}'", "not a veta.answer"),
    (f"echo '{json.dumps({'schema': 'veta.answer'})}'", "no answer"),
    (f"echo '{answer_body('maybe')}'", "answer does not fit type choice"),
    (f"echo '{answer_body(5)}'", "answer does not fit type choice"),
    (f"echo '{answer_body('yes', confidence=2)}'", "invalid confidence"),
    (f"echo '{answer_body('yes', interval=[1])}'", "invalid interval"),
    (f"echo '{answer_body('yes', cost={'tokens': -1})}'", "invalid cost"),
    (f"echo '{answer_body('yes', cost={'tokens': 1.5})}'", "invalid cost"),
]


@pytest.mark.parametrize("body,reason", DEFERRALS)
def test_process_deferrals(make_config, body, reason):
    answer = Engine(process_config(make_config, "cat >/dev/null\n" + body + "\n")).ask(ASK)
    seen = entry(answer, "ext:one")
    assert (seen["status"], seen["reason"]) == ("deferred", reason)
    assert answer["answer"] == "no"


def test_process_cannot_start_and_timeout_kills_group(make_config):
    models = '[models."ext:one"]\nkind = "external"\nadapter = "process"\ncommand = ["./nothing-here"]\n'
    answer = Engine(make_config(point_config(models, ["ext:one"]))).ask(ASK)
    assert entry(answer, "ext:one")["reason"] == "cannot start process"

    # `sleep` is a child of sh: it holds the pipe unless the whole group is killed.
    config = process_config(make_config, "sleep 30\necho x\n", "timeout_s = 0.5\n", folder="slow")
    started = time.monotonic()
    answer = Engine(config).ask(ASK)
    assert time.monotonic() - started < 10
    assert entry(answer, "ext:one")["reason"] == "timeout"


def http_config(make_config, url, extra_model="", champion=None, head="", extra_point="", folder="conf", **kwargs):
    models = f'[models."dm:one"]\nkind = "decision-model"\nadapter = "http"\nurl = "{url}"\n{extra_model}\n'
    text = point_config(models, ["dm:one"], champion=champion, head=head, extra=extra_point, **kwargs)
    return make_config(text, folder=folder)


def test_http_adapter(make_config, fake_server, monkeypatch):
    server = fake_server([{"body": answer_body("yes", confidence=0.8)}])
    monkeypatch.setenv("VETA_TEST_KEY", "k-123")
    config = http_config(make_config, server.url, 'api_key_env = "VETA_TEST_KEY"\n', champion="dm:one")
    answer = Engine(config).ask(ASK)
    assert answer["answer"] == "yes"
    assert entry(answer, "dm:one")["decider"] == "decision-model"
    request = server.requests[0]
    assert request["headers"]["Authorization"] == "Bearer k-123"
    assert request["headers"]["Content-Type"] == "application/json"
    assert request["body"] == canonical_json(ASK)

    # a non-2xx, a wrong body and a refused connection are deferrals; a redirect is not followed
    cases = [
        ({"status": 500, "body": "oops"}, "HTTP 500"),
        ({"status": 404}, "HTTP 404"),
        ({"status": 302, "headers": {"Location": "http://127.0.0.1:1/"}}, "HTTP 302"),
        ({"body": "not json"}, "not JSON"),
    ]
    for i, (spec, reason) in enumerate(cases):
        other = fake_server([spec])
        config = http_config(make_config, other.url, champion="dm:one", folder=f"c{i}")
        assert entry(Engine(config).ask(ASK), "dm:one")["reason"] == reason
    dead = fake_server([{}])
    dead.close()
    config = http_config(make_config, dead.url, champion="dm:one", folder="dead")
    assert entry(Engine(config).ask(ASK), "dm:one")["reason"] == "connection failed"

    # a timeout is a deferral, and the rule answers
    slow = fake_server([{"body": answer_body("yes"), "delay_s": 2}])
    config = http_config(make_config, slow.url, "timeout_s = 0.3\n", champion="dm:one", folder="slow")
    answer = Engine(config).ask(ASK)
    assert entry(answer, "dm:one")["reason"] == "timeout"
    assert answer["answer"] == "no"

    # no variable at ask time: deferred, nothing sent
    monkeypatch.delenv("VETA_TEST_KEY")
    quiet = fake_server([{"body": answer_body("yes")}])
    config = http_config(make_config, quiet.url, 'api_key_env = "VETA_TEST_KEY"\n', champion="dm:one", folder="nokey")
    assert entry(Engine(config).ask(ASK), "dm:one")["reason"] == "missing secret VETA_TEST_KEY"
    assert quiet.requests == []


def launcher_config(make_config, extra_model="", head="", champion=None, answer=None, folder="conf"):
    models = f'[models."llm:one"]\nkind = "llm"\ntarget = "big"\n{extra_model}\n'
    kwargs = {"answer": answer} if answer else {}
    text = point_config(models, ["llm:one"], champion=champion, head=head, extra='question = "Is it?"', **kwargs)
    return make_config(text, folder=folder)


GOLDEN_PROMPT = (
    "Question: Is it?\nAnswer type: choice\nAllowed values: yes, no\nText: boom\n"
    "Reply with the answer on one line."
)


def test_launcher_adapter(make_config):
    config = launcher_config(make_config, champion="llm:one")
    seen = []

    def launcher(target, prompt):
        seen.append((target, prompt))
        return {"text": "  \n**Yes.**\nignored", "tokens": 12}

    answer = Engine(config, launcher=launcher).ask(ASK)
    assert seen == [("big", GOLDEN_PROMPT)]
    assert answer["answer"] == "yes"
    assert answer["answered_by"] == {"decider": "llm", "model": "llm:one", "params": "prompt-v1"}
    assert "confidence" not in answer
    one = entry(answer, "llm:one")
    assert one["prompt"] == content_hash(GOLDEN_PROMPT)
    assert one["cost"]["tokens"] == 12
    line = json.loads((config.parent / "r" / "journal.jsonl").read_text(encoding="utf-8"))
    assert entry(line, "llm:one")["prompt"] == content_hash(GOLDEN_PROMPT)
    assert GOLDEN_PROMPT not in (config.parent / "r" / "journal.jsonl").read_text(encoding="utf-8")

    # unparsable text, a raising launcher and a bad token count are deferrals
    for i, (result, reason) in enumerate(
        [("who knows", "unparsable"), ("", "unparsable"), ({"text": "yes", "tokens": -2}, "invalid cost")]
    ):
        answer = Engine(config, launcher=lambda target, prompt, r=result: r).ask(dict(ASK, ask_id=f"a-bad{i}"))
        assert (entry(answer, "llm:one")["status"], entry(answer, "llm:one")["reason"]) == ("deferred", reason)
        assert entry(answer, "llm:one")["prompt"] == content_hash(GOLDEN_PROMPT)
        assert answer["answer"] == "no"

    def broken(target, prompt):
        raise RuntimeError("no host")

    fresh = launcher_config(make_config, champion="llm:one", folder="fresh")
    answer = Engine(fresh, launcher=broken).ask(ASK)
    assert entry(answer, "llm:one")["reason"] == "launcher error: no host"


def test_launcher_from_config_command(make_config):
    head = '\n[launcher]\ncommand = ["sh", "./launch.sh"]\n'
    config = launcher_config(make_config, champion="llm:one", head="")
    config.write_text(config.read_text(encoding="utf-8").replace("[point.", head + "\n[point.", 1), encoding="utf-8")
    body = 'cat > "$(dirname "$0")/stdin.txt"\necho \'{"text": "no", "tokens": 3}\'\n'
    script(config, "launch.sh", body)
    answer = Engine(config).ask(ASK)
    assert answer["answer"] == "no"
    assert entry(answer, "llm:one")["cost"]["tokens"] == 3
    sent = json.loads((config.parent / "stdin.txt").read_text(encoding="utf-8"))
    assert sent == {"target": "big", "prompt": GOLDEN_PROMPT}

    script(config, "launch.sh", "cat >/dev/null\necho 'maybe'\n")
    assert entry(Engine(config).ask(dict(ASK, ask_id="a-2")), "llm:one")["reason"] == "unparsable"

    # a callable beats the [launcher] table
    answer = Engine(config, launcher=lambda target, prompt: "yes").ask(dict(ASK, ask_id="a-3"))
    assert entry(answer, "llm:one")["answer"] == "yes"

    # no launcher at all: refused when the Engine is created
    bare = launcher_config(make_config, folder="bare")
    with pytest.raises(VetaError) as excinfo:
        Engine(bare)
    assert "launcher" in excinfo.value.message["error"]


def test_library_adapter_explicit(make_config):
    models = '[models."lib:one"]\nkind = "math"\nadapter = "library"\n'
    config = make_config(point_config(models, ["lib:one"], champion="lib:one"))
    fake = FakeLibrary(["yes"])
    answer = Engine(config, adapters={"lib:one": fake}).ask(ASK)
    assert answer["answer"] == "yes"
    assert fake.calls[0]["ask_id"] == "a-1"
    assert entry(answer, "lib:one")["decider"] == "math"

    # an exception is a deferral
    broken = FakeLibrary([RuntimeError("bad")])
    answer = Engine(config, adapters={"lib:one": broken}).ask(dict(ASK, ask_id="a-2"))
    assert entry(answer, "lib:one")["reason"] == "library error: bad"
    assert answer["answer"] == "no"

    # no object: refused at creation, and nothing is looked up by name
    for adapters in (None, {}, {"other": fake}):
        with pytest.raises(VetaError) as excinfo:
            Engine(config, adapters=adapters)
        assert "library adapter needs the API" in excinfo.value.message["error"]


def test_no_dynamic_import_in_source():
    banned = re.compile(r"importlib|__import__|import_module|\bexec\(|\beval\(|runpy|pkgutil")
    for path in sorted((REPO / "src" / "veta").rglob("*.py")):
        assert not banned.search(path.read_text(encoding="utf-8")), path


def test_unexpected_adapter_exception_names_only_its_type(make_config):
    """A non-deferral exception is a deferral that names the type, never the message (it may hold a secret)."""
    models = '[models."lib:one"]\nkind = "math"\nadapter = "library"\n'
    config = make_config(point_config(models, ["lib:one"], champion="lib:one"))
    engine = Engine(config, adapters={"lib:one": FakeLibrary(["yes"])})

    def broken(ask, point_id, point, limit_s):
        raise TypeError("token=hunter2")

    engine._callers["lib:one"].call = broken
    answer = engine.ask(ASK)
    assert entry(answer, "lib:one")["reason"] == "error: TypeError"
    assert answer["answer"] == "no"


def test_only_read_fields_sent(make_config, fake_server):
    server = fake_server([{"body": answer_body("yes")}])
    models = (
        '[models."p"]\nkind = "external"\nadapter = "process"\ncommand = ["sh", "./m.sh"]\n'
        f'[models."h"]\nkind = "external"\nadapter = "http"\nurl = "{server.url}"\n'
        '[models."l"]\nkind = "llm"\n'
        '[models."o"]\nkind = "math"\nadapter = "library"\n'
    )
    extra = 'reads = ["facts"]\nsampling = {remote = 1}'
    config = make_config(point_config(models, ["p", "h", "l", "o"], extra=extra))
    script(config, "m.sh", f'cat > "$(dirname "$0")/stdin.txt"\necho \'{answer_body("yes")}\'\n')
    fake = FakeLibrary(["yes"])
    prompts = []

    def launcher(target, prompt):
        prompts.append(prompt)
        return "yes"

    message = dict(
        ASK,
        case={"text": "hidden-text", "facts": {"f": "seen"}, "features": {"n": 7}, "other": 1},
        artifact="hidden-artifact",
        subject="hidden-subject",
        session="hidden-session",
        budget={"calls": 9},
        priority="hidden-priority",
        want={"explain": True},
    )
    Engine(config, adapters={"o": fake}, launcher=launcher).ask(message)
    sent = {
        "schema": "veta.ask",
        "ask_id": "a-1",
        "point": "report.is_defect",
        "case": {"facts": {"f": "seen"}},
        "want": {"explain": True},
    }
    assert (config.parent / "stdin.txt").read_text(encoding="utf-8") == canonical_json(sent) + "\n"
    assert server.requests[0]["body"] == canonical_json(sent)
    assert fake.calls == [sent]
    assert "hidden" not in prompts[0] and "Features" not in prompts[0]
    assert 'Facts: {"f":"seen"}' in prompts[0]
    line = json.loads((config.parent / "r" / "journal.jsonl").read_text(encoding="utf-8"))
    assert line["case_hash"] == content_hash(message["case"])
    assert line["subject"] == "hidden-subject"
    assert "session" not in line


def test_reads_absent_sends_all(make_config):
    models = '[models."o"]\nkind = "math"\nadapter = "library"\n'
    config = make_config(point_config(models, ["o"]))
    fake = FakeLibrary(["yes"])
    case = {"text": "t", "facts": {"f": "s"}, "features": {"n": 1}}
    Engine(config, adapters={"o": fake}).ask(dict(ASK, case=dict(case, other=1)))
    assert fake.calls[0]["case"] == case
    assert "want" not in fake.calls[0]


def test_http_limit_covers_the_whole_exchange(make_config):
    """A server that trickles never trips the socket timeout; the deadline still cuts it off."""
    listener = socket.create_server(("127.0.0.1", 0))
    stop = threading.Event()
    head = b"HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\n"

    def serve(prefix):
        conn, _ = listener.accept()
        with conn:
            conn.recv(65536)
            try:
                conn.sendall(prefix)
                while not stop.wait(0.05):
                    conn.sendall(b"x")
            except OSError:
                pass  # the client hung up

    url = f"http://127.0.0.1:{listener.getsockname()[1]}/"
    try:
        # trickled headers, then a trickled body
        for i, prefix in enumerate([b"HTTP/1.1 200 OK\r\nX: ", head]):
            thread = threading.Thread(target=serve, args=(prefix,), daemon=True)
            thread.start()
            config = http_config(make_config, url, "timeout_s = 0.4\n", champion="dm:one", folder=f"t{i}")
            started = time.monotonic()
            answer = Engine(config).ask(ASK)
            assert time.monotonic() - started < 3
            assert entry(answer, "dm:one")["reason"] == "timeout"
            thread.join(2)
    finally:
        stop.set()
        listener.close()
