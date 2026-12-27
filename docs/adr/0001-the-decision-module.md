# 0001 — The decision module: its contract, its material and how it learns

- **Status:** Accepted for D01–D12 (D-VETA-DOCS-ACCEPT (a)). Each choice was accepted under the codes, or in the origin
  block, that its block names.
- **Origin:** D01–D07 restate blocks of akmon's ADR 0034 (its D20 gives veta the ownership); D08–D12 record choices
  accepted in this repository.
- **Design:** [design](../design.md) · [records](../records.md) · **Specification:** [spec](../spec.md)

## Context

A host asks the same small question many times and answers it by a person, by a prompt written once, or by code that
never learns. The owner asked for one module that answers such questions for any host, knows its own models, keeps the
material each answer is learnt from, and learns only in a cycle the developer controls. It began inside akmon's design
and became a project of its own before anything was built. Decisions on supervision, traces and the retrospective are
in [records](../records.md) §12 and are not restated here.

## Decision blocks

### D01 — The module is separable and has its own contract

`Decision-ID: ADR-0001/D01` · restates ADR 0034/D13 as amended by its D20 · D-DM-TWIN (b)

veta lives in its own repository and imports nothing from a host. It speaks a standard request and response — an ask,
an answer, an outcome, an error, each JSON with a schema — is configured by one file the host passes, and reaches its
models through a registry and a closed set of adapters. A message's kind is two words and changes by addition only,
which replaces the version number of the origin block ([records](../records.md) §3, §12). It
has two implementations, Python and node, held to one contract and one conformance corpus and sharing one material; the
core of each needs nothing beyond its standard library. akmon is the first host, through its own adapter.

*Reason:* a module that imports its host cannot leave it, and a host that runs from npm has no Python.
*Rejected:* a package inside a host's tools; one implementation; loading a plugin by its name.

### D02 — The asked question is a decision point

`Decision-ID: ADR-0001/D02` · restates ADR 0034/D02

A decision point is a named closed question with the rule that holds when no other decider answers, a labelled set, a
gate and a policy. The module records what was asked, what answered and how it went: the material a decision is later
taken against, never an owner's decision itself.

### D03 — Raw material stays local; parameters go upward by scope

`Decision-ID: ADR-0001/D03` · restates ADR 0034/D04 with the names of its D20 · D-ORCH-STORE (a), D-VETA-LEVELS

Reads go strongest first: `local`, the project's `accepted`, the user's `accepted`, the shipped points. Raw material
— journals, outcomes, caches, proposals — is written only to `local`. Only the review cycle writes parameters upward, to
the level the point's scope names. Model artifacts stay local, named by hash in the parameters version that uses them.
The levels are roles: each host maps them to its own folders. `accepted` holds no case (D08), which narrows the origin
block, where it did.

### D04 — External use is a portable bundle, and an import is evidence

`Decision-ID: ADR-0001/D04` · restates ADR 0034/D05

The material exports as one bundle: rows, journal, provenance and the point registry they refer to. It reads outside
the project it came from. An import binds nothing and makes nothing eligible.

### D05 — A point has several deciders, ordered by cost, and the rule always holds

`Decision-ID: ADR-0001/D05` · restates ADR 0034/D10 · D-A83-DECIDERS (b)

A point accepts every decider kind, the nearest-neighbour ones built first. The champion answers every ask; the others
run in shadow, the local ones on every ask and the remote ones by the point's sampling rate within a budget, all
within the time limit of D12, and every skip is journalled. A remote failure is a deferral for that ask, never a
verdict for the run. When the champion does not answer, the rule does.

### D06 — The module learns in a review cycle, by a policy per point

`Decision-ID: ADR-0001/D06` · restates ADR 0034/D11 without its margin (D07) · D-A83-LEARN (b),
D-ORCH-AUTO-VERIFY (c), D-VETA-STATUS (a)

Asks, outcomes and evaluation rows accumulate; parameters and champions change only in a review cycle, never on an
ask. Only externally labelled outcomes promote. The policy is `auto`, which applies a change and tells the developer
in one short notice what changed and why, or `propose`, the default and the only policy of a hand-written point. Every
applied change is a restorable parameters version. An automatic change is verified by the point's stakes: the holdout
gate always, and for high stakes a second opinion from another model family, whose disagreement turns the change into
a proposal. The developer is reminded in one line when a point's material has grown past its threshold or a proposal
is undecided.

*Reason for the "or":* only a review writes a proposal, so a reminder that waits for one never calls for a review.

### D07 — A change is judged by a test on the holdout, not by a margin

`Decision-ID: ADR-0001/D07` · restates ADR 0034/D19 · D-DM-PROMOTE-TEST (a), D-DM-NUMERIC-TEST (a),
D-DM-THRESHOLD-TEST (a), D-DM-REFIT-TEST (a), D-DM-CALIBRATION-GUARD (a)

