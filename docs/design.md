# The decision module (veta): a separable module

> The module's design · specification [spec.md](spec.md) · records [records.md](records.md) · decisions:
> [ADR 0001](adr/0001-the-decision-module.md) — D01 (a separable module with its own contract), D02 (the decision point), D03 (the levels of
> the material), D04 (the bundle), D05 (several deciders, the rule always holds), D06 (the review cycle and its
> policy), D07 (a change is judged by a test, not a margin), D08 (cases live at the artifact), D09 (one ask, one decision),
> D10 (the rank of labels), D11 (a decider sees what the point reads), D12 (the limits of an ask and a session).
> Decisions recorded at the artifact where they are made, supervision, the retrospective and replay on finished
> work: [records](records.md).
>
> This file describes the whole design, part of which is not built yet (§10). How it is laid out and kept apart from its hosts is in the
> [README](../README.md).

## 1. The problem

A system that asks the same small question many times — which route serves a work item, is this review
finding real, does this numeric hypothesis hold on new data — answers it today by a person, by a prompt
written once, or by code that never learns. The owner asked for one module that:

- answers such questions **universally**, for any host: an agent-orchestration tool such as akmon, and a
  market-analysis project that tests numeric hypotheses and plugs a verifier into the module;
- **knows its own models** — several of each kind, behind adapters: rules, nearest-neighbour indices,
  probabilistic and mathematical models, neural networks trained for one problem, general LLMs through
  harnesses, decision models behind APIs, external models local or remote;
- keeps the **material** each answer is learnt from in folders the host configures, and learns from it only
  in a cycle the developer controls;
- has a **standard request and response**, so a host in any language talks to it the same way;
- lives in **its own repository** and is developed on its own; a host depends on it as a package.

The module keeps material, not decisions: what an owner decided stays in that owner's records.

## 2. What the module is

```
                host (any program that asks)
                  │ ask (JSON)                 ▲ answer (JSON)        outcome (JSON) ─┐
                  ▼                            │                                     │
  ┌──────────────────────────────── decision module ─────────────────────────────────┼──┐
  │ points ── a point: question, answer type, rule, deciders, policy, scope          │  │
  │ engine ── champion answers; challengers in shadow by budget; rule always holds   │  │
  │ registry ── models by id, each behind one adapter kind                            │  │
  │ journal ── one row per ask, the state's hash, every decider's answer  ◄──────────┘  │
  │ review ── accumulate → review → apply by policy; parameters versions; rollback       │
  │ stores ── local (local) · accepted by scope · models · shipped points ← paths from config
  └──────────────────────────────────────────────────────────────────────────────────────┘
                  ▲ verifier (an external labeller: a gate, an owner, a backtest)
```

Five parts, each with one job: **points** say what is asked; the **registry** says which models exist and
how each is reached; the **engine** answers an ask; the **journal** keeps what was asked and answered;
the **review** turns labelled material into new parameters. The **stores** are folders the host names: `local`, `accepted` by scope, `models`.

## 3. The contract — request, response, outcome

Every message is one JSON object with a `schema` field naming its kind in two words — whose it is and what it is
(`veta.ask`); a reader refuses a kind it does not know. The prefix, `veta`, is one constant in each
implementation. A kind changes by addition only: a reader ignores a
field it does not know, a field whose meaning changes takes a new name, and a change no reader could follow is a
new kind. JSON Schemas ship with the module (`schemas/`), and both the CLI and the library API validate against
them at the boundary.

### 3.1 Ask

```json
{
  "schema": "veta.ask",
  "ask_id": "a-7f3c2e",
  "point": "report.is_defect",
  "artifact": "forge:PR-41",
  "subject": "finding:9c1e",
  "session": "s-2291",
  "case": {
    "text": "The loop reads the file twice when the cache is cold …",
    "features": {"severity": 3, "lines_touched": 12},
    "facts": {"channel": "ci", "reporter": "linter-bot"}
  },
  "budget": {"calls": 2, "tokens": 20000},
  "want": {"explain": true}
}
```

- `ask_id` is the host's; it is the join key for the outcome. Absent, the module makes one and returns it. **One
  `ask_id` is one ask of one point**: an id the journal already holds is refused with `veta.error`, before any decider is called, so an outcome
  always finds exactly one answer. The id is checked again under the lock (§5.3) as the line is written: of two parallel
  asks with one id, the second is refused.
