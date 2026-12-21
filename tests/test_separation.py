"""R14.1 — the module imports nothing from a host."""

import ast
import sys

from conftest import REPO


def test_no_host_import():
    allowed = set(sys.stdlib_module_names) | {"veta"}
    for path in sorted((REPO / "src" / "veta").rglob("*.py")):
        source = path.read_text(encoding="utf-8")
        assert "akmon" not in source.lower(), path
        tree = ast.parse(source, filename=str(path))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    root = alias.name.split(".")[0]
                    assert root in allowed, f"{path}: import {alias.name}"
            elif isinstance(node, ast.ImportFrom):
                if node.level == 0:
                    root = (node.module or "").split(".")[0]
                    assert root in allowed, f"{path}: from {node.module} import ..."