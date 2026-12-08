"""Independent acceptance checks for the supervisor-owned fixture reader."""

import errno
import hashlib
import importlib.util
import os
import stat
import sys
import time
from pathlib import Path

import pytest

# Keep the official source-pin importer's fresh package namespace intact during collection.
READER = Path(__file__).resolve().parents[2] / "scripts/qualification/pbdep/fixture_reader.py"
spec = importlib.util.spec_from_file_location("_fixture_reader_acceptance_subject", READER)
assert spec is not None and spec.loader is not None
module = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = module
spec.loader.exec_module(module)
Enrollment, ReaderError, start = module.Enrollment, module.ReaderError, module.start

CANDIDATE_HEAD = "140400b086c8674e17b03bb292344b82d93326b8"
PATH_FLAGS = os.O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC
DIR_FLAGS = PATH_FLAGS | os.O_DIRECTORY


def _fixture(root, *, name="input.txt", content=b"fixture-limited-reader\n"):
    data = root / "data"
    data.mkdir(parents=True)
    target = data / name
    target.write_bytes(content)
    return target, content


def _enrollment(root, content, *, request_id, raw_token="data/input.txt"):
    return Enrollment(
        request_id=request_id,
        candidate_head=CANDIDATE_HEAD,
        slot="SQ4",
        case_id=request_id,
        root_path=str(root),
        raw_token=raw_token,
        canonical_relative="data/input.txt",
        expected_sha256=hashlib.sha256(content).hexdigest(),
        manifest_sha256=hashlib.sha256(b"independent synthetic manifest\n").hexdigest(),
    )


def _open_handles(root, target):
    handles = []
    try:
        handles.append(os.open(root.parent, DIR_FLAGS))
        handles.append(os.open(root, DIR_FLAGS))
        handles.append(os.open(target, PATH_FLAGS))
        return tuple(handles)
    except BaseException:
        _close_handles(handles)
        raise


def _close_handles(handles):
    for fd in reversed(handles):
        os.close(fd)


def _metadata(path, info):
    return {
        "path": str(path),
        "dev": str(info.st_dev),
        "ino": str(info.st_ino),
        "mode": str(stat.S_IMODE(info.st_mode)),
        "uid": str(info.st_uid),
    }


def _assert_result_envelope(result, enrollment, *, file_rule):
    assert result["subject"] == {
        "request_id": enrollment.request_id,
        "candidate_head": enrollment.candidate_head,
        "slot": enrollment.slot,
        "case_id": enrollment.case_id,
    }
    assert result["confinement"]["landlock_abi"] >= 5
    assert result["confinement"]["file_rule"] is file_rule
    settlement = result["settlement"]
    assert isinstance(settlement, dict)
    assert settlement
    assert "response_eof" in settlement
    assert settlement["response_eof"] is True
    assert "worker_exit" in settlement
    assert settlement["worker_exit"] == 0


