# Schemas

JSON Schemas for every message kind and for the configuration, shared by the Python and the node implementation.
The CLI and the library API validate at the boundary against these files.

## Conventions

The decisions below bind both implementations. The node twin reads the same files and reproduces the same
behaviour; the conformance corpus (`conformance/`) tests it.

### Validation subset

The schemas are JSON Schema draft 2020-12 but use only this subset of keywords:

- `type` (`object`, `array`, `string`, `number`, `integer`, `boolean`, `null`),
- `properties`, `required`,
- `enum`, `const`,
- `items` (a single schema, applied to every element),
- `minimum`, `maximum`,
- `anyOf`,
- `$ref`, always `#/$defs/<name>` inside the same file.

`additionalProperties` is never `false`: an unknown field is ignored, not refused (R1). Each implementation
carries its own small validator of exactly this subset; unknown keywords are ignored. A boolean is never a
number: `true` does not satisfy `"type": "number"`, and `1` does not equal `true` in `enum`/`const`.

### Canonical JSON and hashes

Canonical JSON, used for `state_hash`, `case_hash` and every future checksum:

- object keys sorted (by Unicode code point),
- compact separators: `,` and `:` with no spaces,
- UTF-8, no `\u`-escaping of non-ASCII,
- a number with an integral value is written as an integer (`1.0` → `1`, `-0.0` → `0`); other finite floats use
  the shortest round-trip representation (Python `repr` and node `JSON.stringify` agree on finite numbers).

Non-finite numbers (`NaN`, `Infinity`) are refused at the JSON boundary; they never reach canonical JSON.

A hash is `"sha256:" + the first 16 hex digits` of SHA-256 over the UTF-8 bytes of the canonical JSON.

### Messages

- `schema` names the kind; an unknown kind is refused with `veta.error` naming the kind. An unknown field is
  ignored everywhere.
- A refused message produces `{"schema": "veta.error", "error": "<condition and value>"}`; `ask_id` is included
  when the refused message carried one. A configuration that fails to load produces one `veta.error` without
  `ask_id`. At the CLI a refusal exits 2 (if at least one line was refused); the library raises `VetaError`
  whose `.message` is the same dict.
- An ask without `ask_id` gets `"a-" + 12 random lowercase hex digits`.
- The CLI reads one JSON object per stdin line and writes one response line per request; blank lines are
  skipped. `veta outcome` writes nothing to stdout on success.
- `answered_by` is `{"decider", "model", "params"}`: `decider` is the kind (`rule`, `knn-lexical`, …), `model`
  is the registry id — the rule's model name is `"rule"` — and `params` is `"default"` until the review cycle
  introduces versions.
- `deciders` lists the rule first, then the point's deciders in declared order. Every entry carries `status`
  (`ok`, `deferred`, `skipped`) and `cost: {"ms": N}` (elapsed milliseconds, a number ≥ 0); a skipped or deferred
  entry carries `reason` instead of an answer. Entries from models also carry `model` (the registry id).
- The rule's answer has no `confidence`. `rule_answer` is always present.
- `want.explain = true` adds `explain`. The lexical kNN's explain is
  `"<votes> of <n> nearest labelled cases say <label> (k=<k>)"` (`n` is the number of neighbours found, `votes`
  the majority's count; a boolean label renders as `true`/`false`). The rule's explain is `"rule (<kind>)"`.
- A `number` point's interval, when a decider produces one, is a separate answer field `"interval": [lo, hi]`.

### Configuration and points

- One TOML configuration file; every path in it is relative to the configuration file's folder; `~` is expanded
  once at load. `stores.local` is the only required store in this slice; other store keys are accepted and
  ignored.
- Points come from `[point."<id>"]` tables in the configuration and from the TOML files in `[points] files`
  (same table form). A duplicate id is refused at load.
- `champion` defaults to `"rule"` and must be `"rule"` or one of the point's `deciders`. A decider id the
  registry lacks, a model kind the registry cannot run, or a decider that cannot answer the point's type is
  refused at load. A model of an unsupported kind that no point names is accepted.
- Rules are data: `constant`, `threshold`, `match`, `table` (`order` is refused at load as not yet supported).
  `threshold` reads `feature` (synonym `fact`), looks the name up in `case.features` then in `case.facts`
  (a string parsed as a float); a missing or non-numeric value takes `else`. Exactly one comparator of
  `at_least` (≥), `above` (>), `at_most` (≤), `below` (<). `match` reads `case.facts` with exactly one of
  `equals`, `in`, `pattern` (a regex, searched, not anchored). `table` maps `case.facts[fact]` through `map`,
  falling back to `default`. Rule values are type-checked against the point's answer type at load.

### Journal, outcomes, case cache

- `<local>/journal.jsonl`: one line per ask,
  `{"schema": "veta.journal", "ask_id", "point", "time", "state_hash", "case_hash", "artifact"?, "answer",
  "interval"?, "confidence"?, "answered_by", "champion", "deciders"}`. `time` is ISO-8601 UTC with `Z`.
  No case text, features or facts ever appear in a journal line.
- `state_hash` hashes the canonical JSON of
  `{"point": <the point definition as loaded>, "models": {id: model config without *_env keys}, "params": {id: version}}`
  where `models` covers every model in the configuration (keys ending in `_env` removed) and `params` maps each
  of the point's decider ids to its parameters version (`"default"` in this slice). `case_hash` hashes the
  canonical JSON of the ask's `case` as received.
- `<local>/outcomes.jsonl`: the accepted `veta.outcome` object plus `"time"` (same format). An outcome for an
  unknown `ask_id` is accepted (late outcomes).
- Both files are append-only, one line flushed at a time. On read, a torn last line is ignored; a broken line
  that is not the last is an error.
- `<local>/cases/<point>.jsonl`: the labelled case cache the lexical kNN reads (harvest will write it; today
  tests and scenarios do). Each line: `{"case_hash", "text", "label", "source"}`.