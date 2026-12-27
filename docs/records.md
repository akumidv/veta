# Decision records: the decision kept where it was made, and learnt from again

> Part of the [decision module](design.md) · extends its §3 (the contract) and §6 (the review cycle, the
> labeller) · decisions: [ADR 0001](adr/0001-the-decision-module.md), D01, D03, D06, D08.
> **Stage: design, decided.** No specification of the records yet; the decisions are §12.

## 1. The problem

The requirement, condensed: *every stage that decides something — accepting a work item, reviewing a change,
any other — records its decision with the means of the platform where the decision is made. Later, from the
history of decisions and what came of them, a reverse analysis says where we were wrong and why, where we were
right on the merits and where we only guessed, and turns that into the material to learn from. This works on
finished work too: closed items, reviewed changes and how their authors resolved the review.*

Four demands follow:

- **The record lives at the artifact**, not only in the module's local journal: anyone with access to the
  artifact can re-read it, and a lost or foreign checkout loses no recorded
  decision and no label; the shadow answers, kept only in the local journal, are lost with it.
- **Supervision is part of the decision**: a decider proposes, a supervisor (a person now, an agent later)
  confirms or overrides before the decision is applied, and both answers stay on record.
- **The record survives a change of the decision logic**: it names points by meaning and version, never by a
  host's local codes that a redesign renumbers.
- **The analysis can be redone**: by a later model, a later reviewer, on the same records.

## 2. The trace

A **trace** is one decision moment written where the decision is made: a comment on a work item in a tracker,
a review comment on a change request in a forge, a line in a local file where no platform exists (a session
prompt). Its record is a `veta.decision`. It is written through the host's record store ([design](design.md) §6.3);
the module owns its format, its formatter and its
parser, so every host reads every other host's traces the same way.

A trace has two parts, the way a knowledge note carries machine metadata beside its prose:

- **the human part**, rendered from the machine part by the module's formatter — short, in the host's words,
  readable without the machine part;
- **the machine part**, one JSON object in a fenced block closing the comment, `"schema": "veta.decision"`. The
  parser reads only this block; the human part may be reworded by a later formatter without changing a fact.
  The block sits inside the platform's collapsed section — a `<details>` block in a markdown forge, an expand
  macro in a tracker — so a reader sees the human part first; the parser finds the block by its `schema`,
  whatever wraps it.

```json
{
  "schema": "veta.decision",
  "point_set": {"name": "intake", "version": "2.1"},
  "stage": "intake", "round": 1, "mode": "live",
  "artifact": "tracker:ITEM-41",
  "points": [
    {"point": "intake.decided", "version": "1.0", "subject": null,
     "ask_id": "a-7f3c2e", "case_hash": "sha256:ab12…",
     "answer": "yes", "confidence": 0.91, "answered_by": {"model": "decider:flash", "params": "v3"},
     "supervisor": {"kind": "person", "answer": "no", "reason": "the choice of model is still open"},
     "applied": "no"},
    {"point": "intake.repo_match", "version": "1.0", "subject": "pricing-service",
     "ask_id": "a-90bd14", "case_hash": "sha256:77e0…",
     "answer": "yes", "confidence": 0.84, "answered_by": {"model": "decider:flash", "params": "v3"},
     "supervisor": null, "applied": "yes"}
  ],
  "verdict": {"value": "needs-person", "by": "supervisor"}
}
```

- **Points by meaning, never by a host's codes.** A host's decision logic may number its steps (a tree's node
  `C4`); the trace names the point (`intake.decided`). The formatter may show the host's label; the parser never
  depends on it.
- **Each entry carries its own `ask_id` and `case_hash`**: a trace gathers several asks, and one `ask_id` is one ask of
  one point ([design](design.md) §3.1), so a label finds its answer.
- **`subject`** names what a per-candidate point was asked about, by a key that survives the next round: a
  repository's name, a review finding's fingerprint (the hash of its file, its anchor and its normalised text) —
  never its number, since a review numbers its findings anew each round; the number shown to readers is
  `subject_label`. `null` for a point asked once per artifact.
- **`point_set`** is the host's set of points and its version (the decision logic as a whole); **`version`** is
  the point's own (§3). **`verdict`** is the stage's decision as a whole and who settled it.
- **`confidence`** is written only when the host passes a switch that allows it for that platform: an internal
  tracker may show it, a forge others read may not. The review never needs a published confidence — it re-asks (§6).
- **`mode`**: `live` (the decision was applied) or `replay` (written afterwards for an item decided before traces
  existed, §8).