def test_enrolled_positive_matches_independent_identity_metadata_and_bytes(tmp_path):
    left = tmp_path / "left" / "fixture"
    right = tmp_path / "right" / "fixture"
    left.mkdir(parents=True)
    right.mkdir(parents=True)
    target, content = _fixture(left)
    right_target = right / "data" / "input.txt"
    right_target.parent.mkdir()
    right_target.write_bytes(content)
    assert left.name == right.name
    assert target.read_bytes() == right_target.read_bytes()
    left_info = os.stat(left, follow_symlinks=False)
    right_info = os.stat(right, follow_symlinks=False)
    assert left_info.st_ino != right_info.st_ino

    enrollment = _enrollment(left, content, request_id="positive")
    handles = _open_handles(left, target)
    before = os.stat(target, follow_symlinks=False)
    before_bytes = target.read_bytes()
    try:
        with start(
            enrollment,
            anchor_fd=handles[0],
            root_fd=handles[1],
            terminal_fd=handles[2],
        ) as reader:
            result = reader.read(enrollment.request_id)
            assert result["outcome"] == "ok"
            assert result["reason"] is None
            assert result["provenance"] is None
            assert result["context"] is None
            observation = result["observation"]
            assert observation["raw_token"] == enrollment.raw_token
            assert observation["canonical_relative"] == enrollment.canonical_relative
            assert observation["manifest_sha256"] == enrollment.manifest_sha256
            assert observation["root"] == _metadata(left, os.fstat(handles[1]))
            assert observation["traversed"] == [
                _metadata(left / "data", os.stat(left / "data", follow_symlinks=False))
            ]

            target_info = os.fstat(handles[2])
            independently_read = target.read_bytes()
            assert independently_read == content
            assert observation["file"] == {
                **_metadata(target, target_info),
                "sha256": hashlib.sha256(independently_read).hexdigest(),
                "size": str(target_info.st_size),
                "mtime_ns": str(target_info.st_mtime_ns),
                "nlink": str(target_info.st_nlink),
            }
            after = os.stat(target, follow_symlinks=False)
            assert target.read_bytes() == before_bytes == content
            assert (
                after.st_dev,
                after.st_ino,
                after.st_mode,
                after.st_uid,
                after.st_nlink,
                after.st_size,
                after.st_mtime_ns,
                after.st_ctime_ns,
            ) == (
                before.st_dev,
                before.st_ino,
                before.st_mode,
                before.st_uid,
                before.st_nlink,
                before.st_size,
                before.st_mtime_ns,
                before.st_ctime_ns,
            )
            assert observation["root"]["ino"] != str(os.stat(right, follow_symlinks=False).st_ino)
            _assert_result_envelope(result, enrollment, file_rule=True)
            with pytest.raises(ReaderError) as second_read:
                reader.read(enrollment.request_id)
            assert second_read.value.reason == "enrollment_closed"
        for fd in handles:
            assert os.fstat(fd)
    finally:
        _close_handles(handles)


def test_same_basename_same_bytes_with_wrong_held_parent_is_refused(tmp_path):
    left = tmp_path / "left" / "fixture"
    right = tmp_path / "right" / "fixture"
    left.mkdir(parents=True)
    right.mkdir(parents=True)
    left_target, content = _fixture(left)
    right_target, right_content = _fixture(right, content=content)
    assert left.name == right.name
    assert left_target.read_bytes() == right_target.read_bytes()
    left_info = os.stat(left, follow_symlinks=False)
    right_info = os.stat(right, follow_symlinks=False)
    assert left_info.st_ino != right_info.st_ino

    enrollment = _enrollment(right, right_content, request_id="wrong-parent")
    # The enrollment names the right fixture, but the held parent/root/terminal are from the left.
    handles = _open_handles(left, left_target)
    try:
        with pytest.raises(ReaderError) as refused:
            start(enrollment, anchor_fd=handles[0], root_fd=handles[1], terminal_fd=handles[2])
        assert refused.value.reason == "dependency_root_drift"
    finally:
        _close_handles(handles)


def test_unknown_request_is_denied_during_an_active_enrollment(tmp_path):
    root = tmp_path / "fixture"
    root.mkdir()
    target, content = _fixture(root)
    enrollment = _enrollment(root, content, request_id="known-request")
    handles = _open_handles(root, target)
    try:
        with start(
            enrollment,
            anchor_fd=handles[0],
            root_fd=handles[1],
            terminal_fd=handles[2],
        ) as reader:
            result = reader.read("unknown-request")
            assert result["outcome"] == "refused"
            assert result["reason"] == "unidentified_request"
            assert result["observation"] is None
            assert result["provenance"] is None
            assert result["context"] is None
            _assert_result_envelope(result, enrollment, file_rule=True)
    finally:
        _close_handles(handles)


def test_missing_component_before_parent_traversal_has_exact_live_witness(tmp_path):
    root = tmp_path / "fixture"
    root.mkdir()
    target, content = _fixture(root)
    enrollment = _enrollment(
        root,
        content,
        request_id="missing-before-dotdot",
        raw_token="src/../data/input.txt",
    )
    handles = _open_handles(root, target)
    root_info = os.fstat(handles[1])
    try:
        with start(
            enrollment,
            anchor_fd=handles[0],
            root_fd=handles[1],
            terminal_fd=handles[2],
        ) as reader:
            result = reader.read(enrollment.request_id)
            assert result["outcome"] == "refused"
            assert result["reason"] == "dependency_missing_component"
            assert result["provenance"] == "verified-missing-component"
            assert result["observation"] is None
            assert result["context"] == {
                "raw_token": enrollment.raw_token,
                "component": "src",
                "parent_path": str(root),
                "parent_dev": str(root_info.st_dev),
                "parent_ino": str(root_info.st_ino),
                "errno": errno.ENOENT,
            }
            _assert_result_envelope(result, enrollment, file_rule=True)
    finally:
        _close_handles(handles)


