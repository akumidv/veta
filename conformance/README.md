# Conformance

The one behavioural corpus both command lines must pass (R16). A scenario is a TOML file; the runner is a dev
tool (this one is Python) and the format is shared, so the node twin runs the same files.

## Run

```
python3 conformance/run.py --cli ".venv/bin/veta"            # every scenario, one CLI
python3 conformance/run.py --cli "node js/cli.mjs"           # the node twin, same corpus
python3 conformance/run.py --cli ".venv/bin/veta" conformance/r1   # one area or one file
python3 conformance/run.py --twin ".venv/bin/veta" "node js/cli.mjs"   # both, stores must agree
```

`--cli` is the command under test, split like a shell would split it; relative path tokens (the executable
or a script argument like `js/cli.mjs`) resolve against the caller's working directory. The runner exits
non-zero when any scenario fails and prints one `PASS`/`FAIL` line per scenario plus a summary. The
`vectors/` folder holds shared test vectors, not scenarios; the runner skips it.

## Twin mode (R16.2)

`--twin A B` runs every scenario twice, once per command, in fresh stores. Both runs must pass, and their
`journal.jsonl`, `outcomes.jsonl`, `breaker.json` and `sessions.json` (one JSON object each for the last two)
must then agree **line by line** after masking `time`, `cost`, `opened_at` and generated `ask_id`s (`a-` +
12 hex); everything else — hashes, answers, decider order, confidence — must be identical. A line that is not
JSON (a scenario may seed a broken one) is compared as text. A step may carry `cli = "A"` or `cli = "B"`: such a scenario runs **once**, each step through its
tagged command (untagged steps go to A), all in one shared store — the mixed-run check that one
implementation's stores are the other's material (`stores/cross-read.toml`). The runner additionally demands
one `state_hash` per point across the lines the two commands wrote. In single-CLI mode the tags are ignored.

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
command = "ask"                  # "ask", "outcome" or "pending"
args = ["p.choice"]              # optional: extra arguments after the command name (`veta pending <point>`)
cli = "A"                        # optional, twin mode only: route this step to command A or B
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

### Fixtures for models (slice 2)

- **Executable files.** A `[files]` entry whose content starts with `#!` is made executable (`0o755`), so a
  scenario carries its fake models as `#!/bin/sh` scripts and names them `./script.sh` in the config (paths
  resolve against the configuration folder). Scripts stay portable: sh, `cat`, `printf`, `sleep`; a script
  that must outlive its timeout uses `exec sleep N` so the kill leaves no child holding the pipe. A script
  can pick its output by matching its stdin (`case "$input" in *GOODCASE*) …`).
- **`{port}` and `[server]`.** A scenario with a `[server]` table gets a local stdlib HTTP server on
  `127.0.0.1`, started before the first step and stopped after the last. The text `{port}` is replaced by its
  port in `config` and in every `files` content. Optional keys: `expect_auth = "Bearer k"` (a request whose
  `Authorization` header differs gets status 401, body `{}`), and `[[server.response]]` entries
  `{status = 200, body = '…', delay_s = 0}` served in order, the last one repeated when the list runs out
  (default: one `200` with `{}`). Only POST is served. In twin mode each of the two runs starts its own
  server, on the **same** port (the model's `url` is part of its `state_hash`).
- **Per-step `env` and `sleep_s`.** `env = {NAME = "value"}` is added to the process environment (the
  runner's own environment is inherited otherwise); `sleep_s = 1.1` sleeps before the step runs (the
  circuit-breaker scenarios wait out `pause_s = 1` this way).
- **`forbid_text = ["…"]`** (per step): the run fails if any of the strings appears in the step's stdout, in
  `journal.jsonl`, `breaker.json` or `sessions.json` — the way the secret-never-leaks scenario checks an
  absence.
- **Areas.** `r2` also holds the load refusals of models and adapters; `r3` the remote champion that defers;
  `r4` the launcher (`prompt-v1` pinned byte for byte by `launcher-prompt-hash.toml`); `r5` deferral reasons,
  budget, sampling and the breaker, plus the session budget and the shadow limit; `r6` the journal, outcomes
  and the label's type; `r7` the adapters that answer; `r15` `veta pending`; `r17` what a decider receives
  under `reads`. `r1` also holds the ask identity, `r2` the load refusals of `reads` and `[shadow]`.
- **Seeded stores.** A `[files]` entry may pre-fill a store (`r/journal.jsonl`, `r/sessions.json`) with what no
  command can produce: a broken line, an old entry, a point no longer configured.

## Shared behaviour the scenarios pin down

Format conventions live in `schemas/README.md`; the shared vectors both implementations check themselves
against live in `vectors/`: `canonical.json` (RFC 8785), `tokens.json` (the kNN tokenizer), `toml/` (the TOML
subset against tomllib), `validator/` (the schema subset against jsonschema). The lexical kNN's scoring below
is **normative** (confirmed by the owner): both implementations must reproduce it exactly, including every
tie-break — `r3r4/knn-tie-breaks.toml` makes each tie-break fire observably.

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