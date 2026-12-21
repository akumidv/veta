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

Canonical JSON is **RFC 8785 (JSON Canonicalization Scheme, JCS)**, used for `state_hash`, `case_hash`, every
line the stores write and every future checksum:

- numbers are IEEE-754 doubles, serialized as ECMAScript `Number.prototype.toString` does: the shortest
  round-trip digits, exponential form when `|x| >= 1e21` or `|x| < 1e-6` (written `1e-7`, `1e+21`), `-0` → `0`,
  an integral value written without a fraction (`1.0` → `1`). An `int` outside ±2^53 is refused (`ValueError`),
  not silently rounded to a double;
- object keys sorted by **UTF-16 code units** (in Python: `key.encode("utf-16-be")` as the sort key), not by
  Unicode code points: U+1F600 (a surrogate pair, D83D…) sorts before U+FFFF;
- strings escape only `"`, `\` and control characters below 0x20 — the short forms `\b \f \n \r \t`, otherwise
  `\u00xx` with lowercase hex; every other character, including U+2028 and non-ASCII, appears as itself;
- compact separators: `,` and `:` with no spaces; UTF-8.

Non-finite numbers (`NaN`, `Infinity`) are refused at the JSON boundary; they never reach canonical JSON.

The shared vectors live in `conformance/vectors/canonical.json`: each implementation must reproduce every
`canonical` string from its `value`, and refuse the `refused_ints` texts.

A hash is `"sha256:" + the first 16 hex digits` of SHA-256 over the UTF-8 bytes of the canonical JSON.

**Known limitation (deferred):** the Python validator resolves `schemas/` relative to the source tree, which
works for an editable install and for running from `src/`; a non-editable wheel would need the schemas packaged
inside the package. The package is not published, so this is deferred until publication.

### Messages

- `schema` names the kind; an unknown kind is refused with `veta.error` naming the kind. An unknown field is
  ignored everywhere.
- A refused message produces `{"schema": "veta.error", "error": "<condition and value>"}`; `ask_id` is included
  when the refused message carried one. A configuration that fails to load produces one `veta.error` without
  `ask_id`. At the CLI a refusal exits 2 (if at least one line was refused); the library raises `VetaError`
  whose `.message` is the same dict.
- An ask without `ask_id` gets `"a-" + 12 random lowercase hex digits`.
- An integer literal beyond ±2^53 is refused at the JSON boundary in both implementations, wherever it sits
  (`veta.error`, exit 2 at the CLI); it never rounds silently into a double.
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
- The lexical kNN's `k` must be a positive integer: a number with an integral value (`5.0`) is accepted and
  coerced to int; a non-integral number (`5.5`), zero, a negative or a boolean is refused at load.
- Rules are data: `constant`, `threshold`, `match`, `table` (`order` is refused at load as not yet supported).
  `threshold` reads `feature` (synonym `fact`), looks the name up in `case.features` then in `case.facts`
  (a string parsed as a float); a missing or non-numeric value takes `else`. Exactly one comparator of
  `at_least` (≥), `above` (>), `at_most` (≤), `below` (<). `match` reads `case.facts` with exactly one of
  `equals`, `in`, `pattern` (a regex, searched, not anchored). `table` maps `case.facts[fact]` through `map`,
  falling back to `default`. Rule values are type-checked against the point's answer type at load.
- A `match` rule's `pattern` uses only the **shared regex subset**: character classes, `^ $`, alternation `|`,
  groups `( )` and `(?: )`, quantifiers `* + ? {m,n}`, `\d \w \s` and their negations. Both implementations
  refuse at load a pattern containing `(?P<`, `(?<` (named groups and lookbehind), `\p`, or inline flags
  (`(?i)`, `(?im:…)`), and a pattern their regex engine cannot compile.

### Journal, outcomes, case cache

- `<local>/journal.jsonl`: one line per ask,
  `{"schema": "veta.journal", "ask_id", "point", "time", "state_hash", "case_hash", "artifact"?, "answer",
  "interval"?, "confidence"?, "answered_by", "champion", "deciders"}`. `time` is ISO-8601 UTC with `Z`.
  No case text, features or facts ever appear in a journal line.
- `state_hash` hashes the canonical JSON of
  `{"point": <the point definition as loaded>, "models": {id: model config without *_env keys}, "params": {id: version}}`
  where `models` covers **only the point's own `deciders`** (keys ending in `_env` removed) and `params` maps
  each of those ids to its parameters version (`"default"` in this slice). A model the point does not name
  never affects its hash. `case_hash` hashes the canonical JSON of the ask's `case` as received.
- `<local>/outcomes.jsonl`: the accepted `veta.outcome` object plus `"time"` (same format). An outcome for an
  unknown `ask_id` is accepted (late outcomes).
- Both files are append-only, one line flushed at a time. On read, a torn last line is ignored; a broken line
  that is not the last is an error. Before appending, a torn tail (the file not ending in `\n`) is truncated
  away, so a crash fragment never swallows the next line. Lines are delimited by `\n` only — a JCS string may
  contain a literal U+2028/U+2029.
- `<local>/cases/<point>.jsonl`: the labelled case cache the lexical kNN reads (harvest will write it; today
  tests and scenarios do), with the same torn-tail tolerance. Each line: `{"case_hash", "text", "label", "source"}`.