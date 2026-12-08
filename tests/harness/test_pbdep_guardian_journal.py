"""Durability and cold recovery for the qualification guardian WAL."""

import importlib.util
import json
import os
import select
import signal
import subprocess
import sys
from pathlib import Path

import pytest

CANDIDATE_ROOT = Path(__file__).resolve().parents[2]
JOURNAL_PATH = CANDIDATE_ROOT / "scripts/qualification/pbdep/guardian_journal.py"
# The runner's import-integrity tests require a fresh scripts.qualification namespace.
spec = importlib.util.spec_from_file_location("_beacon_test_guardian_journal", JOURNAL_PATH)
assert spec is not None and spec.loader is not None
module = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = module
spec.loader.exec_module(module)
GuardianJournal, JournalError, SubjectPin = (
    module.GuardianJournal,
    module.JournalError,
    module.SubjectPin,
)


def synthetic_pin(invocation_id="fixture-invocation"):
    return SubjectPin(
        run_id="fixture-run",
        invocation_id=invocation_id,
        candidate_head="0123456789abcdef0123456789abcdef01234567",
        overlay_sha256="1" * 64,
        profile_sha256="2" * 64,
        selector_id="D-FS01",
    )


def test_cold_recovery_keeps_missing_result_and_settlement_unknown(tmp_path):
    pin = synthetic_pin()
    with GuardianJournal.create(tmp_path, "unknown-result", pin) as journal:
        journal.record_launch_intent()

    recovered = GuardianJournal.recover(tmp_path, "unknown-result", pin).as_dict()
    assert recovered["integrity"] == "verified"
    assert recovered["record_count"] == 2
    assert recovered["application_result"] == "unknown"
    assert recovered["application_result_recorded"] is False
    assert recovered["primary_failure"] == {"status": "unknown", "code": None}
    assert recovered["settlement"]["status"] == "unknown"
    assert recovered["tail_error"] is None


def test_primary_failure_rejects_success_and_preserves_settlement(tmp_path):
    pin = synthetic_pin()
    fixture = tmp_path / "fixture"
    fixture.mkdir(mode=0o700)
    with GuardianJournal.create(tmp_path, "failed-settlement", pin) as journal:
        root_fd = os.open(
            fixture,
            os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC,
        )
        root_info = os.fstat(root_fd)
        journal.record_handle_opened("root_fd", root_info.st_dev, root_info.st_ino)
        journal.record_launch_intent()
        journal.record_primary_failure("launch_failed")
        with pytest.raises(JournalError, match="event_transition"):
            journal.record_application_result("success")
        journal.record_application_result("failure")
        os.close(root_fd)
        journal.record_settlement(
            "incomplete",
            settled_resources=("root_fd",),
            outstanding_resources=("fixture_tree",),
        )

    recovered = GuardianJournal.recover(tmp_path, "failed-settlement", pin).as_dict()
    assert recovered["record_count"] == 6
    assert recovered["application_result"] == "failure"
    assert recovered["primary_failure"] == {
        "status": "recorded",
        "code": "launch_failed",
    }
    assert recovered["settlement"] == {
        "status": "incomplete",
        "settled_resources": ["root_fd"],
        "outstanding_resources": ["fixture_tree"],
    }


def test_create_is_no_clobber_and_recovery_is_subject_pinned(tmp_path):
    pin = synthetic_pin()
    journal = GuardianJournal.create(tmp_path, "single-use", pin)
    try:
        first = (tmp_path / "single-use/event-000001.json").read_bytes()
        with pytest.raises(JournalError, match="journal_exists"):
            GuardianJournal.create(tmp_path, "single-use", pin)
        assert (tmp_path / "single-use/event-000001.json").read_bytes() == first
    finally:
        journal.close()

    wrong_subject = synthetic_pin(invocation_id="different-invocation")
    recovered = GuardianJournal.recover(tmp_path, "single-use", wrong_subject).as_dict()
    assert recovered["integrity"] == "invalid"
    assert recovered["record_count"] == 0
    assert recovered["application_result"] == "unknown"
    assert recovered["tail_error"] == "record_binding"