A change applies, or is proposed, only when a test on the paired answers of the champion and the change, over the same
temporal holdout cases, finds it better. What makes one case is D09's. A new parameters version of the champion is a
challenger and takes the same test; an applied version stands until the next review.

- **A closed point:** the exact McNemar test, `p < 0.05`, with Holm's correction over the challengers of one review
  ([Dietterich, 1998](https://doi.org/10.1162/089976698300017197)).
- **A numeric point:** a paired bootstrap of the error difference, its 95% interval below zero, the seed reported.
- **Versions that never disagree** propose nothing.
- **Calibration guards `auto`:** for a decider that gives a probability, a paired bootstrap of the Brier difference whose
  interval lies wholly above zero turns the change into a
  proposal.
- **A threshold change** is always proposed, never applied, with precision and recall and their intervals; the proposal
  names the option of a declared measure applied by `auto`.

Cost and availability are scored beside the test.

*Rejected:* a margin and a minimum count; a margin on top of the test; keeping a refit on its holdout score alone; the
Wilcoxon signed-rank test; the Brier test as a second condition to win; DeLong's test of AUROC; a threshold applied
automatically before there is material to ground the choice. The reasons are in [design](../design.md) §7.

### D08 — A case lives once, at its artifact in the host's tracker

`Decision-ID: ADR-0001/D08` · D-VETA-CASES (b), refined by the owner

A case or a decision used for learning is recorded at its artifact in the host's task tracker, reached through a record
store the host supplies. The repository holds no case, only aggregates and the hash of the case set a parameters version
was built and tested on. The cache in `local` is rebuilt whole by a harvest.

*Rejected:* committing the case set beside its parameters version, which duplicates private text into git and gives two
places to correct a label; a separate case database; editing a record in place.

### D09 — One `ask_id` is one ask, and a case is an artifact with its subject

`Decision-ID: ADR-0001/D09` · D-VETA-ASKID (a), D-VETA-STATEHASH (a)

An `ask_id` names one ask of one point, and a repeated one is refused. An ask may carry a `subject`, what was asked
about within its artifact; the artifact and the subject together make one independent case for the test of D07, and an
ask without an artifact is a case of its own. `case_hash` says what was judged and ties a label to it; `state_hash`
says what judged it: the point, its models and their parameters.

*Reason:* a label must find exactly one answer, and ten findings of one change must not count as one case.
*Cost accepted:* the journal is searched for the id on every ask, and findings of one change are still partly dependent.
*Rejected:* joining a label to the latest of several asks, which leaves the earlier answers unlabelled; renaming the
hashes, which would rewrite journals for a clearer name.

### D10 — The owner's label always wins; a gate and a trusted verifier are equals

`Decision-ID: ADR-0001/D10` · D-VETA-LABELRANK (a), D-DM-OUTCOME-SOURCE (a), D-VETA-LABELTYPE (a)

`owner`, `gate` and a `verifier` the configuration trusts may promote. An `owner` label overrides both others, and the
review lists what it overrode. A `gate` and a trusted `verifier` that disagree make the ask disputed: it is left out and
listed until an `owner` label settles it. An outcome inferred by a rule (`outcome:<rule>`), then `delegate`, rank below
and never promote. A label that does not fit its point's answer type is refused when its ask is in the journal; an
outcome of an unknown ask is accepted unchecked.

*Reason:* a wrong check must be correctable. *Rejected:* a dispute between any two trusted sources, which no one could
settle.

### D11 — A decider receives only what the point reads

`Decision-ID: ADR-0001/D11` · D-VETA-READS (a)

A point declares which of `text`, `features` and `facts` it reads; no decider, local or remote, receives another, nor
the ask's `artifact`, `subject` or `session`. A rule or a decider that needs an undeclared field is refused at load.

*Reason:* the declaration is what keeps a field from leaving the machine. *Rejected:* `reads` as a setting of the LLM
prompt alone.

### D12 — An ask's wait and a session's budget are bounded by the module

`Decision-ID: ADR-0001/D12` · D-VETA-SHADOW (a), D-VETA-SESSION (a)

An ask waits for its challengers, up to one time limit for all of them together; one cut off by it counts as a failure
for the circuit-breaker, one never started does not. An ask may name its session, whose counters are kept in `local`,
so the budget holds across processes; without a name a session is the life of one engine.

*Reason:* the first host runs its hooks as short processes, where a budget kept in memory never binds. *Rejected for
the first release:* running the challengers after the answer, which would store the case the journal deliberately
leaves out. *Rejected:* asking every host to keep one long process.

## Consequences

- A contract change that a reader could mistake is settled before hosts hold journals of their own: D09 and D11 land
  before the first release.
- The questions the review cycle still needs answered are in [design](../design.md) §9; none is decided here.