def test_closed_enrollment_is_stale_and_close_settles_unused_worker(tmp_path):
    root = tmp_path / "fixture"
    root.mkdir()
    target, content = _fixture(root)
    enrollment = _enrollment(root, content, request_id="stale")
    handles = _open_handles(root, target)
    try:
        reader = start(enrollment, anchor_fd=handles[0], root_fd=handles[1], terminal_fd=handles[2])
        worker = reader._process
        reader.close()
        assert worker.returncode == 0
        with pytest.raises(ReaderError) as stale:
            reader.read(enrollment.request_id)
        assert stale.value.reason == "enrollment_closed"
    finally:
        _close_handles(handles)


def test_expired_enrollment_refuses_with_bounded_worker_settlement(tmp_path):
    root = tmp_path / "fixture"
    root.mkdir()
    target, content = _fixture(root)
    enrollment = _enrollment(root, content, request_id="expired")
    handles = _open_handles(root, target)
    try:
        with start(
            enrollment,
            anchor_fd=handles[0],
            root_fd=handles[1],
            terminal_fd=handles[2],
            timeout=0.75,
        ) as reader:
            time.sleep(0.8)
            worker = reader._process
            with pytest.raises(ReaderError) as expired:
                reader.read(enrollment.request_id)
            assert expired.value.reason == "reader_timeout"
            assert worker.returncode == 0
            assert worker.poll() == worker.returncode
    finally:
        _close_handles(handles)


@pytest.mark.parametrize("content", [b"", b"pbdep fixture\n"])
def test_progress_is_only_reported_after_reading_a_real_byte(tmp_path, content):
    root = tmp_path / "fixture"
    target, _ = _fixture(root, content=content)
    enrollment = _enrollment(root, content, request_id="progress")
    handles = _open_handles(root, target)
    positions = []

    def observe_offset(pid):
        found = []
        for descriptor in Path(f"/proc/{pid}/fd").iterdir():
            if not descriptor.samefile(target):
                continue
            fields = dict(
                line.split(":", 1)
                for line in Path(f"/proc/{pid}/fdinfo/{descriptor.name}").read_text().splitlines()
            )
            if not int(fields["flags"], 8) & os.O_PATH:
                found.append(int(fields["pos"]))
        assert found == [1]
        positions.extend(found)

    try:
        with start(
            enrollment, anchor_fd=handles[0], root_fd=handles[1], terminal_fd=handles[2]
        ) as r:
            result = r.read(enrollment.request_id, on_read_started=observe_offset)
        assert positions == ([1] if content else [])
        assert result["observation"]["file"]["sha256"] == hashlib.sha256(content).hexdigest()
        assert result["settlement"] == {"response_eof": True, "worker_exit": 0}
    finally:
        _close_handles(handles)


def test_custody_observer_failure_reaps_worker_and_consumes_request(tmp_path):
    root = tmp_path / "fixture"
    target, content = _fixture(root)
    enrollment = _enrollment(root, content, request_id="progress-interrupted")
    handles = _open_handles(root, target)

    def refuse_progress(_pid):
        raise RuntimeError("observation interrupted")

    try:
        with start(
            enrollment, anchor_fd=handles[0], root_fd=handles[1], terminal_fd=handles[2]
        ) as r:
            with pytest.raises(RuntimeError, match="observation interrupted"):
                r.read(enrollment.request_id, on_read_started=refuse_progress)
            with pytest.raises(ChildProcessError):
                os.waitpid(r.pid, os.WNOHANG)
            with pytest.raises(ReaderError, match="enrollment_closed"):
                r.read(enrollment.request_id)
    finally:
        _close_handles(handles)
