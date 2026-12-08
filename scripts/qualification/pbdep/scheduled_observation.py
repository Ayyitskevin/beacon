"""A supervisor-owned, single-operation D-FS01 schedule on stock Mickey Python."""

import fcntl
import importlib.util
import os
import secrets
import select
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from contextlib import ExitStack, contextmanager
from pathlib import Path

CASE = "B05-D-FS01"
OPERATION = "positive"
NAME = "crates/beacond/src/lib.rs"
CONTENT = b"pbdep fixture\n"
HEAD = "140400b086c8674e17b03bb292344b82d93326b8"
WORKER_SHA256 = "ab8a0edcbfc23d939e551c26bea6c4c8f7bce6c8b0764dea3709132e71e0d536"
DENIAL = "B05 synthetic runner audit boundary refused open"
PYTHON = "/usr/bin/python3.14"


def _controls():
    # Keep this standalone synthetic operation out of the official runner's
    # owner bindings. In particular, never rebind an active slot's root receipt.
    from . import qualify_whole_program

    path = Path(__file__).with_name("tests") / "checks.py"
    spec = importlib.util.spec_from_file_location("_scheduled_d_fs01_controls", path)
    controls = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(controls)
    controls.QW = qualify_whole_program
    return controls


def _call_hash(manifest, data, reference, phase_binding_raw, expected):
    from . import runtime

    return runtime.digest(
        runtime.encode([manifest, data, reference, runtime.digest(phase_binding_raw), expected])
    )


def _pipe_identity(fd):
    info = os.fstat(fd)
    return [info.st_dev, info.st_ino]


class _ChildSession:
    """Two inherited one-way pipes dedicated to the exact launched process."""

    def __init__(self, launch, deadline):
        from . import runtime

        runtime.keys(launch, ("child_pid", "parent_pid", "request", "response"))
        self.pid = launch["child_pid"]
        self.parent = launch["parent_pid"]
        self.deadline = deadline
        self.request_fd, self.response_fd = launch["request"]["fd"], launch["response"]["fd"]
        self.request_identity = launch["request"]["identity"]
        self.response_identity = launch["response"]["identity"]
        self.verify()
        reserved = [_pipe_identity(fd) for fd in (0, 1, 2)]
        runtime.need(
            self.request_identity != self.response_identity
            and all(
                identity not in reserved
                for identity in (self.request_identity, self.response_identity)
            ),
            "schedule_peer",
        )

    def verify(self):
        from . import runtime

        runtime.need((self.pid, self.parent) == (os.getpid(), os.getppid()), "schedule_peer")
        for fd, identity, mode in (
            (self.request_fd, self.request_identity, os.O_WRONLY),
            (self.response_fd, self.response_identity, os.O_RDONLY),
        ):
            runtime.need(
                type(fd) is int
                and fd > 2
                and stat.S_ISFIFO(os.fstat(fd).st_mode)
                and fcntl.fcntl(fd, fcntl.F_GETFL) & os.O_ACCMODE == mode
                and _pipe_identity(fd) == identity,
                "schedule_peer",
            )
        runtime.need(time.monotonic_ns() < self.deadline, "reader_timeout")

    def close_request(self):
        if self.request_fd is not None:
            fd, self.request_fd = self.request_fd, None
            os.close(fd)

    def close(self):
        try:
            self.close_request()
        finally:
            if self.response_fd is not None:
                fd, self.response_fd = self.response_fd, None
                os.close(fd)

    def observe(self, manifest, data, reference, phase_binding_raw, expected):
        from . import fixture_reader, runtime, whole_program

        runtime.need(self.request_fd is not None, "enrollment_closed")
        try:
            self.verify()
            fingerprint = _call_hash(manifest, data, reference, phase_binding_raw, expected)
            _write_frame(self.request_fd, {"observe": fingerprint}, self.deadline)
            self.close_request()
            frame = fixture_reader.read_frame(self.response_fd, self.deadline)
            runtime.need(type(frame) is dict and set(frame) == {"observation"}, "schedule_protocol")
            runtime.need(
                fixture_reader.pipe_read(self.response_fd, self.deadline, 1) == b"",
                "schedule_protocol",
            )
            result = frame["observation"]
            whole_program.validate_dependency_observation(
                result, data=data, sources=manifest["files"]
            )
            runtime.need(expected == result, "dependency_observation_drift")
            return result
        finally:
            self.close()


