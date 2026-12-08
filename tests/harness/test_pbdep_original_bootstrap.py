"""The original-case supervisor accepts only a complete guarded bootstrap signal."""

import os
import subprocess
import sys
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch

import pytest

ROOT = Path(__file__).resolve().parents[2]
PROBE = r"""
import os
import sys
import subprocess
import time
sys.path.insert(0, sys.argv[1])
from scripts.qualification.pbdep.original_case import _await_bootstrap

def case():
    return subprocess.Popen(
        [sys.executable, "-I", "-S", "-B", "-c",
         "import sys; sys.stderr.write('pinned source or runtime bytes drifted')"],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )

read_fd, write_fd = os.pipe2(os.O_CLOEXEC)
try:
    mode = sys.argv[2]
    if mode == "success":
        os.write(write_fd, b"1")
        os.close(write_fd)
        write_fd = None
        _await_bootstrap(read_fd, None, time.monotonic_ns() + 100_000_000)
    elif mode == "eof":
        os.close(write_fd)
        write_fd = None
        try:
            with case() as child:
                _await_bootstrap(read_fd, child, time.monotonic_ns() + 2_000_000_000)
        except RuntimeError as error:
            assert "bootstrap failed" in str(error)
            assert "pinned source or runtime bytes drifted" in str(error)
        else:
            raise AssertionError("EOF admitted a reader")
    elif mode == "timeout":
        try:
            _await_bootstrap(read_fd, None, time.monotonic_ns() + 1_000_000)
        except RuntimeError as error:
            assert "bootstrap timed out" in str(error)
        else:
            raise AssertionError("timeout admitted a reader")
    else:
        raise AssertionError(mode)
finally:
    os.close(read_fd)
    if write_fd is not None:
        os.close(write_fd)
"""

ADMISSION_PROBE = r"""
import sys
from contextlib import contextmanager
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from scripts.qualification.pbdep import runtime
import __main__

__main__.__file__ = str(Path(runtime.__file__).parent / "tests/checks.py")
__main__.OWNER_IMPORTS_READY = True
__main__.R = runtime
sys.argv = [__main__.__file__, "--original-d-fs01"]

@contextmanager
def refused_delivery():
    runtime.need(False, "schedule_peer")
    yield

__main__._take_original_case_delivery = refused_delivery
signals = []
run_original = runtime._d_fs01_child_entrypoints()[1]
try:
    run_original(lambda: signals.append("ready"))
except runtime.Stop as error:
    assert str(error) == "schedule_peer"
else:
    raise AssertionError("invalid delivery was admitted")
assert signals == []
"""


@pytest.mark.parametrize("mode", ["success", "eof", "timeout"])
def test_original_case_bootstrap_signal(mode):
    result = subprocess.run(
        [sys.executable, "-I", "-S", "-B", "-c", PROBE, str(ROOT), mode],
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=5,
        check=False,
    )
    assert result.returncode == 0, result.stderr


def test_original_case_session_refusal_precedes_ready_marker():
    result = subprocess.run(
        [sys.executable, "-I", "-S", "-B", "-c", ADMISSION_PROBE, str(ROOT)],
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=5,
        check=False,
    )
    assert result.returncode == 0, result.stderr


def test_migration_delivery_joins_each_phase_to_its_retained_writer(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT))
    # Other harness tests deliberately verify a fresh owner-package namespace.
    with patch.dict(sys.modules):
        from scripts.qualification.pbdep import runtime
        from scripts.qualification.pbdep.tests import checks

    with ExitStack() as owned:

        def pipe():
            reader, writer = os.pipe()
            owned.callback(os.close, reader)
            owned.callback(os.close, writer)
            return reader, writer

        def endpoint(fd):
            info = os.fstat(fd)
            return {"fd": fd, "pipe": [info.st_dev, info.st_ino]}

        readers, writers = zip(pipe(), pipe(), strict=True)
        profile = []
        operations = []
        prefix = "pbdep-b05-migration-"
        for i, phase in enumerate(("migration-positive", "migration-rewritten")):
            receipt_id = str(i) * 48
            profile.append([phase, receipt_id, *endpoint(writers[i])["pipe"]])
            operations.append(
                dict(
                    phase=phase,
                    receipt_id=receipt_id,
                    root=str(tmp_path / (prefix + "fixture")),
                    prefix=prefix,
                    **endpoint(readers[i]),
                )
            )
        flag = "--original-d04-migration01"
        bootstrap = endpoint(pipe()[1])
        spec = dict(
            case=flag,
            child=os.getpid(),
            parent=os.getppid(),
            operations=operations,
            setup_ready=endpoint(pipe()[1]),
            setup_ack=endpoint(pipe()[0]),
            bootstrap=bootstrap,
        )
        monkeypatch.setattr(checks, "R", runtime)
        monkeypatch.setattr(checks, "_BOUND_ROOTS", {"container": {"path": str(tmp_path)}})
        monkeypatch.setattr(
            sys,
            "argv",
            [
                str(checks.__file__),
                flag,
                "profile",
                str(bootstrap["fd"]),
                runtime.digest(runtime.encode(profile)),
            ],
        )
        assert checks._OriginalCaseDelivery(spec).case == flag
        # Both read endpoints are valid and distinct. Assigning them to the wrong
        # phases must be refused before the supervisor observes a ready signal.
        operations[0].update(endpoint(readers[1]))
        operations[1].update(endpoint(readers[0]))
        with pytest.raises(runtime.Stop, match=r"^schedule_phase_assignment$"):
            checks._OriginalCaseDelivery(spec)
