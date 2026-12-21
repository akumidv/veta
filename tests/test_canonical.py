"""Canonical JSON is RFC 8785 (JCS); the vectors are shared with the node twin."""

import hashlib
import json

import pytest

from conftest import REPO
from veta.canonical import canonical_json, content_hash

VECTORS = json.loads(
    (REPO / "conformance" / "vectors" / "canonical.json").read_text(encoding="utf-8")
)


@pytest.mark.parametrize(
    "vector", VECTORS["vectors"], ids=[v["canonical"] for v in VECTORS["vectors"]]
)
def test_canonical_vectors(vector):
    assert canonical_json(vector["value"]) == vector["canonical"]


@pytest.mark.parametrize("text", VECTORS["refused_ints"])
def test_int_beyond_double_refused(text):
    with pytest.raises(ValueError):
        canonical_json(int(text))


def test_non_finite_refused():
    for value in (float("nan"), float("inf"), float("-inf")):
        with pytest.raises(ValueError):
            canonical_json(value)


def test_bool_is_not_a_number():
    assert canonical_json({"flag": True, "count": 1}) == '{"count":1,"flag":true}'


def test_hash_is_over_canonical_bytes():
    value = {"b": 1.0, "a": [2.5, "x"]}
    expected = "sha256:" + hashlib.sha256(canonical_json(value).encode("utf-8")).hexdigest()[:16]
    assert content_hash(value) == expected