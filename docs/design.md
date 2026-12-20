# The decision module (veta): a separable module

> The module's design · specification [spec.md](spec.md) · records [records.md](records.md) · decisions: ADR 0001
> (to be written) — D01 (a separable module with its own contract), D02 (the decision point), D03 (the levels of
> the material), D04 (the bundle), D05 (several deciders, the rule always holds), D06 (the review cycle and its
> policy), D07 (a change is judged by a test, not a margin).
> Decisions recorded at the artifact where they are made, supervision, the retrospective and replay on finished
> work: [records](records.md).
>
> This file describes the module as it stands. How it is laid out and kept apart from its hosts is in the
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
  "case": {
    "text": "The loop reads the file twice when the cache is cold …",
    "features": {"severity": 3, "lines_touched": 12},
    "facts": {"channel": "ci", "reporter": "linter-bot"}
  },
  "budget": {"calls": 2, "tokens": 20000},
  "want": {"explain": true}
}
```

- `ask_id` is the host's; it is the join key for the outcome. Absent, the module makes one and returns it.
- `case` is what the deciders see: `text` for the lexical, embedding and LLM deciders, `features` (numbers)
  for linear, probabilistic, neural and mathematical models, `facts` (flat strings) for rules. A point
  declares which of the three it reads; the others are ignored, not refused.
- `budget` caps the remote challengers of this ask; the session's budget is the host's config (§4).
- `artifact` (optional) is the host's pointer to where the case and its result can be found later — a commit, a
  session and its turn, a pull request, a backtest's data window. The journal keeps it (a pointer, not the
  case), so a labeller can find the outcome when the caller never sends one (§6.1).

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
  ask), `skipped` (budget, sampling, circuit open) — so a score is never built on a hidden sample.

### 3.3 Outcome

```json
{"schema": "veta.outcome", "ask_id": "a-7f3c2e", "label": "yes", "source": "gate"}
```

`source` is who labelled it: `owner`, `gate`, `verifier` (an external check the host trusts — a test run,
a backtest, a statistical test), or `delegate` (evidence, never a promoter). A numeric point's outcome
carries the observed `value`; the review scores the answer against it. An optional `labeller` names the
program or session that found a late label (§6.1).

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

[budget]                                  # per session, for remote challengers
calls = 20
tokens = 200000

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
reads    = ["text", "facts"]
rule     = {kind = "threshold", fact = "severity", at_least = 3, then = "yes", else = "no"}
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

### 5.4 The journal

One JSON line per ask in the `local` store: `ask_id · point · state_hash · each decider's answer and status · the
answer used · the champion · the parameters version`. The case itself is never stored — its hash is the join key
to the case record at the artifact (§6.3). Outcome
lines join by `ask_id`.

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
4. **Remind.** A host asks `veta status`; a point whose material has grown past its threshold with an
   undecided proposal yields one line. How the host shows it is the host's.

Every applied change is a new **parameters version** in the store its scope names; the previous one is kept,
and `veta rollback <point>` restores it.

**A verifier** is how a host turns its own checks into labels: a gate's verdict, a test run, a backtest of a
numeric hypothesis on data the answer did not see. It writes `veta.outcome` lines with `source = "verifier"`;
the host decides which verifiers it trusts, in its configuration.

### 6.1 The labeller — outcomes the caller never sent

A caller often answers its own question and moves on without sending the outcome. Those asks are not lost: the
module lists them, and something outside it finds their outcomes later.

- **`veta pending [<point>]`** prints one `veta.pending` line per unlabelled ask: `ask_id`, `point`, `artifact`,
  the answer used and the state hash.
- **A labeller** is any program or session outside the module — a utility, a scheduled script, an agent session —
  that reads the pending list, looks each ask up through its `artifact` (a gate's log, the git history, a backtest
  on data the answer did not see) and writes `veta.outcome` lines with its `source` and its `labeller` name.
  The module never searches by itself: it does not know where a host keeps its results.
- **A label counts by its source.** A deterministic check the configuration trusts writes `verifier` and can
  promote; an agent session that infers a label writes `delegate` — evidence in the review report, never a
  promoter (§6, [spec](spec.md) R9.1) — until the owner confirms it as `owner`.
- **Late and repeated outcomes.** An outcome joins its ask whenever it comes. A second one for the same ask from
  a stronger source replaces the weaker (`owner` > `verifier` > `gate` > `delegate`); two trusted sources that
  disagree mark the ask *disputed*, and the review leaves it out and lists it.
- An ask with neither a `artifact` nor a stored case can be labelled only by its caller.

### 6.2 The test — when a change beats the champion

A change is judged on the paired answers of the champion and the change on the same holdout cases — the temporal
holdout of [records](records.md) §9, one case per artifact and point. Two versions that answer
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

A labelled case is one past decision: the point, what the deciders saw (the state, or its hash), the answer used, and
the label with its source. Cases are the module's most valuable material, and the easiest to duplicate. **A case is
recorded once, where the work it judged is tracked — at its artifact in the host's task tracker — and nowhere else.**
The repository holds no case.

- **The carrier is the host's tracker, reached through the host.** The module writes and reads records through a
  host-supplied *record store* with two operations — `write(artifact, record)` and `list(point, since)` — and knows
  nothing of the tracker behind it. The host implements it over whatever it tracks work in: a local backlog's detail
  file, an issue comment on a forge, a tracker's comment. A new tracker needs a new host adapter, not a module change.
- **Three record kinds**, each one JSON object with a `schema` key, rendered for people beside it and never parsed back
  from the rendering ([records](records.md)):
  - `veta.decision` — at ask time, when the point's policy records it: `ask_id`, `point`, `artifact`, the answer
    used, `state_hash` (and the state itself only where the host's privacy rule allows it);
  - `veta.outcome` — the label: `ask_id`, `point`, `artifact`, `label`, `source`, the labeller, `state_hash`;
  - `veta.case` — a case the owner adds or corrects by hand: the same fields, `source = "owner"`.
- **Written once, superseded, never edited.** A later label for the same ask is a new record; the newest from the
  strongest trusted source wins (§6.1), and the replaced ones are counted. An edited or deleted record drops out at the
  next harvest, and the harvest reports how many records it lost since the last one.
- **A checksum per record** — `sha256:` and the first 16 hex digits over the record without its checksum, as
  sorted-key compact UTF-8 JSON. It catches a hand edit, not a forgery; it is checked on the raw object, so a field a
  newer writer adds still verifies. A record whose checksum fails, or that sits at another artifact than the one it
  names, is listed and never taken.
- **Trust comes from the artifact, not from a list.** A label counts only from an author the host says may write the
  artifact (the host knows its tracker's permissions); anyone else's record is evidence, listed, never a label.
- **The state hash ties a label to what was judged.** When the artifact's fields the decider saw change after the
  label, the harvest marks the case *changed* and keeps it out of promotion until it is relabelled.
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
| **D-DM-PROMOTE-TEST** | (a) the exact McNemar test, `p < 0.05`, one case per artifact, Holm's correction over several challengers; no margin, no minimum count | §6.2; ADR 0001/D07 |
| **D-DM-NUMERIC-TEST** | (a) a paired bootstrap of the error, the 95% interval below zero, the seed in the report | §6.2; ADR 0001/D07 |
| **D-DM-REFIT-TEST** | (a) a new parameters version of the champion is a challenger and takes the same test, under `auto` and `propose` | §6.2; ADR 0001/D07 |
| **D-DM-CALIBRATION-GUARD** | (a) a paired bootstrap of the Brier difference; an interval wholly above zero turns an `auto` change into a proposal | §6.2; ADR 0001/D07 |
| **D-VETA-CASES** | (b), refined by the owner: no case is committed; a case or a decision used for learning is recorded at its artifact in the host's task tracker, reached through the host's adapter; the repository holds aggregates and the case-set hash | §6.3 |
| **D-VETA-LEVELS** | the levels are `local` and `accepted` (English names, replacing the earlier Greek ones) | §4 |
| **D-DM-THRESHOLD-TEST** | (a) a threshold change is always a proposal with precision and recall and their intervals; the proposal names option (b) — a declared measure applied by `auto` — each time a person reviews it | §6.2; ADR 0001/D07 |

## 9. Open

Restated decisions: ADR 0001 (to be written). 
