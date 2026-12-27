"""The command line: one JSON object per stdin line, one response line per request."""

import argparse
import sys

from .canonical import canonical_json
from .contract import VetaError, error, parse_json
from .engine import Engine


def _pending(engine, point):
    try:
        lines = engine.pending(point)
    except VetaError as exc:
        print(canonical_json(exc.message))
        return 2
    for line in lines:
        print(canonical_json(line))
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(prog="veta")
    sub = parser.add_subparsers(dest="command", required=True)
    for name in ("ask", "outcome"):
        command = sub.add_parser(name)
        command.add_argument("--config", required=True)
    pending = sub.add_parser("pending")
    pending.add_argument("point", nargs="?")
    pending.add_argument("--config", required=True)
    args = parser.parse_args(argv)

    try:
        engine = Engine(args.config)
    except VetaError as exc:
        print(canonical_json(exc.message))
        return 2

    if args.command == "pending":
        return _pending(engine, args.point)

    refused = False
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            message = parse_json(line)
            if args.command == "ask":
                print(canonical_json(engine.ask(message)))
            else:
                engine.outcome(message)
        except VetaError as exc:
            refused = True
            print(canonical_json(exc.message))
        except ValueError as exc:
            refused = True
            print(canonical_json(error(f"invalid JSON: {exc}")))
    return 2 if refused else 0


if __name__ == "__main__":
    sys.exit(main())