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

The files live once, in `schemas/`. The npm package carries the folder; the Python wheel carries it as `veta/schemas`,
and a source tree or an editable install reads the repository's copy.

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
  `{"schema": "veta.journal", "ask_id", "point", "time", "state_hash", "case_hash", "artifact"?, "subject"?, "answer",
  "interval"?, "confidence"?, "answered_by", "champion", "deciders"}`. `time` is ISO-8601 UTC with `Z`.
  No case text, features or facts ever appear in a journal line.
- `state_hash` hashes the canonical JSON of
  `{"point": <the point definition as loaded>, "models": {id: model config without *_env keys}, "params": {id: version}}`
  where `models` covers **only the point's own `deciders`** (keys ending in `_env` removed) and `params` maps
  each of those ids to its parameters version (`"default"` in this slice). A model the point does not name
  never affects its hash. `case_hash` hashes the canonical JSON of the ask's `case` as received.
- `<local>/outcomes.jsonl`: the accepted `veta.outcome` object plus `"time"` (same format). An outcome for an unknown `ask_id` is accepted (late outcomes); the check of a known one is in slice 3 below.
- Both files are append-only, one line flushed at a time. On read, a torn last line is ignored; a broken line
  that is not the last is an error. Before appending, a torn tail (the file not ending in `\n`) is truncated
  away, so a crash fragment never swallows the next line. Lines are delimited by `\n` only — a JCS string may
  contain a literal U+2028/U+2029.
- `<local>/cases/<point>.jsonl`: the labelled case cache the lexical kNN reads (harvest will write it; today
  tests and scenarios do), with the same torn-tail tolerance. Each line: `{"case_hash", "text", "label", "source"}`.

### Models, adapters, budget, breaker (slice 2)

Both implementations follow this section exactly; the conformance corpus pins it.

**Registry.** `[models."id"]` is `kind` + `adapter` + the adapter's keys. Kinds run in this slice: `knn-lexical`,
`external`, `math`, `neural`, `decision-model`, `llm`. Adapters per kind: `knn-lexical` → `builtin`; `external`,
`math`, `neural` → `process` or `http`; `decision-model` → `http`; `llm` → `launcher`; any kind → `library`.
Any other pairing is refused at load (for a model a point names). The default adapter is `builtin` for
`knn-lexical`, `launcher` for `llm`, `http` for `decision-model`; `external`/`math`/`neural` must name theirs.
A model may declare `answers = ["choice", ...]` (a subset of the five types); the default is all five for
`external`/`math`/`neural` and for any `library` model, `choice`/`binary`/`probability` for `decision-model`, all
five for `llm`, `choice`/`binary` for `knn-lexical`. A point whose type is not in the list is refused at load (R2.4).
A model is **remote** when its adapter is `http` or `launcher`, else local; `remote = true|false` overrides.

**Secrets (R2.3).** A key named `api_key`, `token`, `secret` or `password` (any case, at any depth of a model's
table) is refused at load: `model '<id>': key '<key>' holds a secret; secrets are named by env var (<key>_env)`.
The secret value is never in an answer, a journal line, a `reason` or an `explain`; an `explain` that contains it
has it replaced by `[redacted]`.

**Engine API.** Python `Engine(config_path, adapters=None, launcher=None, clock=time.time)`; node
`new Engine(configPath, {adapters, launcher, clock})`. **The node `ask` is async** (`await engine.ask(...)`,
`outcome` stays synchronous); Python stays synchronous. `clock()` returns epoch seconds (a number). A point that
names a `library` model with no object in `adapters`, or an `llm` model with neither a `launcher` callable nor
`[launcher]` in the config, is refused when the `Engine` is created (`library adapter needs the API` at the CLI).
`adapters = {"model-id": obj}`: `obj.ask(ask) -> veta.answer` (node: may return a Promise). Nothing is imported by name
(R7.4). A session is the life of one `Engine`.

**Order and budget.** The champion's model (if not `rule`) is called first, then the other deciders in declared
order; the `deciders` list keeps declared order. For each decider: a **local** one (builtin, process, library) is
called on every ask, subject only to the breaker; a **remote** one is first sampled, then checked against the breaker,
then against the budget. Checks, in order (slice 3 adds the shadow limit
between 1 and 2):
1. sampling (remote, non-champion only): called if `int(sha256(ask_id + "\n" + model_id).hexdigest()[:8], 16) / 2**32
   < sampling.remote` (default `0`); else `skipped`, `reason = "sampling"`;
2. breaker: open → `skipped`, `reason = "circuit open"`;
3. budget (remote only): ask `budget = {calls, tokens}` and session `[budget]`; if either has no calls left
   (`used >= calls`) or `tokens_used >= tokens` → `skipped`, `reason = "over budget"`. A call that starts counts:
   one call, plus `cost.tokens` when the adapter reports it. No limit means unlimited. The secret is resolved
   before the budget is charged (`missing secret <NAME>` charges nothing).