- `case` is what the deciders see: `text` for the lexical, embedding and LLM deciders, `features` (numbers)
  for linear, probabilistic, neural and mathematical models and for a `threshold` rule, `facts` (flat strings) for
  rules. A point declares which of the three it reads (`reads`, §5.1); the others are not refused, and **no decider
  receives them**.
- `budget` caps the remote calls of this ask; the session's budget is the host's config (§4).
- `session` (optional) names the host's session. Asks that carry one name share one session budget, across processes
  (§5.3).
- `artifact` (optional) is the host's pointer to where the case and its result can be found later — a commit, a
  session and its turn, a pull request, a backtest's data window. The journal keeps it (a pointer, not the
  case), so a labeller can find the outcome when the caller never sends one (§6.1).
- `subject` (optional) names what was asked about within the artifact, when a point is asked several times on one: a
  review finding's fingerprint, a candidate repository. It is a key that survives the next round
  ([records](records.md) §2). An artifact and a subject together make one case; an ask without an `artifact` is a case
  of its own (§6.2).

### 3.2 Answer

```json
{
  "schema": "veta.answer",
  "ask_id": "a-7f3c2e",
  "point": "report.is_defect",
  "answer": "yes",
  "confidence": 0.82,
  "answered_by": {"decider": "knn-lexical", "model": "knn-lexical:default", "params": "v4"},
  "rule_answer": "no",
  "deciders": [
    {"decider": "rule", "answer": "no", "status": "ok"},
    {"decider": "knn-lexical", "answer": "yes", "confidence": 0.82, "status": "ok", "cost": {"ms": 1}},
    {"decider": "llm", "model": "llm:large", "status": "skipped", "reason": "over budget"}
  ],
  "explain": "4 of 5 nearest labelled cases are real defects (k=5)"
}
```

- `answer` has the point's **answer type** (§5.1): one of a closed set, a yes/no, a number with an interval,
  a probability, or a ranking.
- `answered_by` names the decider, the model and the parameters version that produced it; `rule_answer` is always
  there, so a host can see when the champion overrode the rule.
- `deciders` lists every decider that ran or was skipped, with its status — `ok`, `deferred` (failed this
  ask), `skipped` (budget, sampling, circuit open, the shadow limit) — so a score is never built on a hidden sample.

### 3.3 Outcome

```json
{"schema": "veta.outcome", "ask_id": "a-7f3c2e", "label": "yes", "source": "gate"}
```

`source` is who labelled it: `owner`, `gate`, `outcome:<rule>` (inferred from what happened later, [records](records.md) §5), `verifier` (an external check the host trusts — a test run,
a backtest, a statistical test), or `delegate` (evidence, never a promoter). A numeric point's outcome
carries the observed `value`; the review scores the answer against it. An optional `labeller` names the
program or session that found a late label (§6.1).

A label that does not fit the answer type of its ask's point — `true` where the point answers `yes` or `no` — is
refused with `veta.error` and not stored, so the host learns of it at once. An outcome whose ask is not in the journal
is accepted unchecked: it may come from another checkout.

### 3.4 Errors

A refused message is answered with `{"schema": "veta.error", "ask_id", "error": "<condition and value>"}`
and a non-zero exit at the CLI; the library raises. A decider's failure is **not** an error: the rule
answers and the decider is listed as `deferred`.

## 4. Configuration — how a host installs it

The host passes **one configuration file**; the module reads nothing else of its own accord (no environment
lookups deep in the code, no home-directory guess). Secrets are named by the environment variable that holds
them, never written in the file. The example is a neutral host's.

