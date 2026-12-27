"""The built wheel works outside the source tree: `pytest -m install`."""

import json
import re
import shutil
import subprocess
import sys

import pytest

from conftest import REPO


def readme_block(language):
    """The first fenced block of the language in the README's quick start, so the example cannot rot."""
    quick_start = (REPO / "README.md").read_text(encoding="utf-8").split("## Quick start")[1]
    return re.search(rf"```{language}\n(.*?)```", quick_start, re.S).group(1)


@pytest.mark.install
def test_installed_wheel_answers(tmp_path):
    source = tmp_path / "source"
    source.mkdir()
    for name in ("src", "schemas"):
        shutil.copytree(REPO / name, source / name, ignore=shutil.ignore_patterns("*.egg-info", "__pycache__"))
    for name in ("pyproject.toml", "README.md", "LICENSE"):
        shutil.copy(REPO / name, source / name)
    env = tmp_path / "env"
    subprocess.run(["uv", "venv", "-q", "--python", sys.executable, str(env)], check=True)
    subprocess.run(["uv", "pip", "install", "-q", "--python", str(env / "bin" / "python"), str(source)], check=True)
    shutil.rmtree(source)

    (tmp_path / "veta.toml").write_text(readme_block("toml"), encoding="utf-8")
    ask = {"schema": "veta.ask", "point": "report.is_defect", "case": {"features": {"severity": 4}}}
    run = subprocess.run(
        [str(env / "bin" / "veta"), "ask", "--config", "veta.toml"],
        input=json.dumps(ask), capture_output=True, text=True, cwd=tmp_path, check=True,
    )
    assert json.loads(run.stdout)["answer"] == "yes"

    code = readme_block("python") + "\nassert answer['answer'] == 'yes' and len(engine.pending()) == 1\n"
    subprocess.run([str(env / "bin" / "python"), "-c", code], cwd=tmp_path, check=True)


def test_every_schema_is_packaged():
    import tomllib

    tool = tomllib.loads((REPO / "pyproject.toml").read_text(encoding="utf-8"))["tool"]["setuptools"]
    assert tool["package-dir"]["veta.schemas"] == "schemas"
    assert "veta.schemas" in tool["packages"]
    # the packages are listed by hand: a new folder of the source must join them
    folders = {path.parent for path in (REPO / "src" / "veta").rglob("*.py")}
    names = {".".join(folder.relative_to(REPO / "src").parts) for folder in folders}
    assert names | {"veta.schemas"} == set(tool["packages"])
