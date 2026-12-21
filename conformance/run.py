#!/usr/bin/env python3
"""The conformance runner:

    python3 conformance/run.py --cli "<veta command>" [path]
    python3 conformance/run.py --twin "<cli A>" "<cli B>" [path]

A dev tool, not part of the core; the scenario format is shared by both
implementations and described in conformance/README.md. In twin mode every
scenario runs under both commands and their stores must agree line by line
after masking time, cost and generated ask_ids; steps tagged cli = "A" | "B"
route to one command in one shared store instead.
"""

import argparse
import json
import re
import shlex
import subprocess
import sys
import tempfile
import tomllib
from pathlib import Path

GENERATED_ASK_ID = re.compile(r"a-[0-9a-f]{12}")
STORES = ("journal.jsonl", "outcomes.jsonl")


def subset_match(expected, actual, path):
    """Compare only the keys the expectation names, recursively."""
    if isinstance(expected, dict):
        if not isinstance(actual, dict):
            return [f"{path}: expected an object, got {actual!r}"]
        failures = []
        for key, value in expected.items():
            if key not in actual:
                failures.append(f"{path}: missing '{key}'")
            else:
                failures.extend(subset_match(value, actual[key], f"{path}.{key}"))
        return failures
    if isinstance(expected, list):
        if not isinstance(actual, list):
            return [f"{path}: expected an array, got {actual!r}"]
        if len(actual) != len(expected):
            return [f"{path}: expected {len(expected)} elements, got {len(actual)}"]
        failures = []
        for i, (e, a) in enumerate(zip(expected, actual)):
            failures.extend(subset_match(e, a, f"{path}[{i}]"))
        return failures
    if isinstance(expected, bool) != isinstance(actual, bool) or expected != actual:
        return [f"{path}: expected {expected!r}, got {actual!r}"]
    return []


def mask(value):
    """Hide what may differ between runs: time, cost, generated ask_ids."""
    if isinstance(value, dict):
        return {k: ("<masked>" if k in ("time", "cost") else mask(v)) for k, v in value.items()}
    if isinstance(value, list):
        return [mask(v) for v in value]
    if isinstance(value, str) and GENERATED_ASK_ID.fullmatch(value):
        return "<ask_id>"
    return value


def read_store(path):
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text(encoding="utf-8").split("\n") if line.strip()]


def run_scenario(path, cli_argv, route=None):
    """Run one scenario; route maps a step number to its own command (twin mode)."""
    data = tomllib.loads(path.read_text(encoding="utf-8"))
    failures = []
    with tempfile.TemporaryDirectory(prefix="veta-conf-") as tmp:
        root = Path(tmp)
        conf = root / "conf"
        conf.mkdir()
        config_path = conf / "config.toml"
        config_path.write_text(data["config"], encoding="utf-8")
        for rel, content in data.get("files", {}).items():
            file_path = conf / rel
            file_path.parent.mkdir(parents=True, exist_ok=True)
            file_path.write_text(content, encoding="utf-8")
        elsewhere = root / "elsewhere"
        elsewhere.mkdir()

        config_data = tomllib.loads(data["config"])
        local = Path(config_data.get("stores", {}).get("local", ".")).expanduser()
        if not local.is_absolute():
            local = conf / local

        for n, step in enumerate(data.get("step", []), 1):
            argv = (route or {}).get(n, cli_argv)
            stdin = step.get("stdin", [])
            proc = subprocess.run(
                argv + [step["command"], "--config", str(config_path)],
                input="".join(line + "\n" for line in stdin),
                capture_output=True,
                text=True,
                cwd=elsewhere,
            )
            expected_exit = step.get("exit", 0)
            if proc.returncode != expected_exit:
                failures.append(
                    f"step {n}: exit {proc.returncode}, expected {expected_exit}; stderr: {proc.stderr.strip()}"
                )
            try:
                out = [json.loads(line) for line in proc.stdout.split("\n") if line.strip()]
            except ValueError as exc:
                failures.append(f"step {n}: stdout is not JSON lines: {exc}")
                continue
            failures.extend(subset_match(step.get("expect", []), out, f"step {n} stdout"))
            if "expect_journal" in step:
                journal_path = local / "journal.jsonl"
                if not journal_path.exists():
                    failures.append(f"step {n}: no journal at {journal_path}")
                    continue
                failures.extend(
                    subset_match(step["expect_journal"], read_store(journal_path), f"step {n} journal")
                )
        snapshot = {name: read_store(local / name) for name in STORES}
    return failures, snapshot