```toml
schema = "veta.config"

[stores]
local   = ".local/veta/local"              # journal, outcomes, the harvested case cache, proposals — never shared
models  = ".local/veta/models"            # model artifacts: indices, weights, trained networks — local
shipped = "<the host's shipped points>"   # read-only

[stores.accepted]                         # accepted parameters versions with their case-set hashes, by scope
project = "veta/accepted"                 # committed
user    = "~/.local/share/example-host/veta/accepted"   # carried across this host's projects

[budget]                                  # per session, for remote calls
calls = 20
tokens = 200000

[shadow]
time_s = 10                               # the longest an ask waits for all its challengers together

[points]
files = ["veta/points.toml"]              # added to the shipped and user points

[models."knn-lexical:default"]
kind = "knn-lexical"

[models."embed:local-small"]
kind = "embedding"
adapter = "process"
command = ["python3", "-m", "embedder", "--model", "small"]

[models."llm:large"]
kind = "llm"
adapter = "launcher"                       # the host's launch layer
target = "harness-a:large"

[models."decider:flash"]
kind = "decision-model"
adapter = "http"
url = "https://decider.example/v1/decide"
api_key_env = "DECIDER_API_KEY"
timeout_s = 8

[models."hyp:garch-1-1"]
kind = "math"
adapter = "process"
command = ["python3", "models/garch.py"]
```

- **The stores** are roles, not paths, and **every host keeps its own**: the module has no default path and no
  home of its own; a host maps the three roles to folders of its own.
- **`local` is written on every ask; `accepted` only by the review cycle** (§6). `accepted` holds parameters
  versions and aggregates, never a case: each version names the case set it was built and tested on by that set's
  hash (§6.3). The cases themselves live at their artifacts in the host's task tracker, and `local` holds only the
  cache a harvest rebuilds from them.
- **`models` is local machinery**: a parameters version names each artifact it uses by its hash, so an artifact
  missing on another checkout is rebuilt or fetched, never silently replaced; heavy binaries stay out of git.
- **A path is relative to the configuration file's folder**; `~` is the user's home, expanded once at load.
- **The models** are the registry (§5.2). A point names the model ids it may use; an id the registry lacks is
  refused at load, not at the first ask.

## 5. Points and models

### 5.1 A point

```toml
[point."report.is_defect"]
question = "Is this report a real defect?"
answer   = {type = "choice", values = ["yes", "no"]}
reads    = ["text", "features"]   # what any decider receives; absent: all three
rule     = {kind = "threshold", feature = "severity", at_least = 3, then = "yes", else = "no"}
deciders = ["knn-lexical:default", "llm:large", "decider:flash"]
champion = "rule"
policy   = "auto"            # auto · propose
stakes   = "high"            # low · high — decides how an automatic change is verified (§6)
scope    = "project"         # where its parameters go: project · user
sampling = {local = 1.0, remote = 0.1}
```

**Answer types:** `choice` (one of a closed set), `binary`, `number` (an estimate with an interval),
`probability`, `ranking` (an order of given items). A decider declares which types it can answer; a point is
refused at load when a named decider cannot answer its type.

**`reads` is a boundary, not a hint.** Every decider — the rule, a built-in, a process, a service, an LLM — receives
only the declared fields of the case. What a `process`, an `http` service or a `library` object is sent is `schema`,
`ask_id`, `point`, `want` and the case so reduced; `artifact`, `subject`, `session`, `budget` and unknown fields stay
in the module. So a field a point leaves out never reaches a remote model.

A point whose rule or decider needs an undeclared field is refused at load: a `match` or `table` rule needs `facts`, a
lexical kNN needs `text`, and a `threshold` rule, which looks its name up in `features` and then in `facts`, needs at
least one of them and looks only in what is declared.

**The rule** is data, not code: a small closed set of rule kinds (`threshold`, `match`, `table`, `constant`,
`order`) the module interprets. A rule no kind expresses is written as a model of kind `math` behind the
process adapter — the module never imports host code.

### 5.2 The registry — the module knows its models

| Kind | What it is | Learns in review | Built in |
|---|---|---|---|
| `rule` | the point's own rule | no | yes, standard library |
| `knn-lexical` | nearest labelled cases by BM25 | `k`, threshold | yes, standard library |
| `knn-embedding` | nearest labelled cases by cosine over vectors from an `embedding` model | `k`, threshold | yes; the vectors come from the embedding model |
| `embedding` | a text → vector model (local or API) | no | via an adapter |
| `linear` | logistic or linear regression over features or vectors | weights, bias, calibration | yes, standard library |
| `probabilistic` | a Bayesian or frequency model (Beta-binomial, naive Bayes) | its posteriors | yes, standard library |
| `neural` | a network trained for one problem, loaded from the models store | its weights, retrained outside or in review | via an adapter (an optional extra) |
| `math` | a closed-form or statistical model (a pricing formula, a GARCH fit, a test statistic) | its parameters, if it exposes a fit | via an adapter |
| `llm` | a general model asked the point's question with its criteria | the prompt version | via the `launcher` adapter |
| `decision-model` | a model trained to answer closed questions, behind an API | its threshold | via the `http` adapter |
| `external` | anything else that speaks the contract | its own | via `process` or `http` |

