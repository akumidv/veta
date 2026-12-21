"""Lexical kNN: BM25 over the labelled case cache, standard library only."""

import json
import math
import re
from pathlib import Path

_TOKEN = re.compile(r"\w+")
_K1 = 1.2
_B = 0.75


def tokens(text):
    return _TOKEN.findall(text.lower())


def load_cases(local, point):
    path = Path(local) / "cases" / f"{point}.jsonl"
    if not path.exists():
        return []
    cases = []
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.strip():
            cases.append(json.loads(line))
    return cases


def _bm25_scores(query, docs):
    n = len(docs)
    avgdl = sum(len(d) for d in docs) / n
    df = {}
    tfs = []
    for doc in docs:
        tf = {}
        for token in doc:
            tf[token] = tf.get(token, 0) + 1
        tfs.append(tf)
        for token in tf:
            df[token] = df.get(token, 0) + 1
    scores = []
    for doc, tf in zip(docs, tfs):
        dl = len(doc)
        score = 0.0
        for token in sorted(set(query)):
            if token not in tf:
                continue
            idf = math.log(1 + (n - df[token] + 0.5) / (df[token] + 0.5))
            score += idf * tf[token] * (_K1 + 1) / (tf[token] + _K1 * (1 - _B + _B * dl / avgdl))
        scores.append(score)
    return scores


def _label_key(label):
    return label if isinstance(label, str) else json.dumps(label)


def answer(cases, text, k=5):
    if not cases:
        return {"status": "skipped", "reason": "no labelled cases"}
    docs = [tokens(case["text"]) for case in cases]
    scores = _bm25_scores(tokens(text), docs)
    order = sorted(range(len(cases)), key=lambda i: (-scores[i], cases[i].get("case_hash", "")))
    neighbours = [i for i in order if scores[i] > 0][:k]
    if not neighbours:
        return {"status": "skipped", "reason": "no neighbour"}
    votes = {}
    totals = {}
    labels = {}
    for i in neighbours:
        label = cases[i]["label"]
        key = _label_key(label)
        labels[key] = label
        votes[key] = votes.get(key, 0) + 1
        totals[key] = totals.get(key, 0.0) + scores[i]
    winner = min(votes, key=lambda key: (-votes[key], -totals[key], key))
    label = labels[winner]
    return {
        "status": "ok",
        "answer": label,
        "confidence": votes[winner] / len(neighbours),
        "explain": (
            f"{votes[winner]} of {len(neighbours)} nearest labelled cases "
            f"say {_label_key(label)} (k={k})"
        ),
    }