def test_recovery_rejects_a_changed_tail_without_losing_the_verified_prefix(tmp_path):
    pin = synthetic_pin()
    with GuardianJournal.create(tmp_path, "tampered-tail", pin) as journal:
        journal.record_launch_intent()

    tail = tmp_path / "tampered-tail/event-000002.json"
    tail.write_bytes(tail.read_bytes().replace(b"launch_intent", b"launched_intent"))
    recovered = GuardianJournal.recover(tmp_path, "tampered-tail", pin).as_dict()
    assert recovered["integrity"] == "invalid"
    assert recovered["record_count"] == 1
    assert recovered["application_result"] == "unknown"
    assert recovered["settlement"]["status"] == "unknown"
    assert recovered["tail_error"] == "record_binding"


@pytest.mark.skipif(sys.platform != "linux", reason="uses Linux process start ticks")
def test_supervisor_loss_is_cold_recoverable(tmp_path):
    # Only the guardian owns the journal. The child receives its private fixture.
    fixture = tmp_path / "subject.txt"
    fixture.write_bytes(b"fixture")
    pin = synthetic_pin("abrupt-supervisor-loss")
    child_code = """
import os, signal, sys
with open(sys.argv[1], 'rb') as source:
    if source.read(1) != b'f':
        raise SystemExit(1)
    os.write(1, b'H')
    signal.pause()
"""
    with GuardianJournal.create(tmp_path, "loss", pin) as journal:
        journal.record_launch_intent()
        with subprocess.Popen(
            [sys.executable, "-I", "-S", "-B", "-c", child_code, str(fixture)],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            close_fds=True,
        ) as supervisor:
            try:
                fields = Path(f"/proc/{supervisor.pid}/stat").read_text().rsplit(")", 1)[1].split()
                journal.record_child_started("qualification", supervisor.pid, int(fields[19]))
                assert select.select([supervisor.stdout], [], [], 5)[0]
                assert os.read(supervisor.stdout.fileno(), 1) == b"H"
                supervisor.kill()
                assert supervisor.wait(timeout=5) == -signal.SIGKILL
            finally:
                if supervisor.poll() is None:
                    supervisor.kill()
                    supervisor.wait(timeout=5)
        journal.record_primary_failure("supervisor_interrupted")
        journal.record_application_result("unknown")
        fixture.unlink()
        journal.record_settlement(
            "complete",
            settled_resources=(
                "qualification_process",
                "qualification_stdout_pipe",
            ),
        )

    # A new interpreter must verify the original subject before reporting settlement.
    reader = """
import json, sys
sys.path.insert(0, sys.argv[1])
from scripts.qualification.pbdep.guardian_journal import GuardianJournal, SubjectPin
pin = SubjectPin.from_mapping(json.loads(sys.argv[3]))
print(json.dumps(GuardianJournal.recover(sys.argv[2], 'loss', pin).as_dict()))
"""
    result = subprocess.run(
        [
            sys.executable,
            "-I",
            "-S",
            "-B",
            "-c",
            reader,
            str(CANDIDATE_ROOT),
            str(tmp_path),
            json.dumps(pin.as_dict()),
        ],
        check=True,
        capture_output=True,
        timeout=5,
    )
    recovered = json.loads(result.stdout)
    assert recovered["integrity"] == "verified"
    assert recovered["identity"] == pin.as_dict()
    assert recovered["children"][0]["pid"] == supervisor.pid
    assert recovered["application_result"] == "unknown"
    assert recovered["application_result_recorded"] is True
    assert recovered["primary_failure"] == {"status": "recorded", "code": "supervisor_interrupted"}
    assert recovered["settlement"]["status"] == "complete"
    assert recovered["settlement"]["outstanding_resources"] == []
    assert not fixture.exists()