def resolve_cli(command):
    argv = shlex.split(command)
    # Steps run from a different cwd: relative path tokens (the executable, or a
    # script argument like "js/cli.mjs") must resolve against the caller's cwd.
    return [
        str(Path(token).resolve()) if ("/" in token or token.startswith(".")) and Path(token).exists() else token
        for token in argv
    ]


def twin_check(scenario, argv_a, argv_b):
    data = tomllib.loads(scenario.read_text(encoding="utf-8"))
    steps = data.get("step", [])
    if any("cli" in step for step in steps):
        route = {
            n: (argv_a if step.get("cli", "A") == "A" else argv_b)
            for n, step in enumerate(steps, 1)
        }
        failures, snapshot = run_scenario(scenario, argv_a, route)
        # One material: the same point must hash to the same state under both CLIs.
        states = {}
        for line in snapshot["journal.jsonl"]:
            states.setdefault(line["point"], set()).add(line["state_hash"])
        for point, hashes in states.items():
            if len(hashes) > 1:
                failures.append(f"state_hash of '{point}' differs between the twins: {sorted(hashes)}")
        return failures
    failures_a, snap_a = run_scenario(scenario, argv_a)
    failures_b, snap_b = run_scenario(scenario, argv_b)
    failures = [f"A: {f}" for f in failures_a] + [f"B: {f}" for f in failures_b]
    if not failures:
        for name in STORES:
            a = [mask(row) for row in snap_a[name]]
            b = [mask(row) for row in snap_b[name]]
            if len(a) != len(b):
                failures.append(f"{name}: {len(a)} lines under A, {len(b)} under B")
                continue
            for i, (ra, rb) in enumerate(zip(a, b), 1):
                if ra != rb:
                    failures.append(
                        f"{name} line {i} differs:\n"
                        f"    A: {json.dumps(ra, sort_keys=True)}\n"
                        f"    B: {json.dumps(rb, sort_keys=True)}"
                    )
    return failures


def main(argv=None):
    parser = argparse.ArgumentParser(description="Run veta conformance scenarios.")
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--cli", help="the veta command, e.g. '.venv/bin/veta'")
    group.add_argument("--twin", nargs=2, metavar=("A", "B"), help="both commands; their stores must agree")
    parser.add_argument("path", nargs="?", default=str(Path(__file__).resolve().parent))
    args = parser.parse_args(argv)
    target = Path(args.path)
    if target.is_dir():
        scenarios = [
            p for p in sorted(target.rglob("*.toml")) if "vectors" not in p.relative_to(target).parts
        ]
    else:
        scenarios = [target]
    if not scenarios:
        print(f"no scenarios under {target}")
        return 1
    argv_a = resolve_cli(args.cli if args.cli else args.twin[0])
    argv_b = resolve_cli(args.twin[1]) if args.twin else None
    failed = 0
    for scenario in scenarios:
        if argv_b is None:
            failures, _ = run_scenario(scenario, argv_a)
        else:
            failures = twin_check(scenario, argv_a, argv_b)
        name = scenario.relative_to(target) if target.is_dir() else scenario.name
        if failures:
            failed += 1
            print(f"FAIL {name}")
            for failure in failures:
                print(f"  {failure}")
        else:
            print(f"PASS {name}")
    print(f"{len(scenarios)} scenarios: {len(scenarios) - failed} passed, {failed} failed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())