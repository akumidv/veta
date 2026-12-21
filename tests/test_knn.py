"""R4.3 — lexical kNN answers from labelled cases, standard library only."""

import json

from conftest import REPO, ask
from test_engine import CASES, KNN_CONFIG
from veta.knn import load_cases, tokens


def test_lexical_knn(make_config, cli):
    config = make_config(KNN_CONFIG, files={"r/cases/report.is_defect.jsonl": CASES})
    near_duplicate = ask(
        case={"text": "the loop reads the file twice when the cache is cold"},
        want={"explain": True},
    )
    code, out = cli(config, "ask", [near_duplicate])
    assert code == 0
    answer = out[0]
    assert answer["answer"] == "yes"
    assert answer["confidence"] == 0.8
    assert answer["answered_by"] == {
        "decider": "knn-lexical", "model": "knn-lexical:default", "params": "default",
    }
    assert answer["rule_answer"] == "no"
    assert answer["explain"] == "4 of 5 nearest labelled cases say yes (k=5)"

    # No labelled cases: the kNN is skipped and the rule answers.
    empty = make_config(KNN_CONFIG, folder="empty")
    code, out = cli(empty, "ask", [near_duplicate])
    assert code == 0
    answer = out[0]
    assert answer["answer"] == "no"
    assert answer["answered_by"]["decider"] == "rule"
    knn = answer["deciders"][1]
    assert knn["status"] == "skipped"
    assert knn["reason"] == "no labelled cases"

    # Cases exist but none shares a token: no neighbour.
    code, out = cli(config, "ask", [ask(case={"text": "completely unrelated vocabulary"})])
    assert code == 0
    knn = out[0]["deciders"][1]
    assert knn["status"] == "skipped"
    assert knn["reason"] == "no neighbour"
    assert out[0]["answered_by"]["decider"] == "rule"

    # k is overridden by the model table.
    k2 = KNN_CONFIG.replace('kind = "knn-lexical"', 'kind = "knn-lexical"\nk = 2')
    config_k2 = make_config(k2, files={"r/cases/report.is_defect.jsonl": CASES}, folder="k2")
    code, out = cli(config_k2, "ask", [near_duplicate])
    assert code == 0
    assert out[0]["confidence"] == 1.0
    assert out[0]["explain"] == "2 of 2 nearest labelled cases say yes (k=2)"


def test_case_cache_torn_tail(tmp_path):
    path = tmp_path / "cases" / "p.jsonl"
    path.parent.mkdir(parents=True)
    path.write_text(CASES + '{"case_hash": "sha256:0', encoding="utf-8")
    assert len(load_cases(tmp_path, "p")) == 5


def test_token_vectors():
    data = json.loads((REPO / "conformance" / "vectors" / "tokens.json").read_text(encoding="utf-8"))
    for vector in data["vectors"]:
        assert tokens(vector["text"]) == vector["tokens"], vector["text"]