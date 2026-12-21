#!/usr/bin/env python3
"""The conformance runner: python3 conformance/run.py --cli "<veta command>" [path].

A dev tool, not part of the core; the scenario format is shared by both
implementations and described in conformance/README.md.
"""

import argparse
import json
import shlex
import subprocess
import sys
import tempfile
import tomllib
from pathlib import Path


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


def run_scenario(path, cli_argv):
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
            stdin = step.get("stdin", [])
            proc = subprocess.run(
                cli_argv + [step["command"], "--config", str(config_path)],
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
                out = [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]
            except ValueError as exc:
                failures.append(f"step {n}: stdout is not JSON lines: {exc}")
                continue
            failures.extend(subset_match(step.get("expect", []), out, f"step {n} stdout"))
            if "expect_journal" in step:
                journal_path = local / "journal.jsonl"
                if not journal_path.exists():
                    failures.append(f"step {n}: no journal at {journal_path}")
                    continue
                lines = [
                    json.loads(line)
                    for line in journal_path.read_text(encoding="utf-8").splitlines()
                    if line.strip()
                ]
                failures.extend(
                    subset_match(step["expect_journal"], lines, f"step {n} journal")
                )
    return failures


def main(argv=None):
    parser = argparse.ArgumentParser(description="Run veta conformance scenarios.")
    parser.add_argument("--cli", required=True, help="the veta command, e.g. '.venv/bin/veta'")
    parser.add_argument("path", nargs="?", default=str(Path(__file__).resolve().parent))
    args = parser.parse_args(argv)
    cli_argv = shlex.split(args.cli)
    if Path(cli_argv[0]).exists():
        cli_argv[0] = str(Path(cli_argv[0]).resolve())
    target = Path(args.path)
    scenarios = sorted(target.rglob("*.toml")) if target.is_dir() else [target]
    if not scenarios:
        print(f"no scenarios under {target}")
        return 1
    failed = 0
    for scenario in scenarios:
        failures = run_scenario(scenario, cli_argv)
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