**Adapters** are a closed set, so no host code is imported by name:

| Adapter | Reaches | Contract |
|---|---|---|
| `builtin` | the standard-library deciders | in process |
| `process` | a local command — any language, any model | one `veta.ask` on stdin, one `veta.answer` on stdout, a timeout |
| `http` | a local or remote service | the same two objects over HTTP POST; the key from `api_key_env` |
| `launcher` | an LLM through a harness | the host's launch layer is given a prompt built from the point and the case, and returns text the adapter parses into the answer type |
| `library` | a Python object the host passes in when it embeds the module | an explicit `Engine(config, adapters={id: object})` — still no import by name |

The `launcher` adapter is a contract only: its implementation is the host's launch layer, which the host gives to
the module when it installs it.

**Availability is per call.** A remote model that times out is a deferral for that ask; a circuit-breaker
pauses it after consecutive failures and tries again after its pause; a first failure never marks it down for
the run.

### 5.3 The engine

The champion answers every ask; the rule is the champion until something beats it. Challengers run in shadow:
the local ones on every ask, the remote ones at the point's sampling rate and within the ask's and the
session's budget. A down, unconfigured or silent decider leaves the point where its rule puts it.

**An ask waits for its challengers, up to one limit.** `[shadow] time_s` (default 10, a positive number) bounds all of
them together:

- The champion is called first and is bounded by its own timeout only. The limit's clock starts after it; the
  challengers follow in declared order. A built-in decider is exempt: it always runs.
- A challenger whose turn comes after the limit is `skipped`, reason `shadow time limit`. It charges nothing and does
  not touch the circuit-breaker. This check comes after sampling and before the breaker and the budget.
- A challenger still running when the limit ends is cut off and `deferred`, with the same reason. It is a failure like
  a timeout: the call stays charged and the breaker counts it, so a hanging model is paused rather than taking the
  whole limit on every ask. A model's own shorter timeout is `timeout`, as before.
- A `library` object runs in the host's process and is not cut off; the limit only keeps the next one from starting.

**A session** is what the ask's `session` names: its counters are kept in `local`, so the budget holds for a host that
starts a new process for every ask. Without the field a session is the life of one `Engine`, and nothing is stored.

- **The store** is `<local>/sessions.json`, one canonical JSON object
  `{"<session>": {"calls": N, "tokens": N, "time": <seconds of the last charge>}}`, replaced atomically. An entry with no charge for
  seven days is dropped at the next write.
- **A charge is made under a lock**: the budget is checked and the call counted in one step, before the call starts, so
  parallel processes cannot both take the last call. Its tokens are added when it returns.
- **The lock** is the file `<local>/lock`, created exclusively, held only while a file is read and written and never
  during a call. One older than ten seconds is left by a crash and is taken over.

### 5.4 The journal

One JSON line per ask in the `local` store: `ask_id · point · artifact · subject · case_hash · state_hash · each
decider's answer and status · the answer used · the champion · the parameters version`. Outcome lines join by
`ask_id`. Two hashes answer two questions:

- **`case_hash` — what was judged**: the case as the ask carried it. The case itself is never stored; this hash ties a
  label to it (§6.3).
- **`state_hash` — what judged it**: the point's definition, its models' configuration and their parameters versions.
  Changing a threshold changes this one and leaves every case comparable.

## 6. The review cycle — how it learns

Learning is a cycle the developer controls: **accumulate → review → apply**.

1. **Accumulate.** Asks and outcomes append; nothing is retrained. An outcome may come at any time after its
   ask — a gate an hour later, a backtest a month later — and joins it by `ask_id`. An ask that never gets an
   outcome teaches nothing: it stays in the journal unlabelled and counts only for coverage, cost and
   availability, never for accuracy or promotion.
2. **Review** — `veta review [<point>]`: join the journal with its outcomes; keep only externally labelled
   outcomes (`owner`, `gate`, `verifier`) for promotion; split a holdout; fit the learnable models; score every
   decider on the holdout — accuracy or error for numbers, calibration (Brier), coverage, cost, availability — and
   test each change against the champion (§6.2).
