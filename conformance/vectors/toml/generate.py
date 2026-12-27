"""Generate TOML fixtures: every conformance scenario and its TOML fragments,
parsed by tomllib, as *.toml + *.json pairs beside this script.

Run: python3 conformance/vectors/toml/generate.py
The node parser (js/toml.mjs) must produce the same object for every pair
(js/toml.test.mjs::test_toml_matches_tomllib).
"""

import json
import tomllib
from pathlib import Path

HERE = Path(__file__).resolve().parent
CONFORMANCE = HERE.parents[1]

SUBSET_FEATURES = '''\
# comment line
title = "basic \\" \\\\ \\n \\t \\r \\b \\f \\u00e9 \\U0001F600 end"
literal = 'C:\\path\\no-escape'
multi-basic = """
line1
line2 \\
   continued"""
multi-literal = \'\'\'
first
second\'\'\'
empty-multi = """"""
quote-end = """ends with a quote\""""
int = 1_000
neg = -42
plus = +7
float1 = 3.14
float2 = 1e3
float3 = -2.5E-2
float4 = 0.00001
bool1 = true
bool2 = false
array = [1, 2, 3,]
nested-array = [[1, 2], ["a", "b"]]
multiline-array = [
  "x",  # comment inside
  "y",
]
inline = {a = 1, b = "two", c = {d = true}}
dotted.a.b = 7
"quoted key" = 1
'literal key' = 2
"quoted.dotted".x = 3

[server]
host = "localhost"
ports = [80, 443]

[server."alpha.beta"]
x = 1

[[products]]
name = "p1"

[[products]]
name = "p2"

[points]
files = ["points.toml"]
'''


def emit(name, text):
    (HERE / f"{name}.toml").write_text(text, encoding="utf-8")
    data = tomllib.loads(text)
    (HERE / f"{name}.json").write_text(
        json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )


def main():
    count = 0
    for path in sorted(CONFORMANCE.rglob("*.toml")):
        if HERE in path.parents:
            continue
        rel = path.relative_to(CONFORMANCE)
        name = str(rel.with_suffix("")).replace("/", "-")
        text = path.read_text(encoding="utf-8")
        emit(name, text)
        count += 1
        data = tomllib.loads(text)
        if "config" in data:
            emit(f"{name}.config", data["config"])
            count += 1
        for relfile, content in data.get("files", {}).items():
            if relfile.endswith(".toml"):
                fragment = relfile.replace("/", "-").removesuffix(".toml")
                emit(f"{name}.files.{fragment}", content)
                count += 1
    emit("subset-features", SUBSET_FEATURES)
    count += 1
    print(f"wrote {count} fixture pairs to {HERE}")


if __name__ == "__main__":
    main()