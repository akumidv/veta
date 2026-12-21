# Conformance

The one behavioural corpus both command lines must pass (R16). A scenario is a TOML file; the runner is a dev
tool (this one is Python) and the format is shared, so the node twin runs the same files.

## Run

```
python3 conformance/run.py --cli ".venv/bin/veta"            # every scenario
python3 conformance/run.py --cli ".venv/bin/veta" conformance/r1   # one area or one file
```

`--cli` is the command under test, split like a shell would split it. The runner exits non-zero when any
scenario fails and prints one `PASS`/`FAIL` line per scenario plus a summary.

## Scenario format

```toml
config = '''
schema = "veta.config"
[stores]
local = "r"
# … the whole configuration file, as text
'''

[files]                          # optional: path → content, created next to the config
"points.toml" = "…"              # e.g. point files, the labelled case cache under r/cases/

[[step]]                         # one or more steps, run in order against the same stores
command = "ask"                  # "ask" or "outcome"
stdin = ['{"schema":"veta.ask",…}']   # array of strings, one JSON object per line
exit = 0                         # expected process exit code (default 0)
expect = [{schema = "veta.answer", answer = "yes"}]   # expected stdout objects, in order
expect_journal = [{ask_id = "a-1", answer = "yes"}]   # optional: expected journal lines, in order
```

- The runner writes `config` to `config.toml` in a fresh temporary folder and the `files` entries relative to
  it, then runs each step **from a different working directory** — so relative paths must resolve against the
  configuration file (R2.1).
- `expect` and `expect_journal` compare **by subset**: only the keys the expectation names, recursively; arrays
  compare element-wise at equal length. Leave volatile fields out: `cost`, `time`, generated `ask_id`s, hashes
  you cannot predict. A boolean never equals a number.
- `expect_journal` is checked after the step's process exits, against `<local>/journal.jsonl` resolved from the
  scenario's config. Steps share the stores, so later steps see earlier journal lines.
- An empty `expect` (or none) demands empty stdout — the success shape of `outcome`.

## Shared behaviour the scenarios pin down

Format conventions live in `schemas/README.md`; the canonical JSON vectors both implementations check
themselves against live in `vectors/canonical.json`. The lexical kNN's scoring below is **normative** (confirmed
by the owner): both implementations must reproduce it exactly, including every tie-break —
`r3r4/knn-tie-breaks.toml` makes each tie-break fire observably.

- Tokens: lower-case, `\w+` with Unicode word characters.
- BM25 with `k1 = 1.2`, `b = 0.75`; `idf(t) = ln(1 + (N − df + 0.5) / (df + 0.5))`; a document's score is the
  sum over the **unique** query tokens of `idf · tf·(k1+1) / (tf + k1·(1 − b + b·dl/avgdl))`.
- Neighbours: the top `k` (default 5, overridden by the model's `k`) with score > 0, ordered by score
  descending, ties by `case_hash` ascending.
- The answer is the majority label; `confidence` is the majority's share of the neighbours found. A tie in
  votes goes to the larger summed score, then the lexicographically smaller label key (a string as-is, a
  boolean as `true`/`false`).
- No cases → `skipped`, reason `no labelled cases`; no neighbour with score > 0 → `skipped`, reason
  `no neighbour`. The rule answers in both cases.