- **`shadow: true`** on a point observed, not applied: its decider answered, the host applied its incumbent (a rule,
  a person), and `applied` is what was applied. The retrospective scores a shadow point's `answer` against the
  outcome, never its `applied`, so a decision the decider did not make is never charged to it.
- **`answered_by`** names what actually answered. When the decider was unavailable and the point's rule answered
  for it, `answered_by` is the rule and `fallback` says which decider was down and why
  (`"decider:flash unavailable: timeout"`), so an outage is never read as the model's error (§6, cause
  `unavailable`).
- **What is published.** The case text never: only its hash. The formatter applies the host's masking to the
  supervisor's reason before it is written — the host passes the patterns; secrets, tokens, e-mail addresses and home
  paths are the usual ones. No person's name is in the machine part: the platform shows who wrote the comment,
  and `kind` is enough to rank the label.
- **One trace per artifact, stage and round, written once.** What was decided at the time is never edited. A
  later supervision or correction is its own record beside it (§4); a new round (a second review of the same
  change) writes a new trace, so the history of rounds stays readable.

## 3. Versions and migration

A point carries a version `major.minor`; the set of points carries its own.

- **Minor** — the wording, the criteria or the threshold changed, the question did not: labels of every minor of
  one major are comparable and join the same material.
- **Major** — the question's meaning changed: a label of an older major does not count for the new one. The point
  may declare a **migration** — old id and value → new id and value — and only migrated labels carry over; the
  rest stay in the older major's history, still read by the retrospective.
- **A renamed or split point** is a major change of the set, declared the same way.

A trace is parsed against the versions it names, so a host's redesign never breaks the reading of old traces.

**Record names and their change.** A record's kind is two words: whose it is and what it is. A record every
deciding host shares carries the module's name — `veta.decision`, `veta.supervision`, `veta.retrospective`,
`veta.outcome`, `veta.artifact` — and the host that wrote it is the `stage` field; a host's own record carries
the host's name (`intake.<what>`). The prefix is one constant. A kind has no number: it changes by addition only —
a reader ignores a field it does not know, a field whose meaning changes takes a new name, and a change no reader
could follow is a new kind. Point versions keep their numbers: they are compared, major against major, never
converted.

**Compatibility across implementations.** The record shapes are the contract, published as JSON Schema files with
round-trip fixtures. Another implementation in another codebase keeps its own module name and still learns from
the same artifacts: when its records carry these kinds and fields under its own prefix, a converter swaps the
prefix and nothing else.

## 4. Supervision

The decider proposes; before the decision is applied a **supervisor** verifies it: agrees, or changes the answer
and gives a short reason.

- The trace keeps **both answers** — the decider's and the supervisor's — and the `applied` one. The short reason
  goes in the trace; the full reasoning stays local, in `local`.
- A person's answer is an `owner` label. An **agent supervisor** — a later, automatic one, asked only where the
  point's policy says (a low confidence, a high stake) — writes `delegate`: evidence, never a promoter, until a
  person confirms it ([design](design.md) §6.1).
- A disagreement between decider and supervisor is the most valuable case the module can get: the retrospective
  lists it first.
- No supervisor took part: `supervisor` is `null`, and the decision teaches only through its outcome (§5).
- **A late supervision** — after the decision was applied, or on a finished item — is a **supervision record**
  (`veta.supervision`, the same two-part shape) beside the trace, joined by `ask_id`: per point the
  supervisor's kind, answer and short reason. The trace stays as written; a supervision record from a stronger
  source replaces a weaker one in the material, never in the artifact ([design](design.md) §6.1).

## 5. Outcomes

**An outcome** is what came of the decision, read later from the artifacts by a host labeller
([design](design.md) §6.1): a review finding fixed, disputed or ignored and how the author resolved the thread; a
work item closed with a merged change, closed without one, reopened, returned with a question. The host declares,
per point, which outcome rules it trusts:

- a check that tests the answer itself (a test run, a backtest) is a `verifier` and may promote;
- **an inference from what happened later** (closed without a change ⇒ it was not implementation work) is a new
  source, `outcome:<rule>`: kept apart, measured on its own, never a promoter — an outcome is not proof that the
  decision was right or wrong.

## 6. The retrospective — right on the merits, lucky, or wrong

`veta retro [<point>]` joins traces, supervisions and outcomes, and lists every decision with a known outcome to be
classed:

