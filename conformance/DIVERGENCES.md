# Divergences

Where the node twin cannot reproduce the Python implementation bit-for-bit, the difference is recorded
here instead of being silently smoothed over: what differs, why the runtime forces it, and what catches
it. The source of truth for behaviour is `src/veta/` plus `schemas/README.md` and `conformance/README.md`.

## 1. Integer literals beyond ±2^53 in fields that are never hashed

- **Python** parses any integer literal exactly (`json.loads` → `int`) and refuses it only when canonical
  JSON touches the value (`case_hash`, an outcome line). A huge integer in a field that is never hashed —
  `budget.calls`, say — is accepted: the ask answers, exit 0.
- **node** refuses any integer literal beyond ±2^53 at the JSON boundary (`JSON.parse` with a reviver and
  `context.source`): `veta.error`, exit 2, wherever the literal sits.
- **Why:** a JS number is a double; letting the literal through would round it silently, and the reviver is
  the only place the literal is still visible. Refusing at the boundary is the decision in task 02.
- **Caught by:** `r1/big-integer.toml` pins the shared case (`case.features` → both refuse, exit 2, no
  journal line). The `budget.calls` difference has no shared scenario — the behaviours differ; it was
  verified by hand on both CLIs.
- **Proposal:** Python could refuse at parse too (a `parse_int` hook with the same range check), making the
  boundary uniform. That changes Python behaviour beyond the fixes named in task 02, so it awaits the
  orchestrator's decision.

## 2. A TOML float where an integer is required (`k = 5.0`)

- **Python:** `tomllib` returns a `float` for `5.0`; the model check `isinstance(k, int)` fails and the
  configuration is refused at load.
- **node:** TOML numbers become JS numbers; `5.0 === 5` and the literal's integer-ness is lost, so the
  configuration loads.
- **Why:** the parser's contract is that `parseToml(text)` deep-equals tomllib's result after JSON
  round-trip (`vectors/toml/`), which cannot carry int/float provenance. Tagging integers would change the
  shared fixture format.
- **Caught by:** nothing in the corpus — the behaviours differ; verified by hand on both CLIs.
- **Proposal:** if the strictness matters, `js/toml.mjs` could track which value paths came from float
  literals (or return `BigInt` for integers), and the config check could consult that. It changes the
  parser's output shape, so it awaits a decision.