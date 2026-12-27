"""The message contract: the prefix, the error kind, JSON at the boundary."""

import json

PREFIX = "veta"

KNOWN_KINDS = {
    f"{PREFIX}.ask",
    f"{PREFIX}.answer",
    f"{PREFIX}.outcome",
    f"{PREFIX}.error",
    f"{PREFIX}.journal",
    f"{PREFIX}.pending",
}


class VetaError(Exception):
    """A refused message; .message is the veta.error dict the CLI would print."""

    def __init__(self, message):
        self.message = message
        super().__init__(message["error"])


def error(text, ask_id=None):
    message = {"schema": f"{PREFIX}.error", "error": text}
    if ask_id is not None:
        message["ask_id"] = ask_id
    return message


def kind_error(schema, expected, ask_id=None):
    if schema in KNOWN_KINDS:
        return error(f"expected {expected}, got {schema}", ask_id)
    return error(f"unknown kind: {schema}", ask_id)


def parse_json(line):
    def refuse(token):
        raise ValueError(f"non-finite number: {token}")

    def parse_int(token):
        value = int(token)
        if abs(value) > 2**53:
            raise ValueError(f"integer beyond 2^53, not an IEEE-754 double: {token}")
        return value

    return json.loads(line, parse_constant=refuse, parse_int=parse_int)