| Class | When |
|---|---|
| **justified** | the answer matches the outcome, its confidence is far from the threshold, it holds when the question is reworded, and the reason the point gave matches the reason of the outcome |
| **lucky** | the answer matches, but the confidence sat near the threshold, or a rewording flips it, or the outcome happened for another reason |
| **wrong**, with a cause | `state` — the text lacked what was needed; `question` — the question or its criteria misled; `threshold` — the cut-off was off; `model` — the decider failed on a good text; `unavailable` — the decider was down and the rule answered for it (`fallback` in the trace); `outcome-noise` — the outcome says nothing about the decision |

The industry measures the same three things: closeness to the threshold and calibration; consistency of answers
over reworded inputs (self-consistency, Wang et al., 2022); and "right for the wrong reasons" as its own class of
error (Ross, Hughes and Doshi-Velez, 2017). Rewording costs extra asks, spent only in the retrospective.

Each cause points at its repair: `question` → the wording, `threshold` → calibration, `state` → what the host
puts in the case, `model` → another decider, `unavailable` → the route's availability, not the point.

**The retrospective is itself a record.** The procedure is the host's: an agent drafts the class and cause,
reading the artifact, the change and its review; a person confirms. Its conclusion is a separate **retro record**
(`veta.retrospective`, same two-part shape) on the artifact: the gist of what went wrong or right *for that
version* of the point and the decider, and who analysed it (a person, or a model and its version). A later model
may analyse again: it adds its own retro record and reads the earlier ones as input, never overwriting them. The
full analysis stays local; the published gist is enough to analyse again when the local copy is gone.

## 7. Harvest — the case cache rebuilt from the artifacts

`veta harvest [<point>]` reads traces, supervision records, retro records and outcomes from the artifacts and rebuilds
the case cache in `local`, whole; deleted, it is rebuilt. The rules of the harvest are [design](design.md) §6.3's. The
journal and the outcomes lines in `local` are written by asks and outcomes, never by a harvest.

- **The module knows no platform.** The module provides the `veta.artifact` line kind, the trace parser and the
  join. The `list` operation of the host's record store returns the comments and outcome facts of the artifacts with
  traces as `veta.artifact` lines; the module parses the traces and joins them. The record store, and the runs of the
  harvest, are the host's.
- **The case text stays the host's** (no host code in the module). A harvested label
  carries the `case_hash`; the host rebuilds the case for that point, and a case whose rebuilt hash differs is
  kept out of promotion and listed.
- **The text as of the decision.** Where the platform keeps an artifact's history, the host rebuilds the state at
  the decision moment; without it, the current text is used and the case is marked `final-text` (§8).

## 8. Replay on finished work

Items decided before traces existed — closed work items, changes reviewed long ago — are learnt from by
**replay**: the current deciders answer on the artifact's state as of the decision moment, the outcome is read as
for a live trace, and the trace is written with `mode: replay`. The procedure is the host's; the record is the
module's.

- **Leakage.** A closed item's final text often carries the solution written in during the work; a decider that
  reads it "predicts" what it was told. The state is rebuilt as of the moment work started, from the platform's
  history; a case with only the final text is marked `final-text` and never calibrates a threshold.
- **No new state is set on a finished item**: a replay writes its trace (and the supervisor's labels and the retro
  record, when given) and nothing else.

## 9. The material — filters

Every labelled case carries in its metadata: the source (`owner`, `verifier`, `gate`, `outcome:<rule>`, `delegate`), the
mode (`live`, `replay`), `final-text` when it applies, the point's version, the stage, the labeller, the time it
was labelled, and whether it is newer than the point's last applied parameters version.

- **Promotion and thresholds use only `owner`, trusted `verifier` and `gate` labels**, ranked by
  [design](design.md) §6.1, on cases that are not `final-text`.
- **A temporal holdout**: fitted on decisions before the last applied parameters version, scored on the ones
  after — the date of the last training is the split, not a filter on the side.
- **One case per artifact, subject and point in the holdout**, the latest labelled: several asks about one thing are
  not independent cases, and counted apart they make a test of a change too sure ([design](design.md) §6.2).
- **Retraining is proposed** when the new labelled cases since the last review pass the point's threshold, or the
  error on them rises ([design](design.md) §6, step 4).

## 10. The record kinds — summary