The champion is never sampled out but obeys the breaker and the budget; if it is not `ok`, the rule answers.

**Deferral (R5).** A timeout, a non-zero exit, output that is not JSON, a `schema` other than `veta.answer`, a
missing `answer`, an answer that does not fit the point's type (`value_fits_type`), an invalid `confidence` (a
number in [0, 1]), `interval` (two numbers) or `cost.tokens` (non-negative integer), an HTTP non-2xx → `deferred`
with a `reason`. Reasons are fixed strings so the twins agree: `timeout`, `exit code <N>`, `cannot start process`,
`connection failed`, `HTTP <status>`, `not JSON`, `not a veta.answer`, `no answer`, `answer does not fit type <type>`,
`invalid confidence`, `invalid interval`, `invalid cost`, `missing secret <NAME>`, `unparsable`,
`library error: <message>`, `launcher error: <message>`. A decider entry is `{decider, model, status, answer?,
confidence?, interval?, reason?, prompt?, cost}`; `cost` is `{ms, tokens?}`.

**Circuit-breaker.** Per model, `breaker = {failures = 3, pause_s = 60}`. State in `<local>/breaker.json`, one
canonical JSON line `{model_id: {"failures": N, "opened_at": <seconds or null>}}`, written atomically (temp file,
rename) and only when it changes; read before each model call. A deferral adds 1 to `failures`; when `failures >=
limit`, `opened_at = clock()`. A success deletes the model's entry. Open means `failures >= limit` and
`clock() - opened_at < pause_s`; after the pause one trial call is made — success closes, a failure re-opens
(`opened_at = clock()`). Skips never touch the state. The breaker covers every non-builtin model.

**process.** `command = [...]` (a non-empty string array), `timeout_s` (default 10, a positive number). A command
element starting with `./`, `../` or `~/` is resolved like a store path (against the configuration folder, `~`
expanded); others are used as written. The process inherits the environment and the working directory. stdin is
one line: the canonical JSON of the sent ask (slice 3, *What a decider receives*); stdout (stripped) is one `veta.answer`.
`answer`, `confidence`, `interval`, `cost.tokens`, `explain` are taken from it. On a timeout the whole process
group is killed.

**http.** `url`, `timeout_s` (10), optional `api_key_env`. POST, `Content-Type: application/json`, the same body as
`process` stdin, the `veta.answer` as the response body. With `api_key_env` the header is `Authorization: Bearer
<value>`; the variable is read at ask time, absent or empty → `deferred`, `missing secret <NAME>`.

**launcher.** `[launcher] command = [...]`, optional `timeout_s` (default 30), paths as in `process`. Its stdin is one
line `{"target": "<model.target>", "prompt": "<text>"}` (canonical JSON); its stdout is either plain text or a
JSON object `{"text": "...", "tokens": N}` (an object with a string `text`; anything else is plain text). An `Engine`
`launcher` callable `(target, prompt) -> str | {"text", "tokens"}` takes precedence. A launcher that raises is
`launcher error: <message>`; a launcher process fails as `process` does. `params` of an `llm` model is `prompt-v1`
(in `answered_by`, the state hash and the journal). The decider entry carries `"prompt": content_hash(<prompt text>)`.
No prompt text is written anywhere.

**Prompt `prompt-v1`.** Lines joined by `\n`, no trailing newline:
```
Question: <point.question, else the point id>
Answer type: <choice|binary|number|probability|ranking>
Allowed values: <see below>
Text: <case.text>                  (only if "text" is in the point's reads and case.text is a string)
Facts: <canonical JSON of case.facts>      (only if "facts" is read and case.facts is present)
Features: <canonical JSON of case.features>  (only if "features" is read and case.features is present)
Reply with the answer on one line.
```
`reads` absent means all three. The three blocks come in this order whatever the order of `reads`. Allowed values:
`choice` → the values joined by `, `; `binary` → `yes, no`; `number` → `a number`; `probability` → `a number from 0 to 1`;
`ranking` → `a JSON array that is an ordering of ` + canonical JSON of `items`.

**Parsing launcher text.** Take the first non-empty line, trimmed. Strip leading and trailing whitespace and the
characters `` . , ; : ! ? " ' ` ( ) [ ] { } * `` for `choice` and `binary`. `choice`: equal, case-insensitively
(`lower()`), to one of `values` → that value. `binary`: `yes`/`true` → `true`, `no`/`false` → `false`.
`number`/`probability`: the first match of `-?[0-9]+(\.[0-9]+)?([eE][-+]?[0-9]+)?` read as a float; a probability outside
[0, 1] fails. `ranking`: the line parsed as a JSON array that is a permutation of `items`. Anything else:
`deferred`, `unparsable`. `confidence` is absent.

**library.** No import by name: the core names no import facility (R7.4). A library failure is
`library error: <message>`.