@contextmanager
def _prepare_consumer():
    from . import fixture_reader, runtime

    runtime.need(
        sys.executable == PYTHON
        and sys.flags.isolated
        and sys.flags.no_site
        and sys.dont_write_bytecode
        and sys.argv[1:] == ["--consumer"],
        "schedule_program",
    )
    controls = _controls()
    deadline = time.monotonic_ns() + int(fixture_reader.MAX_SECONDS * 1e9)
    frame = fixture_reader.read_frame(0, deadline)
    runtime.keys(frame, ("root_receipt", "expected", "launch"))
    runtime.need(fixture_reader.pipe_read(0, deadline, 1) == b"", "schedule_protocol")
    controls._bind_fixture_roots(frame["root_receipt"])
    expected = frame["expected"]
    root = expected["source_root"]["path"]
    runtime.need(
        Path(root).parent == Path(frame["root_receipt"]["container"]["path"])
        and Path(root).name.startswith("pbdep-b05-d-fs-positive-"),
        "schedule_fixture",
    )
    # cwd is chosen by Popen. This metadata-only handle lets the real denial
    # exercise the exact terminal entry, with its actual parent.
    parent = os.open(".", fixture_reader.DIR_FLAGS)
    try:
        runtime.need(os.path.samefile(parent, Path(root, NAME).parent), "schedule_fixture")
        runtime.need(
            str(os.stat("lib.rs", dir_fd=parent, follow_symlinks=False).st_ino)
            == expected["files"][NAME]["ino"],
            "schedule_fixture",
        )
        controls._install_audit_guard({"slot": "PRECHECK", "hardlink_allowance": None}, ())
        try:
            fd = os.open("lib.rs", os.O_RDONLY | os.O_NOFOLLOW, dir_fd=parent)
        except PermissionError as error:
            denial = str(error)
            runtime.need(denial == DENIAL, "schedule_guard")
        else:
            os.close(fd)
            raise runtime.Stop("schedule_guard")
    finally:
        os.close(parent)
    data, manifest, reference, binding, _ = controls._runtime_dependency_fixture(
        root, NAME, NAME, CONTENT
    )
    session = _ChildSession(frame["launch"], deadline)
    try:
        yield (manifest, data, reference, binding, expected), denial, session
    finally:
        session.close()


def _finish_consumer(inputs, direct_denial):
    from . import fixture_reader, runtime

    manifest, data, reference, binding, expected = inputs
    kwargs = {"reference": reference, "phase_binding_raw": binding, "expected": expected}
    result = runtime.observe_dependencies(manifest, data, **kwargs)
    runtime.need(result == expected, "dependency_observation_drift")
    try:
        runtime.observe_dependencies(manifest, data, **kwargs)
    except runtime.Stop as error:
        runtime.need(str(error) == "enrollment_closed", "schedule_replay")
    else:
        raise runtime.Stop("schedule_replay")
    fixture_reader.emit(
        {"observed": result, "direct_denial": direct_denial, "replay_denial": "enrollment_closed"}
    )


def _reap_consumer(process):
    # Never wait for a child that might still need an input frame from us.
    try:
        if process.poll() is None:
            process.kill()
        process.wait(timeout=1)
    finally:
        try:
            process.stdin.close()
        finally:
            process.stdout.close()


def _write_frame(fd, frame, deadline):
    from . import fixture_reader, runtime

    raw = fixture_reader.encode(frame)
    runtime.need(len(raw) <= fixture_reader.MAX_FRAME, "schedule_protocol")
    os.set_blocking(fd, False)
    pending = memoryview(raw)
    while pending:
        remaining = (deadline - time.monotonic_ns()) / 1_000_000_000
        runtime.need(remaining > 0 and select.select([], [fd], [], remaining)[1], "reader_timeout")
        try:
            count = os.write(fd, pending)
        except BlockingIOError:
            continue
        runtime.need(count > 0, "schedule_protocol")
        pending = pending[count:]


