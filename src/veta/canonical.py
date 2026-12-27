"""Canonical JSON per RFC 8785 (JCS) and content hashes (schemas/README.md, Conventions)."""

import hashlib
import math

_TWO_POW_53 = 2**53
_SHORT_ESCAPES = {
    '"': '\\"',
    "\\": "\\\\",
    "\b": "\\b",
    "\f": "\\f",
    "\n": "\\n",
    "\r": "\\r",
    "\t": "\\t",
}


def _number(value):
    if isinstance(value, int):
        if abs(value) > _TWO_POW_53:
            raise ValueError(f"integer beyond 2^53, not an IEEE-754 double: {value}")
        value = float(value)
    if not math.isfinite(value):
        raise ValueError(f"non-finite number: {value}")
    if value == 0:
        return "0"
    if value < 0:
        return "-" + _number(-value)
    # repr gives the shortest round-trip digits; regroup them per ES Number::toString.
    mantissa, _, exponent = repr(value).partition("e")
    exp = int(exponent) if exponent else 0
    int_part, _, frac = mantissa.partition(".")
    digit_string = int_part + frac
    first = next(i for i, c in enumerate(digit_string) if c != "0")
    digits = digit_string[first:].rstrip("0")
    # value == 0.digits * 10**n, with the fewest possible digits
    n = len(int_part) - first + exp
    k = len(digits)
    if k <= n <= 21:
        return digits + "0" * (n - k)
    if 0 < n <= 21:
        return digits[:n] + "." + digits[n:]
    if -6 < n <= 0:
        return "0." + "0" * -n + digits
    e = n - 1
    sign = "+" if e >= 0 else "-"
    if k == 1:
        return digits + "e" + sign + str(abs(e))
    return digits[0] + "." + digits[1:] + "e" + sign + str(abs(e))


def _string(value):
    parts = ['"']
    for ch in value:
        if ch in _SHORT_ESCAPES:
            parts.append(_SHORT_ESCAPES[ch])
        elif ord(ch) < 0x20:
            parts.append(f"\\u{ord(ch):04x}")
        else:
            parts.append(ch)
    parts.append('"')
    return "".join(parts)


def canonical_json(value):
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, str):
        return _string(value)
    if isinstance(value, (int, float)):
        return _number(value)
    if isinstance(value, dict):
        keys = sorted(value, key=lambda key: key.encode("utf-16-be"))
        return "{" + ",".join(_string(key) + ":" + canonical_json(value[key]) for key in keys) + "}"
    if isinstance(value, list):
        return "[" + ",".join(canonical_json(item) for item in value) + "]"
    raise ValueError(f"not a JSON value: {value!r}")


def content_hash(value):
    digest = hashlib.sha256(canonical_json(value).encode("utf-8")).hexdigest()
    return "sha256:" + digest[:16]