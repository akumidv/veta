# veta

veta is a decision module. A host program asks it the same small question many times — which route serves a work
item, is this review finding real, does this numeric hypothesis hold on new data — and veta answers, keeps what was
asked and answered, and learns from the labelled outcomes the host sends back. It learns only in a review cycle the
developer controls, and a point's rule always answers where nothing else can.

akmon is its first host.

## The contract in brief

Every message is one JSON object whose `schema` field names its kind in two words, whose it is and what it is. The
prefix, `veta`, is one constant.

| Kind | Direction | What it carries |
|---|---|---|
| `veta.ask` | host → veta | a point, a case (`text`, `features`, `facts`), a budget, an optional pointer to the artifact |
| `veta.answer` | veta → host | the answer, its confidence, who answered, the rule's answer, every decider's status |
| `veta.outcome` | host → veta | the label (or the observed value) for an earlier ask, and who labelled it |
| `veta.pending` | veta → host | an ask that has no outcome yet, for a labeller to look up |
| `veta.error` | veta → host | the condition that refused a message, with the value |

A kind changes by addition only: a reader ignores a field it does not know and refuses a kind it does not know. A
decider's failure is not an error: the rule answers and the decider is listed as deferred. JSON Schemas for every kind
ship in `schemas/`, and the command line and the library API validate against them.

The host passes one configuration file; veta reads nothing else of its own accord. Models of many kinds — rules,
nearest-neighbour indices, linear and probabilistic models, neural networks, LLMs through a harness, decision models
behind an API, any program that speaks the contract — are reached through a closed set of adapters (`builtin`,
`process`, `http`, `launcher`, `library`), never by importing host code.

Details: [the design](docs/design.md), [the decision records](docs/records.md), [the specification](docs/spec.md).

## Separation rules

veta lives apart from every host, and these rules keep it so:

- **One-way dependency.** Neither implementation imports anything from a host; a test fails if one does. A host
  reaches veta only through its public API or its command line.
- **The host's things come in through configuration** — the store paths, the launch layer, the verifiers. Nothing in
  veta names a host or a harness.
- **Its documents live here.** The design, the records and the specification are in `docs/`; a host's own record keeps
  only how that host uses veta.

## Two implementations, Python and node

A host that runs from npm has no Python, and the module must answer and learn there too. So there are two
implementations, one contract, one conformance corpus:

- **One contract, one behavioural spec.** Both read the same schemas and pass the same `conformance/` scenarios
  through their command lines; a divergence the runtime forces is recorded beside the scenarios.
- **One material.** Both read and write the same stores in the same formats — journal, outcomes, parameters
  versions, caches — so a project can switch implementation, or run both, without losing what was learnt.
- **The built-in kinds exist in both** (rule, lexical kNN, linear, probabilistic, mathematical, the review cycle);
  their cores need nothing beyond the standard library or node's built-in modules.
- **Models with their own runtime are language-neutral.** An embedding model, a trained network, an LLM, a
  decision model behind an API are reached through the `process`, `http` or `launcher` adapter, the same in both;
  only the `library` adapter is per language.
- **Each piece lands in both implementations together**, with its conformance scenarios.

## Layout

The layout the repository grows into; today both slices exist — `schemas/`, `src/veta/`, `js/`, `tests/`,
`conformance/` — beside `docs/`.

```
veta/
  README.md
  pyproject.toml               # the Python package; its core needs only the standard library;
                               #   adapters with heavy dependencies are extras
  package.json                 # the node package; its core needs only node's built-in modules
  schemas/                     # ask, answer, outcome, error, config, point — JSON Schema, shared by both
  src/veta/                    # Python: engine, registry, adapters, journal, review, stores, cli
  js/                          # node: the same parts, the twin
  tests/                       # the Python suite, runnable alone; js/*.test.mjs the node suite
  conformance/                 # the one behavioural spec: scenarios both command lines must pass
  docs/design.md               # the module's design
  docs/records.md              # decision records: traces, supervision, retrospective, harvest
  docs/spec.md                 # the requirements, each with its test
  docs/adr/                    # accepted decisions, one record per topic
```

## Documents

- [docs/design.md](docs/design.md) — what the module is, the contract, configuration, points and models, the review
  cycle, the test that judges a change.
- [docs/records.md](docs/records.md) — the decision kept where it was made: record kinds and format, the formatter
  and parser, versions, supervision, the retrospective, harvest, the evidence rules.
- [docs/adr/](docs/adr/0001-the-decision-module.md) — the accepted decisions with their reasons.
- [docs/spec.md](docs/spec.md) — the requirements, in `R<n>` and GIVEN / WHEN / THEN form.

## Install

veta is not in a package registry; take it from the repository's `main` branch. Neither package has dependencies.

```
pip install "veta @ git+https://github.com/akumidv/veta@main"     # Python 3.12 or newer
npm install github:akumidv/veta#main                              # node 22 or newer
```

`main` moves; pin a commit in place of `main` where a build must reproduce.

## Quick start

One configuration file, here `veta.toml`; its paths are relative to its own folder:

```toml
schema = "veta.config"

[stores]
local = ".local/veta"          # the journal and the outcomes; keep it out of git

[point."report.is_defect"]
question = "Is this report a real defect?"
answer = {type = "choice", values = ["yes", "no"]}
reads = ["features"]
rule = {kind = "threshold", feature = "severity", at_least = 3, then = "yes", else = "no"}
```

Ask, list what has no label yet, and send the label. The commands are the same in both packages:

```
echo '{"schema": "veta.ask", "ask_id": "a-1", "point": "report.is_defect", "case": {"features": {"severity": 4}}}' \
  | veta ask --config veta.toml
veta pending --config veta.toml
echo '{"schema": "veta.outcome", "ask_id": "a-1", "label": "yes", "source": "owner"}' \
  | veta outcome --config veta.toml
```

The answer is `"yes"`, from the rule. From code, in Python and in node (where `ask` is asynchronous):

```python
from veta import Engine

engine = Engine("veta.toml")
answer = engine.ask({"schema": "veta.ask", "point": "report.is_defect", "case": {"features": {"severity": 4}}})
engine.outcome({"schema": "veta.outcome", "ask_id": answer["ask_id"], "label": "yes", "source": "owner"})
```

```js
import { Engine } from "veta";

const engine = new Engine("veta.toml");
const answer = await engine.ask({ schema: "veta.ask", point: "report.is_defect", case: { features: { severity: 4 } } });
engine.outcome({ schema: "veta.outcome", ask_id: answer.ask_id, label: "yes", source: "owner" });
```

The public API is `Engine` (`ask`, `outcome`, `pending`), `VetaError` and `PREFIX`. Models, budgets and every message
shape are in [schemas/README.md](schemas/README.md). The review cycle, which learns from the labels, is not built yet:
until then the labels accumulate, and a point's champion changes only by editing the configuration.

## License

Apache-2.0. See [LICENSE](LICENSE).
