"""The lock of the local store: `<local>/lock`, held only while a store is read and written."""

import os
import secrets
import time
from contextlib import contextmanager
from pathlib import Path

from .contract import VetaError, error

RETRY_S = 0.01
STALE_S = 10
WAIT_S = 15


def _remove_stale(path):
    """A lock this old is a crash's."""
    try:
        if time.time() - path.stat().st_mtime > STALE_S:
            path.unlink()
    except FileNotFoundError:
        pass


def _acquire(path, token):
    path.parent.mkdir(parents=True, exist_ok=True)
    deadline = time.monotonic() + WAIT_S
    while True:
        try:
            descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o666)
        except FileExistsError:
            _remove_stale(path)
        else:
            with os.fdopen(descriptor, "w", encoding="ascii") as handle:
                handle.write(token)
            return
        if time.monotonic() >= deadline:
            raise VetaError(error(f"cannot lock {path}"))
        time.sleep(RETRY_S)


def _release(path, token):
    """Remove the file only while it is still ours: a stale lock may have been taken over."""
    try:
        if path.read_bytes() == token.encode("ascii"):
            path.unlink()
    except OSError:
        pass  # left behind, it goes stale


@contextmanager
def locked(local):
    """Hold the lock of the store folder `local`."""
    path = Path(local) / "lock"
    token = secrets.token_hex(16)
    _acquire(path, token)
    try:
        yield
    finally:
        _release(path, token)
