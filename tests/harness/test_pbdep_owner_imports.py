"""The guarded runner may import only its declared, byte-verified Beacon owners."""

import hashlib
import importlib.util
from pathlib import Path
from types import ModuleType

import pytest

ENTRY = Path(__file__).resolve().parents[2] / "scripts/qualification/pbdep/tests/checks.py"


@pytest.fixture
def runner():
    spec = importlib.util.spec_from_file_location("beacon_qualification_runner", ENTRY)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def pins(runner, root):
    paths = [root / rel for rel in runner._OWNER_SOURCE_RELATIVE]
    raw = b"loaded = True\n"
    digest = hashlib.sha256(raw).hexdigest()
    for path in paths:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(raw)
    return [(str(path), digest) for path in paths]


def test_owner_importer_uses_only_the_named_source_bytes(runner, tmp_path):
    bound = pins(runner, tmp_path)
    importer = runner._PinnedOwnerImporter(bound)
    name = "scripts.qualification.pbdep.discovery"
    spec = importer.find_spec(name)
    assert spec.origin == bound[0][0]
    assert importer.find_spec("scripts").submodule_search_locations == []
    assert importer.find_spec("json") is None
    with pytest.raises(ModuleNotFoundError):
        importer.find_spec("scripts.qualification.pbdep.unlisted")

    owner = importlib.util.module_from_spec(spec)
    importer.exec_module(owner)
    assert owner.loaded is True
    Path(spec.origin).write_bytes(b"loaded = False\n")
    with pytest.raises(runner.RunnerBoundaryError, match="changed before import"):
        importer.exec_module(owner)
    assert owner.loaded is True


def test_owner_importer_refuses_a_cached_package(runner, tmp_path, monkeypatch):
    bound = pins(runner, tmp_path)
    monkeypatch.setitem(runner.sys.modules, "scripts", ModuleType("scripts"))
    with pytest.raises(runner.RunnerBoundaryError, match="fresh owner"):
        runner._PinnedOwnerImporter(bound)