3. **Apply, by the point's policy.**
   - `auto` — a challenger the test of §6.2 finds better than the champion is **verified** before it applies: the **holdout gate always**, and for a point with `stakes = "high"` also a
     **second opinion from another model family** on the change and its numbers (D-ORCH-AUTO-VERIFY (c),
     ADR 0001/D06). Applied, it leaves one short notice: *point, old → new, the numbers*.
   - `propose` — the default and the only policy of a hand-written point: a proposal with an id is written; the
     developer accepts it by id.
4. **Remind.** A host asks `veta status`; a point whose material has grown past its threshold since its last review,
   **or** that has an undecided proposal, yields one line with the command to run. How the host shows it is the host's.
   The command comes with the review cycle, which it points to.

Every applied change is a new **parameters version** in the store its scope names; the previous one is kept,
and `veta rollback <point>` restores it.

**A verifier** is how a host turns its own checks into labels: a gate's verdict, a test run, a backtest of a
numeric hypothesis on data the answer did not see. It writes `veta.outcome` lines with `source = "verifier"`;
the host decides which verifiers it trusts, in its configuration.

### 6.1 The labeller — outcomes the caller never sent

A caller often answers its own question and moves on without sending the outcome. Those asks are not lost: the
module lists them, and something outside it finds their outcomes later.

- **`veta pending [<point>]`** prints one `veta.pending` line per unlabelled ask: in the
  journal's order; `artifact` and `subject` are left out when the ask had none, and an unknown point is a `veta.error`:

  ```json
  {"schema": "veta.pending", "ask_id": "a-7f3c2e", "point": "report.is_defect", "artifact": "forge:PR-41",
   "subject": "finding:9c1e", "answer": "yes", "case_hash": "sha256:ab12…"}
  ```

- **A labeller** is any program or session outside the module — a utility, a scheduled script, an agent session —
  that reads the pending list, looks each ask up through its `artifact` (a gate's log, the git history, a backtest
  on data the answer did not see) and writes `veta.outcome` lines with its `source` and its `labeller` name.
  The module never searches by itself: it does not know where a host keeps its results.
- **A label counts by its source.** A deterministic check the configuration trusts writes `verifier` and can
  promote; an agent session that infers a label writes `delegate` — evidence in the review report, never a
  promoter (§6, [spec](spec.md) R9.1) — until the owner confirms it as `owner`.
- **Late and repeated outcomes.** An outcome joins its ask whenever it comes; of several from one source the newest
  counts. Between sources:
  - **`owner` always wins**, over a gate and a trusted verifier too: it is how a wrong check is corrected. The review
    lists every trusted label an owner's one overrode.
  - **`verifier` (trusted) and `gate` are equals.** When they disagree the ask is *disputed*: the review leaves it out
    and lists it, until an `owner` label settles it.
  - **`outcome:<rule>`** ([records](records.md) §5), then **`delegate`**, are evidence below them and never promote; so
    is a verifier the configuration does not trust.
- An ask with neither an `artifact` nor a stored case can be labelled only by its caller.

### 6.2 The test — when a change beats the champion

A change is judged on the paired answers of the champion and the change on the same holdout cases — the temporal
holdout of [records](records.md) §9, one case per artifact, subject and point (an ask without an artifact is its own case). Findings of one change are still not
fully independent of each other; counting them apart is accepted for the material it gives. Two versions that answer
alike on every case propose nothing. The test replaces a margin and a minimum count; cost and availability are
still scored beside it (step 2), and the report gives them with the test.

- **A refit of the champion is a challenger** (D-DM-REFIT-TEST (a)). A new parameters version of the same decider
  — a rebuilt index, refitted weights, updated posteriors — takes the same test against the version it would
  replace, under `auto` and `propose` alike; it is never kept on its holdout score alone. An applied version stands
  until the next review; nothing applied is tested again after the fact.