### Identity, reads, sessions, the shadow limit, pending (slice 3)

Both implementations follow this section exactly; where it differs from an earlier one, it wins.

**The lock.** `<local>/lock` is created exclusively (`O_CREAT | O_EXCL`; `wx` in node) and holds a random token. It is
held only while a store is read and written, never during a model call. A holder that finds it taken retries every
10 ms; a lock whose file is more than 10 s old by its modification time is a crash's and is removed; after 15 s of
waiting the operation fails with `veta.error`, `cannot lock <path>`. A release removes the file only when it still holds
the holder's token. Every append to `journal.jsonl` and `outcomes.jsonl` and every change of `sessions.json` is made
under it. Known limitation: two processes that remove one stale lock at the same instant may both enter.

**Ask identity.** `veta.ask` takes the optional strings `subject` and `session`. The journal line carries `subject` when
the ask did, never `session`. An `ask_id` the host gave and the journal already holds is refused: `veta.error`,
`repeated ask_id: <id>`, with `ask_id`. It is checked after the point is known and before any decider is called, and
again under the lock before the line is appended; a second ask refused there has already called its deciders, and stays
charged. The scan skips a line that does not parse. A generated id is not checked.

**What a decider receives.** `reads` absent means `text`, `features` and `facts`. The *reduced case* holds those of the
three that the point declares and the ask's `case` has, and nothing else. The rule, the lexical kNN and the `prompt-v1`
template see only the reduced case. The *sent ask* — the body of `process` and `http`, the argument of a `library`
object — is `{"schema", "ask_id", "point", "case": <reduced case>, "want"?}`, `want` as received when present.
`case_hash` still hashes the `case` as received. Refused at load:

- `match`, `table`: `point '<id>': rule needs 'facts', which reads does not declare`;
- `threshold` with neither declared: `point '<id>': rule needs 'features' or 'facts', which reads does not declare`;
- `knn-lexical`: `point '<id>': decider '<model>' needs 'text', which reads does not declare`.

**The shadow limit.** `[shadow] time_s`, a positive number, default 10; anything else is refused at load:
`[shadow]: time_s must be a positive number`. It bounds the wall time (a monotonic clock) of all non-builtin challengers
of one ask together; the clock starts after the champion's call. The checks of a challenger are, in order: sampling,
shadow limit, breaker, budget.

- No time left → `skipped`, `shadow time limit`; nothing charged, the breaker untouched.
- A call gets the smaller of its own timeout and the time left. When the time left was the smaller and it runs out →
  `deferred`, `shadow time limit`; charged and counted by the breaker as any deferral. Otherwise `timeout`, as before.
- `process`, `http` and the `[launcher]` command are cut off. The `http` limit covers the whole exchange, the body
  included. A `library` object and an `Engine` `launcher` callable run in the host's process and are not cut off.
- The champion and `builtin` deciders are exempt. `time_s` is not part of the `state_hash`.

**Session budget.** With `session` in the ask and at least one limit in `[budget]`, the session's counters are
`<local>/sessions.json`, one canonical JSON line `{"<session>": {"calls": N, "tokens": N, "time": <clock() seconds>}}`,
written atomically (temp file, rename); they replace the engine's own counters for that ask. In one hold of the lock the
budget is checked and the call counted, before the call starts; exhausted → `skipped`, `over budget`. A call that did not
start (`missing secret`) is given back. `tokens` are added when the call returns. An entry whose `time` is more
than 7 days before `clock()` counts for nothing and is dropped at the next write. A missing or damaged file means no charges, as for the breaker. With no
`session` or no limit nothing is stored and the counters live in the `Engine`. The ask's own `budget` works as before.
A session name is data: any string, `__proto__` included, is a key like another.

**The label's type.** When the outcome's `ask_id` is in the journal and its point is in the configuration, `label` and
`value`, whichever are present, are checked before anything is written; a misfit is `veta.error` with `ask_id`,
`label does not fit type <type>` or `value does not fit type <type>`, the label first. `label` fits as an answer of the type does; a
`probability` point also takes a boolean, the event it estimated. `value` fits only `number` and `probability`, the
latter within [0, 1]. An unknown `ask_id`, or a point no longer configured, is accepted unchecked. The journal scan skips
a line that does not parse; of several lines with the id the last counts.

**Pending.** `veta pending [<point>] --config C` reads no stdin and prints, in the journal's order, one line per journal
line whose `ask_id` has no outcome of any source: `{"schema": "veta.pending", "ask_id", "point", "artifact"?,
"subject"?, "answer", "case_hash"}` (`schemas/pending.schema.json`). With `<point>` only its lines. A point the
configuration lacks → `veta.error`, `unknown point: <point>`, exit 2. No pending ask → empty stdout, exit 0. A broken line
that is not the last is an error, as on every read. The library API is `engine.pending(point=None)` in Python and
`engine.pending(point)` in node (synchronous), returning the list.