| Record | Written by | Rebuildable |
|---|---|---|
| trace — `veta.decision` (decision, supervision, short reason) | the host, once, at the decision | — it is the source |
| supervision record (a late supervision) | the host, for the supervisor | — |
| outcome facts | nobody; read from the platform's own state | — |
| retro record (the gist per version) | the retrospective, confirmed by a person | — |
| full reasoning, full analysis (`local`, local, richer) | the host, the retrospective | no |
| journal, outcomes (`local`) | the module, on an ask and an outcome | no |
| case cache (`local`) | `veta harvest` | yes |
| parameters versions, aggregates, the case-set hash (`accepted`) | the review cycle | by harvesting the same set |

**Many hosts, one shape.** The module serves its first host and any later one the same way:

- **A point is known by its set and its id** (`point_set.name` + `point`), so two hosts' points of one name never mix in
  a harvest or a shared material.
- **Publishing is the host's switch**, per point and per platform, in its configuration: off, the trace stays
  local; on, it goes to the artifact. A host that adopts the module starts with it off.
- **Each host reads and writes with its own credentials** on its own platforms; the module holds none.
- **Material leaves a host only masked**: cases exported in a bundle carry the text, the label, the labeller's kind and the
  date — no session, no author, nothing a masking check refuses.

## 11. Grounds for the load-bearing choices

**The record at the artifact.** It is the only place every developer reaches, and the outcome lives beside it.
*Rejected:* a shared database of decisions — a new service to run and a second copy that drifts from the artifact.

**A JSON block closing a readable comment.** Readers keep a comment they can read; the parser keeps facts that a
reworded prose cannot change; the platform's collapsed section keeps the block out of a reader's way.
*Rejected:* parseable prose lines — every wording change becomes a format change; hidden markup — not every
platform keeps it; an open block — every review comment ends in a screen of JSON.

**A subject by a stable key.** A review renumbers its findings each round, and the outcome of a finding arrives in
the next one; only a key built from the finding itself joins them. *Rejected:* the round's number with a mapping
kept by the reader.

**A shadow point and a fallback said in the trace.** The retrospective charges a decision to the decider that made
it; an applied rule's answer, or an outage, charged to the model would teach it from what it never said.

**Points by meaning and version.** A host's codes are renumbered by a redesign; meaning and version let a label
cross minor changes and stop at a major one. *Rejected:* host codes with a mapping table kept by each host.

**Inferred outcomes kept apart.** An outcome tells what happened, not whether the decision was right; mixing it
with a person's labels would teach the threshold from noise.

**Record kinds in two words, no number.** A name that says whose a record is and what it is reads without a table,
and a module prefix leaves the host in a field, so a new host needs no new parser. Growing by addition is how
long-lived message formats stay readable (the field rules of Protocol Buffers; CloudEvents gives a breaking change
a new `type`). *Rejected:* a version number in the kind — every converter must map numbers; the host's name as the
prefix of a shared record — the harvest and the converter would have to know every host. Fields are named by what
they mean (`answered_by`, `applied`, `reason`, `artifact`, `point_set`, `verdict`), one name across ask, answer
and record.

## 12. Decisions taken

| Code | The owner's answer | Where |
|---|---|---|
| **D-DM-RETRO-CLASS** | (a) *lucky* by three tests: confidence in the lowest fifth, a flip under any of 3 rewordings, a reason mismatch judged by a person | §6 |
| **D-DM-REPLAY-TEXT** | (a) a replay reads the state at the start of work from the platform's history; without it the case is `final-text` and never calibrates | §7, §8 |
| **D-DM-OUTCOME-SOURCE** | (a) `outcome:<rule>` ranks below `verifier` and above `delegate`, and never promotes | §5, §9 |
| **D-DM-TRACE-EDIT** | (b) a late supervision is a separate supervision record; the trace is never edited | §2, §4 |

**Also decided by the owner:** points by meaning with versions and a JSON block, formatted for people (§2, §3); the
retrospective as its own record beside the trace, re-analysable by a later model (§6); inferred outcomes apart from
a person's labels (§5, §9); supervision before apply, both answers on record, the short reason published and the
full one local, an agent supervisor later (§4). Added after review, accepted by the owner: a shadow point and a
fallback in the trace, and the cause `unavailable` (§2, §6); a subject by a key stable across rounds (§2); the
block in a collapsed section (§2, §11); what is published and what is masked (§2); compatibility across
implementations by schema files and fixtures, a converter swapping the module prefix (§3); many hosts — points by
set and id, publishing off until a host turns it on, masked shared material (§10); record kinds in two words — the
module's name for a shared record, the host's for its own — changed by addition only, no number; fields named by
meaning, one name across ask, answer and record (§3, §11; the module's contract, [design](design.md) §3).