- **A closed point — a challenger against the champion: the exact McNemar test** (D-DM-PROMOTE-TEST (a)). `b` is
  the count of cases only the challenger answered right, `c` of those only the champion did; the two-sided binomial
  test of `b` among `b + c` at one half. The challenger is better when `b > c` and `p < 0.05`. Several challengers
  in one review are corrected by Holm's method over their p-values. The fewest cases that can pass are six, all for
  the challenger (`p = 0.031`); at ten, nine to one passes and eight to two does not (`p = 0.11`). This is how two
  classifiers are compared on shared data ([Dietterich, 1998](https://doi.org/10.1162/089976698300017197)).
- **A numeric point — a paired bootstrap of the error** (D-DM-NUMERIC-TEST (a)). The cases are resampled with
  replacement, and each resample gives the mean of `|challenger − observed| − |champion − observed|`; the
  challenger is better when the 95% interval of that mean lies below zero. The seed and the count of resamples are
  in the report, so the interval reproduces.
- **A threshold of the same decider — always a proposal, even on an `auto` point** (D-DM-THRESHOLD-TEST (a)).
  Only the cases between the two thresholds change their answer. The proposal gives precision and recall at the
  old and the new threshold, each change with its 95% paired bootstrap interval, and the developer chooses: which
  of the two matters more is a judgement about the point, not a statistic. The proposal closes with one line naming
  the alternative the developer may take instead: the point declares the measure it favours and a floor for the
  other, and `auto` then applies a threshold whose interval for that measure lies above zero while the other stays
  above its floor, once there is material to ground the choice.
- **Calibration guards an automatic change** (D-DM-CALIBRATION-GUARD (a)). For a decider that gives a probability,
  the report gives the paired bootstrap of the Brier score difference, challenger minus champion, with its 95%
  interval. When the whole interval lies above zero — the challenger's probabilities are worse — `auto` does not
  apply the change and writes a proposal instead, naming the calibration. The guard never makes a challenger
  better: the test above alone does.
- **When an `auto` point is tested.** Only when its material has passed its threshold (step 4): a holdout tested
  again at every review until it passes would in time pass by chance.

### 6.3 Where cases live — at the artifact, in the host's tracker

A labelled case is one past decision: the point, what the deciders saw (the case, or its hash), the answer used, and
the label with its source. Cases are the module's most valuable material, and the easiest to duplicate. **A case is
recorded once, where the work it judged is tracked — at its artifact in the host's task tracker — and nowhere else.**
The repository holds no case.

- **The carrier is the host's tracker, reached through the host.** The module writes and reads records through a
  host-supplied *record store* with two operations — `write(artifact, record)` and `list(point)` — and knows
  nothing of the tracker behind it. The host implements it over whatever it tracks work in: a local backlog's detail
  file, an issue comment on a forge, a tracker's comment. A new tracker needs a new host adapter, not a module change.
- **Three record kinds**, each one JSON object with a `schema` key, rendered for people beside it and never parsed back
  from the rendering ([records](records.md)):
  - `veta.decision` — the trace, at ask time, when the point's policy records it; its shape is owned by
    [records](records.md) §2 (the case itself only where the host's privacy rule allows it);
  - `veta.outcome` — the label: `ask_id`, `point`, `artifact`, `subject`, `label`, `source`, the labeller,
    `case_hash`;
  - `veta.case` — a case the owner adds or corrects by hand: the same fields, `source = "owner"`.
- **Written once, superseded, never edited.** A later label for the same ask is a new record; which one
  counts is §6.1's, and the replaced ones are counted. An edited or deleted record drops out at the
  next harvest, and the harvest reports how many records it lost since the last one.
- **A checksum per record** — `sha256:` and the first 16 hex digits over the record without its checksum, as canonical JSON ([`schemas/README.md`](../schemas/README.md)). It catches a hand edit, not a forgery; it is checked on the raw object, so a field a
  newer writer adds still verifies. A record whose checksum fails, or that sits at another artifact than the one it
  names, is listed and never taken.
- **Trust comes from the artifact, not from a list.** A label counts only from an author the host says may write the
  artifact (the host knows its tracker's permissions); anyone else's record is evidence, listed, never a label.
- **The case hash ties a label to what was judged.** When any field of the case changes after the label, the harvest marks the case *changed* and keeps it out of promotion until it is relabelled.
- **Harvest rebuilds, whole.** `veta harvest [<point>]` lists every record through the record store, verifies it, joins
  outcomes to decisions by `ask_id`, and writes the case cache in `local` atomically — no cursor, no incremental merge,
  and it is the only writer of the cache. A failed read keeps the previous cache.
- **The repository holds aggregates and a set hash.** A parameters version in `accepted` records the hash of the case
  set it was built and tested on — SHA-256 over the canonical case rows sorted by id, so order does not move it and any
  content does — with its counts and test results. A promotion binds that hash; a version is reproduced by harvesting
  the same set again and comparing hashes. The run ledger (one row per measured run) holds aggregates only.
- **Privacy.** A case's text stays where the task's text already is; the cache in `local` is never committed; the
  committed hash links nothing a reader can open without access to the tracker.

*Rejected:* committing the case set beside its parameters version (the earlier layout) — it duplicates the tracker's
text into the repository's history, makes private task text public with the repository, and gives two places to
correct a label; a separate case database — a second source of truth beside the tracker; editing a record in place —
an edit loses the history a review needs.

## 7. Grounds for the load-bearing choices

**A separable module with a JSON contract.** A module that imports its host cannot leave it, and a second host is
already in sight. *Rejected:* a package inside a host's tools folder — it would grow the host's imports and the
host's layout into it.

**A closed set of adapters, no import by name.** Any model in any language is reached through `process` or `http`;
a Python object only when the host passes it explicitly. *Rejected:* plugin loading by a `module:function`
string — plain code is preferred over import tricks, and it ties the module to the host's environment.

**Rules as data.** A rule is the point's floor and must hold where nothing else runs, including a bare interpreter.
*Rejected:* rules as host callbacks.

**A test instead of a margin.** A margin and a minimum count were two numbers nobody could ground, and on tens of
labelled cases a margin lets a chance win through. The exact McNemar test sets its own minimum from the counts.
*Rejected:* a margin on top of the test — on small holdouts it adds nothing and is one more number to tune; the
Wilcoxon signed-rank test for a numeric point — a second procedure, and it compares the median error rather than
the mean; a threshold applied automatically by a declared measure — the choice between precision and recall stays
the developer's until there is material for it; the proposal names that option every time. A refit takes the same test
as any challenger: on tens of cases its gain is as likely noise. *Rejected:* keeping a refit on its holdout score
alone. Calibration guards and does not decide: *rejected:* the Brier test as a second condition to win — two tests
make a real gain harder to show and keep new models in shadow longer; Brier in the report only — a worse
calibration would apply under `auto` unseen, while `stakes` and the closeness to the threshold read the
probabilities; DeLong's test of AUROC — it compares the ranking over every threshold, while a closed point answers
at one, whose change is already a proposal, and a rule or an LLM decider gives no score to rank.

**Several deciders, ordered by cost, the rule always present; learning in a reviewed cycle; raw material local,
parameters upward; the journal stores a hash** — ADR 0001 D03, D05, D06.

## 8. Decisions taken

| Code | The owner's answer | Where |
|---|---|---|
| **D-A83-DECIDERS** | (b) every decider kind, the kNN deciders built first | ADR 0001/D05 |
| **D-A83-LEARN** | (b) a policy per point; a cycle, not a step | ADR 0001/D06 |
| **D-ORCH-STORE** | (a) the levels — raw material local, parameters upward by scope | ADR 0001/D03 |
| **D-ORCH-AUTO-VERIFY** | (c) the holdout gate always, a second opinion from another model family for high stakes | ADR 0001/D06 |
| the module is separable, with a standard request and response, configured stores and its own registry of models | the owner's direction | ADR 0001/D01 |
| **D-DM-TWIN** | (b) two implementations, Python and node, one contract and one conformance corpus — first answered (a), reversed: a host that runs from npm has no Python | ADR 0001/D01, [README](../README.md) |
| **D-DM-PROMOTE-TEST** | (a) the exact McNemar test, `p < 0.05`, one case per artifact (and subject, D-VETA-ASKID), Holm's correction over several challengers; no margin, no minimum count | §6.2; ADR 0001/D07 |
| **D-DM-NUMERIC-TEST** | (a) a paired bootstrap of the error, the 95% interval below zero, the seed in the report | §6.2; ADR 0001/D07 |
| **D-DM-REFIT-TEST** | (a) a new parameters version of the champion is a challenger and takes the same test, under `auto` and `propose` | §6.2; ADR 0001/D07 |
| **D-DM-CALIBRATION-GUARD** | (a) a paired bootstrap of the Brier difference; an interval wholly above zero turns an `auto` change into a proposal | §6.2; ADR 0001/D07 |
| **D-VETA-CASES** | (b), refined by the owner: no case is committed; a case or a decision used for learning is recorded at its artifact in the host's task tracker, reached through the host's adapter; the repository holds aggregates and the case-set hash | §6.3 |
| **D-VETA-LEVELS** | the levels are `local` and `accepted` (English names, replacing the earlier Greek ones) | §4 |
| **D-VETA-FIRSTRELEASE** | (a) the first release has no review cycle; hosts take the module from the repository's `main` branch, with no registry publication for now | §10 |
| **D-VETA-STATEHASH** | (a) `case_hash` ties a label to its case; `state_hash` names the point, models and parameters that answered | §5.4, §6.3; ADR 0001/D09 |
| **D-VETA-LABELRANK** | (a) `owner` always wins; a dispute is only between a trusted `verifier` and a `gate`; a `gate` promotes | §6.1; ADR 0001/D10 |
| **D-VETA-STATUS** | (a) `veta status` comes with the review cycle; it reminds of grown material or of an undecided proposal | §6 |
| **D-VETA-ASKID** | (a) one `ask_id` is one ask, a repeated one is refused; an optional `subject`, and a case is an artifact with its subject | §3.1, §6.2; ADR 0001/D09 |
| **D-VETA-READS** | (a) a decider receives only the fields the point declares | §5.1; ADR 0001/D11 |
| **D-VETA-SESSION** | (a) the ask may name its session, whose counters are kept in `local` | §5.3; ADR 0001/D12 |
| **D-VETA-SHADOW** | (a) an ask waits for its challengers, up to one limit for all of them | §5.3; ADR 0001/D12 |
| **D-VETA-LABELTYPE** | (a) a label that does not fit its point's answer type is refused when the ask is in the journal | §3.3; ADR 0001/D10 |
| **D-DM-THRESHOLD-TEST** | (a) a threshold change is always a proposal with precision and recall and their intervals; the proposal names option (b) — a declared measure applied by `auto` — each time a person reviews it | §6.2; ADR 0001/D07 |

## 9. Open

**Before the first review cycle is built:**

- **Where the first material comes from.** Only a harvest writes the case cache, and it needs the host's record store;
  the journal holds no case. What a host without one gathers can compare the deciders that already answered, and
  cannot fit a new one.
- **The first review has no split.** The temporal holdout starts at the last applied parameters version, and at first
  there is none.
- **Repeated testing.** Waiting for new material slows the growth of false promotions and does not stop it. Simulated
  for two equal deciders that differ on 20% of cases, tested after every 40 labels on all labels so far: about 1% are promoted by the first test, 7% by the tenth, 9% by the twentieth.
- **Remote challengers gather evidence slowly.** A challenger right on 80% of the disagreements needs about 23 of them
  for 80% power; with disagreement on 20% of cases and a sampling rate of 0.1 that is about 1,150 labelled asks.
- **Whether a published record may carry the case.** §6.3 allows it where the host's privacy rule does;
  [records](records.md) §2 never does, and its shape has no field for it.
- **Labels depend on the champion's answer.** Where a host drops what the champion rejected, no outcome ever comes,
  and the champion's misses stay unseen.
- **The test for `probability` and `ranking` points**, and how a case counts when a decider deferred on it.
- **One random generator for both implementations**: without it the same seed gives two bootstrap intervals.
- **What a hand-written point is.** It takes only `propose`, while the example of §5.1 declares `auto`.
- **Where the configuration names** a point's material threshold and the verifiers the host trusts.

## 10. Not built yet

The behaviour that is built, all the first release needs, is pinned in [`schemas/README.md`](../schemas/README.md).
Designed and not built:

- **after the first release:** the review cycle with `veta review`, `status` and `rollback` (§6, §6.2), the `accepted`,
  `models` and `shipped` stores (§4), the harvest and the record store (§6.3), the source `outcome:<rule>` (§3.3), the bundle ([ADR 0001](adr/0001-the-decision-module.md), D04),
  the kinds `embedding`, `knn-embedding`, `linear` and `probabilistic` (§5.2), the rule kind `order` (§5.1), and
  everything in [records](records.md).