def _send(stream, frame):
    from . import fixture_reader

    _write_frame(
        stream.fileno(), frame, time.monotonic_ns() + int(fixture_reader.MAX_SECONDS * 1e9)
    )


@contextmanager
def _positive_fixture(root_receipt):
    """Keep the supervisor's identified fixture handles open through the case."""
    from . import fixture_reader, runtime

    controls = _controls()
    controls._bind_fixture_roots(root_receipt)
    for item in ("fixture_root", "ordinary_root", "container"):
        controls._verify_bound_root(root_receipt[item])
    for item in root_receipt["temporary_roots"]:
        controls._verify_bound_root(item)
    container = Path(root_receipt["container"]["path"])

    with ExitStack() as cleanup:
        anchor = os.open(container, fixture_reader.DIR_FLAGS)
        cleanup.callback(os.close, anchor)
        anchor_stat = os.fstat(anchor)
        runtime.need(
            (str(anchor_stat.st_dev), str(anchor_stat.st_ino))
            == (root_receipt["container"]["dev"], root_receipt["container"]["ino"]),
            "dependency_root_drift",
        )
        root = Path(tempfile.mkdtemp(prefix="pbdep-b05-d-fs-positive-", dir=container))
        root_fd = os.open(root.name, fixture_reader.DIR_FLAGS, dir_fd=anchor)
        cleanup.callback(os.close, root_fd)
        root_stat = os.fstat(root_fd)
        runtime.need(os.path.samestat(root.lstat(), root_stat), "dependency_root_drift")

        def remove_fixture():
            # Recursive cleanup is anchored inside the original held root. The
            # final empty-directory removal assumes this private container has
            # no other writer between the entry identity check and rmdir.
            try:
                os.stat("crates", dir_fd=root_fd, follow_symlinks=False)
            except FileNotFoundError:
                pass
            else:
                shutil.rmtree("crates", dir_fd=root_fd)
            named = os.stat(root.name, dir_fd=anchor, follow_symlinks=False)
            runtime.need(os.path.samestat(named, root_stat), "dependency_root_drift")
            os.rmdir(root.name, dir_fd=anchor)

        cleanup.callback(remove_fixture)
        path = controls._write_fixture_file(str(root), NAME, CONTENT)
        terminal_fd = os.open(path, fixture_reader.PATH_FLAGS)
        cleanup.callback(os.close, terminal_fd)
        data, manifest, reference, binding, file_hash = controls._runtime_dependency_fixture(
            str(root), NAME, NAME, CONTENT
        )
        expected = controls._independent_observation_preimage(str(root), data, NAME, CONTENT)
        call_hash = _call_hash(manifest, data, reference, binding, expected)
        enrollment = fixture_reader.Enrollment(
            secrets.token_hex(24),
            HEAD,
            "PRECHECK",
            CASE,
            str(root),
            NAME,
            NAME,
            file_hash,
            data["manifest_sha256"],
        )
        yield (
            root,
            path,
            anchor,
            root_fd,
            terminal_fd,
            data,
            manifest,
            reference,
            binding,
            expected,
            call_hash,
            enrollment,
        )
    runtime.need(not os.path.lexists(root), "schedule_fixture_cleanup")


def run_d_fs01_positive(root_receipt, *, on_read_started=None):
    """Schedule the original positive fixture only. The optional PID notice is for custody."""
    from . import enrolled_observation, fixture_reader, runtime

    with ExitStack() as cleanup:
        (
            root,
            path,
            anchor,
            root_fd,
            terminal_fd,
            data,
            manifest,
            reference,
            binding,
            expected,
            call_hash,
            enrollment,
        ) = cleanup.enter_context(_positive_fixture(root_receipt))
        started = []

        def read_started(reader_pid):
            started.append(reader_pid)
            if on_read_started is not None:
                on_read_started(reader_pid)

        observer = cleanup.enter_context(
            enrolled_observation.open_observer(
                enrollment,
                worker_sha256=WORKER_SHA256,
                anchor_fd=anchor,
                root_fd=root_fd,
                terminal_fd=terminal_fd,
                on_read_started=read_started,
            )
        )
        # Popen passes only the two child ends. The supervisor's control stdio
        # carries setup and a terminal receipt, never a protected observation.
        with ExitStack() as child_copies:
            req_read, req_write = os.pipe2(os.O_CLOEXEC)
            cleanup.callback(os.close, req_read)
            child_copies.callback(os.close, req_write)
            resp_read, resp_write = os.pipe2(os.O_CLOEXEC)
            child_copies.callback(os.close, resp_read)
            response = cleanup.enter_context(os.fdopen(resp_write, "wb", buffering=0))
            process = subprocess.Popen(
                [PYTHON, "-I", "-S", "-B", str(Path(__file__).resolve()), "--consumer"],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                cwd=path.parent,
                env={"LC_ALL": "C"},
                pass_fds=(req_write, resp_read),
                umask=0o077,
            )
            cleanup.callback(_reap_consumer, process)
            launch = {
                "child_pid": process.pid,
                "parent_pid": os.getpid(),
                "request": {"fd": req_write, "identity": _pipe_identity(req_read)},
                "response": {"fd": resp_read, "identity": _pipe_identity(resp_write)},
            }
        deadline = time.monotonic_ns() + int(fixture_reader.MAX_SECONDS * 1e9)
        _send(process.stdin, {"root_receipt": root_receipt, "expected": expected, "launch": launch})
        process.stdin.close()
        request = fixture_reader.read_frame(req_read, deadline, 256)
        runtime.need(request == {"observe": call_hash}, "unidentified_request")
        runtime.need(fixture_reader.pipe_read(req_read, deadline, 1) == b"", "schedule_protocol")
        # Nothing from the child supplies these arguments or this request ID.
        observed = observer(
            manifest,
            data,
            request_id=enrollment.request_id,
            reference=reference,
            phase_binding_raw=binding,
            expected=expected,
        )
        runtime.need(len(started) == 1, "schedule_read_started")
        _write_frame(resp_write, {"observation": observed}, deadline)
        response.close()
        result = fixture_reader.read_frame(process.stdout.fileno(), deadline)
        runtime.need(
            result
            == {
                "observed": observed,
                "direct_denial": DENIAL,
                "replay_denial": "enrollment_closed",
            },
            "schedule_result",
        )
        runtime.need(
            fixture_reader.pipe_read(process.stdout.fileno(), deadline, 1) == b"",
            "schedule_protocol",
        )
        exit_code = process.wait(timeout=1)
        runtime.need(exit_code == 0, "schedule_child_exit")
        held = {}
        for key, fd in (("anchor", anchor), ("root", root_fd), ("terminal", terminal_fd)):
            info = os.fstat(fd)
            held[key] = {
                "dev": str(info.st_dev),
                "ino": str(info.st_ino),
                "mode": str(stat.S_IMODE(info.st_mode)),
            }
        receipt = {
            "case": CASE,
            "operation": OPERATION,
            "fixture_root": str(root),
            "supervisor_pid": os.getpid(),
            "consumer_pid": process.pid,
            "reader_pid": started[0],
            "held": held,
            "expected": expected,
            **result,
            "reader_settlement": {"worker_exit": 0, "response_eof": True},
            "consumer_settlement": {"consumer_exit": exit_code, "response_eof": True},
        }
    runtime.need(not os.path.lexists(root), "schedule_fixture_cleanup")
    return {**receipt, "fixture_removed": True}


if __name__ == "__main__":
    if sys.argv[1:] != ["--consumer"]:
        raise SystemExit(2)
    sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
    from scripts.qualification.pbdep import runtime

    runtime._run_d_fs01_consumer()
