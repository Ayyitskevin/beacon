"""Supervisor-owned diagnostics for fixed original dependency unittest methods."""

import base64
import hashlib
import json
import os
import secrets
import selectors
import stat
import subprocess
import tempfile
import time
from contextlib import ExitStack
from dataclasses import dataclass, replace
from pathlib import Path

from . import enrolled_observation, fixture_reader, runtime, scheduled_observation

NORMAL = scheduled_observation.NAME
CONTENT = scheduled_observation.CONTENT
D19_NAME = "crates/beacond/sample-project/Cargo.lock"
D23_NAME = "crates/beacond/src/sample-project/Cargo.lock"
D04_NAME = "crates/beacond/migrations/0001_initial.sql"
D04_TOKEN = "crates/beacond/src/../migrations/0001_initial.sql"
D04_SQL = b"CREATE TABLE synthetic_items (id INTEGER PRIMARY KEY);\n"
D04_REWRITTEN = b"CREATE TABLE drifted_items (id INTEGER PRIMARY KEY);\n"
NEGATIVES = (
    ("d19", "crates/beacond/src/../sample-project/Cargo.lock", D19_NAME, "dependency_directory"),
    ("d20", NORMAL, NORMAL, "dependency_terminal"),
    ("d21", NORMAL, NORMAL, "dependency_terminal"),
    (
        "d23",
        "crates/beacond/src/nondirectory/../sample-project/Cargo.lock",
        D23_NAME,
        "dependency_directory",
    ),
    ("d24", NORMAL, NORMAL, None),
)


@dataclass
class Operation:
    code: str
    root: Path
    anchor: int
    root_fd: int
    terminal: int | None
    data: dict
    manifest: dict
    reference: dict
    binding: bytes
    expected: dict | None
    enrollment: fixture_reader.Enrollment
    refusal: str | None
    initial: int | None = None
    mutation_parent: int | None = None

    @property
    def prefix(self):
        if self.code in ("migration-positive", "migration-rewritten"):
            return "pbdep-b05-migration-"
        return "pbdep-b05-" + self.code + "-"

    def fingerprint(self):
        return scheduled_observation._call_hash(
            self.manifest, self.data, self.reference, self.binding, self.expected
        )

    def ready(self):
        # After guarded bootstrap, observe only the fixed recipe's filesystem
        # conditions. D24 has its own setup barrier; no test pathname selects a read.
        if self.code == "d-fs-positive":
            return True
        if self.code in ("d22-positive", "d22", "migration-positive", "migration-rewritten"):
            return True
        try:
            if self.code == "d19":
                return os.readlink(self.root / "crates/beacond/src") == "sample-project"
            if self.code == "d20":
                return os.readlink(self.root / NORMAL) == "real.rs"
            if self.code == "d21":
                first = (self.root / NORMAL).lstat()
                second = (self.root / NORMAL).with_name("same-bytes.rs").lstat()
                return first.st_nlink == 2 and os.path.samestat(first, second)
            if self.code == "d23":
                return stat.S_ISREG((self.root / "crates/beacond/src/nondirectory").lstat().st_mode)
            return os.path.samestat((self.root / NORMAL).lstat(), os.fstat(self.terminal))
        except FileNotFoundError:
            return False


def _hold(owned, path, flags):
    fd = os.open(path, flags)
    owned.callback(os.close, fd)
    return fd


def _operations(owned, receipt, case_subject):
    (
        root,
        _,
        anchor,
        root_fd,
        terminal_fd,
        data,
        manifest,
        reference,
        binding,
        expected,
        _,
        enrollment,
    ) = owned.enter_context(scheduled_observation._positive_fixture(receipt))
    enrollment = replace(enrollment, candidate_head=case_subject, slot="ORIGINAL-CASE")
    ops = [
        Operation(
            "d-fs-positive",
            root,
            anchor,
            root_fd,
            terminal_fd,
            data,
            manifest,
            reference,
            binding,
            expected,
            enrollment,
            None,
        )
    ]
    controls = scheduled_observation._controls()
    ordinary = Path(receipt["ordinary_root"]["path"])
    anchor = _hold(owned, ordinary, fixture_reader.DIR_FLAGS)
    info = os.fstat(anchor)
    runtime.need(
        (str(info.st_dev), str(info.st_ino))
        == (receipt["ordinary_root"]["dev"], receipt["ordinary_root"]["ino"]),
        "dependency_root_drift",
    )
    for code, token, name, refusal in NEGATIVES:
        root = Path(
            owned.enter_context(
                tempfile.TemporaryDirectory(prefix="pbdep-b05-" + code + "-", dir=ordinary)
            )
        )
        root_fd = _hold(owned, root, fixture_reader.DIR_FLAGS)
        data, manifest, reference, binding, file_hash = controls._runtime_dependency_fixture(
            str(root), token, name, CONTENT
        )
        terminal = expected = old_fd = parent_fd = None
        if code == "d24":
            initial = controls._write_fixture_file(str(root), NORMAL, CONTENT)
            # Keep both inodes allocated. Only the pre-created replacement
            # may be opened for content once the case moves it to the target.
            parent_fd = _hold(owned, initial.parent, fixture_reader.DIR_FLAGS)
            old_fd = _hold(owned, initial, fixture_reader.PATH_FLAGS)
            replacement = initial.with_name("same-bytes-new-identity.rs")
            replacement.write_bytes(CONTENT)
            terminal = _hold(owned, replacement, fixture_reader.PATH_FLAGS)
            expected = controls._independent_observation_preimage(str(root), data, name, CONTENT)
        enrollment = fixture_reader.Enrollment(
            secrets.token_hex(24),
            case_subject,
            "ORIGINAL-CASE",
            scheduled_observation.CASE,
            str(root),
            token,
            name,
            file_hash,
            data["manifest_sha256"],
        )
        ops.append(
            Operation(
                code,
                root,
                anchor,
                root_fd,
                terminal,
                data,
                manifest,
                reference,
                binding,
                expected,
                enrollment,
                refusal,
                old_fd,
                parent_fd,
            )
        )
    return ops


def _preimage_operations(owned, receipt, case_subject):
    controls = scheduled_observation._controls()
    container = Path(receipt["container"]["path"])
    anchor = _hold(owned, container, fixture_reader.DIR_FLAGS)
    info = os.fstat(anchor)
    runtime.need(
        (str(info.st_dev), str(info.st_ino))
        == (receipt["container"]["dev"], receipt["container"]["ino"]),
        "dependency_root_drift",
    )
    canonical = "crates/beacond/sample-project/Cargo.lock"
    token = "crates/beacond/src/../sample-project/Cargo.lock"
    operations = []
    for code, raw_token, refusal in (
        ("d22-positive", canonical, None),
        ("d22", token, "dependency_missing_component"),
    ):
        root = Path(
            owned.enter_context(
                tempfile.TemporaryDirectory(prefix="pbdep-b05-" + code + "-", dir=container)
            )
        )
        root_fd = _hold(owned, root, fixture_reader.DIR_FLAGS)
        runtime.need(
            root.parent == container
            and os.path.samestat(root.lstat(), os.fstat(root_fd))
            and os.path.samestat(container.lstat(), info),
            "schedule_fixture_parent",
        )
        file = controls._write_fixture_file(str(root), canonical, CONTENT)
        terminal = _hold(owned, file, fixture_reader.PATH_FLAGS) if refusal is None else None
        data, manifest, reference, binding, file_hash = controls._runtime_dependency_fixture(
            str(root), raw_token, canonical, CONTENT
        )
        expected = (
            controls._independent_observation_preimage(str(root), data, canonical, CONTENT)
            if refusal is None
            else None
        )
        enrollment = fixture_reader.Enrollment(
            secrets.token_hex(24),
            case_subject,
            "ORIGINAL-CASE",
            "B05-D-PREIMAGE01",
            str(root),
            raw_token,
            canonical,
            file_hash,
            data["manifest_sha256"],
        )
        operations.append(
            Operation(
                code,
                root,
                anchor,
                root_fd,
                terminal,
                data,
                manifest,
                reference,
                binding,
                expected,
                enrollment,
                refusal,
            )
        )
    return operations


def _migration_operations(owned, receipt, case_subject):
    controls = scheduled_observation._controls()
    container = Path(receipt["container"]["path"])
    anchor = _hold(owned, container, fixture_reader.DIR_FLAGS)
    parent_info = os.fstat(anchor)
    runtime.need(
        (str(parent_info.st_dev), str(parent_info.st_ino))
        == (receipt["container"]["dev"], receipt["container"]["ino"]),
        "dependency_root_drift",
    )
    root = Path(
        owned.enter_context(
            tempfile.TemporaryDirectory(prefix="pbdep-b05-migration-", dir=container)
        )
    )
    root_fd = _hold(owned, root, fixture_reader.DIR_FLAGS)
    runtime.need(
        root.parent == container
        and os.path.samestat(container.lstat(), parent_info)
        and os.path.samestat(root.lstat(), os.fstat(root_fd)),
        "schedule_fixture_parent",
    )
    file = controls._write_fixture_file(str(root), D04_NAME, D04_SQL)
    source_directory = root / "crates/beacond/src"
    source_directory.mkdir(parents=True)
    mutation_parent = _hold(owned, file.parent, fixture_reader.DIR_FLAGS)
    terminal = _hold(owned, file, fixture_reader.PATH_FLAGS)
    writable = _hold(owned, file, os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC)
    runtime.need(
        os.path.samestat(file.parent.lstat(), os.fstat(mutation_parent))
        and os.path.samestat(file.lstat(), os.fstat(terminal))
        and os.path.samestat(file.lstat(), os.fstat(writable)),
        "schedule_fixture_parent",
    )
    data, manifest, reference, binding, file_hash = controls._runtime_dependency_fixture(
        str(root), D04_TOKEN, D04_NAME, D04_SQL
    )
    expected = controls._independent_observation_preimage(str(root), data, D04_NAME, D04_SQL)
    source_info = source_directory.lstat()
    expected["directories"]["crates/beacond/src"] = {
        "path": str(source_directory),
        "dev": str(source_info.st_dev),
        "ino": str(source_info.st_ino),
        "mode": str(stat.S_IMODE(source_info.st_mode)),
        "uid": str(source_info.st_uid),
    }
    operations = []
    for code, refusal in (
        ("migration-positive", None),
        ("migration-rewritten", "dependency_canonical_join"),
    ):
        enrollment = fixture_reader.Enrollment(
            secrets.token_hex(24),
            case_subject,
            "ORIGINAL-CASE",
            "B05-D04-MIGRATION01",
            str(root),
            D04_TOKEN,
            D04_NAME,
            file_hash,
            data["manifest_sha256"],
        )
        operations.append(
            Operation(
                code,
                root,
                anchor,
                root_fd,
                terminal,
                data,
                manifest,
                reference,
                binding,
                expected,
                enrollment,
                refusal,
                writable,
                mutation_parent,
            )
        )
    return operations


def _stop(process):
    try:
        if process.poll() is None:
            process.kill()
        process.wait(timeout=2)
    finally:
        for stream in (process.stdin, process.stdout, process.stderr):
            if stream is not None:
                stream.close()


def _capture(process, deadline, limit=1_048_576):
    """Drain both pipes through EOF before accepting a physical child return."""
    buffers = [bytearray(), bytearray()]
    with selectors.DefaultSelector() as poll:
        for index, stream in enumerate((process.stdout, process.stderr)):
            poll.register(stream, selectors.EVENT_READ, index)
        while poll.get_map():
            remaining = (deadline - time.monotonic_ns()) / 1e9
            if remaining <= 0:
                raise TimeoutError("worker output deadline")
            for key, _ in poll.select(remaining):
                chunk = os.read(key.fd, 65536)
                if not chunk:
                    poll.unregister(key.fd)
                    continue
                target = buffers[key.data]
                if len(target) + len(chunk) > limit:
                    raise ValueError("worker output exceeds limit")
                target.extend(chunk)
    process.wait(timeout=max(0, (deadline - time.monotonic_ns()) / 1e9))
    return tuple(bytes(buffer) for buffer in buffers)


def _stream_receipt(raw):
    return {
        "bytes": len(raw),
        "sha256": hashlib.sha256(raw).hexdigest(),
        "eof": True,
        "base64": base64.b64encode(raw).decode("ascii"),
    }


def _await_bootstrap(read_fd, case, deadline):
    """Admit fixture readers only after the guarded child confirms bootstrap."""
    try:
        marker = fixture_reader.pipe_read(read_fd, deadline, 1)
        if marker != b"1":
            _, stderr = _capture(case, deadline)
            raise RuntimeError("original case bootstrap failed: " + stderr.decode()[-3000:])
        runtime.need(
            fixture_reader.pipe_read(read_fd, deadline, 1) == b"",
            "schedule_bootstrap_eof",
        )
    except fixture_reader.ReaderError as error:
        raise RuntimeError("original case bootstrap timed out") from error


def _rewrite_migration_file(op, receipt):
    """Change only the already held SQL inode after the original positive assertion."""
    target = op.root / D04_NAME
    parent = op.mutation_parent
    writable = op.initial
    before = os.fstat(writable)
    parent_info = os.fstat(parent)
    root_info = os.fstat(op.root_fd)
    container_info = os.fstat(op.anchor)
    runtime.need(
        op.code == "migration-rewritten"
        and op.enrollment.case_id == "B05-D04-MIGRATION01"
        and op.root.parent == Path(receipt["container"]["path"])
        and (str(container_info.st_dev), str(container_info.st_ino))
        == (receipt["container"]["dev"], receipt["container"]["ino"])
        and os.path.samestat(op.root.lstat(), root_info)
        and os.path.samestat(target.parent.lstat(), parent_info)
        and os.path.samestat(target.lstat(), before)
        and os.path.samestat(os.fstat(op.terminal), before)
        and os.path.samestat(os.stat(target.name, dir_fd=parent, follow_symlinks=False), before)
        and before.st_nlink == 1
        and before.st_size == len(D04_SQL)
        and os.pread(writable, len(D04_SQL) + 1, 0) == D04_SQL,
        "schedule_migration_fixture",
    )
    os.ftruncate(writable, 0)
    os.lseek(writable, 0, os.SEEK_SET)
    view = memoryview(D04_REWRITTEN)
    while view:
        written = os.write(writable, view)
        runtime.need(written > 0, "schedule_migration_rewrite")
        view = view[written:]
    os.fsync(writable)
    after = os.fstat(writable)
    runtime.need(
        os.path.samestat(after, before)
        and os.path.samestat(target.lstat(), after)
        and os.path.samestat(os.fstat(op.terminal), after)
        and os.path.samestat(target.parent.lstat(), parent_info)
        and after.st_size == len(D04_REWRITTEN)
        and os.pread(writable, len(D04_REWRITTEN) + 1, 0) == D04_REWRITTEN,
        "schedule_migration_rewrite",
    )
    return {
        "path": str(target),
        "parent_dev": str(parent_info.st_dev),
        "parent_ino": str(parent_info.st_ino),
        "before_dev": str(before.st_dev),
        "before_ino": str(before.st_ino),
        "before_sha256": hashlib.sha256(D04_SQL).hexdigest(),
        "after_dev": str(after.st_dev),
        "after_ino": str(after.st_ino),
        "after_sha256": hashlib.sha256(D04_REWRITTEN).hexdigest(),
        "after_size": str(after.st_size),
        "rewrite_complete_ns": time.monotonic_ns(),
    }


def _read(op, callback):
    first_byte = []
    settlement = []

    def track(pid):
        first_byte.append(pid)
        if callback:
            callback(pid)

    with enrolled_observation.open_observer(
        op.enrollment,
        worker_sha256=scheduled_observation.WORKER_SHA256,
        anchor_fd=op.anchor,
        root_fd=op.root_fd,
        terminal_fd=op.terminal,
        on_read_started=track,
        on_settled=settlement.append,
    ) as observe:
        try:
            actual = observe(
                op.manifest,
                op.data,
                reference=op.reference,
                phase_binding_raw=op.binding,
                request_id=op.enrollment.request_id,
            )
        except runtime.Stop as error:
            runtime.need(
                str(error) == op.refusal
                and len(first_byte) == (1 if op.code == "migration-rewritten" else 0)
                and (
                    op.code != "migration-rewritten"
                    or (error.provenance == "deliberate-contract" and error.refusal_context is None)
                ),
                "schedule_refusal",
            )
            result = {
                "refusal": str(error),
                "provenance": error.provenance,
                "context": error.refusal_context,
            }
        else:
            runtime.need(op.refusal is None and len(first_byte) == 1, "schedule_result")
            result = {"observation": actual}
    runtime.need(len(settlement) == 1, "reader_settlement")
    return result, first_byte, settlement[0]


def _run_original_case(
    profile, case_flag, *, on_read_started=None, slot_binding=None, slot_deadline=None
):
    """Dispatch only the selected original method's fixed operations."""
    runtime.need(
        case_flag in ("--original-d-fs01", "--original-d-preimage01", "--original-d04-migration01"),
        "schedule_program",
    )
    checks = Path(__file__).resolve().parent / "tests/checks.py"
    profile_raw = json.dumps(
        profile, ensure_ascii=True, sort_keys=True, separators=(",", ":"), allow_nan=False
    ).encode("ascii")
    profile_sha = hashlib.sha256(profile_raw).hexdigest()
    source_root = Path(profile["source_root"])
    source_pins = {
        str(Path(row["path"]).relative_to(source_root)): row["sha256"]
        for row in profile["source_pins"] + profile["data_pins"]
    }
    for module in (
        __file__,
        enrolled_observation.__file__,
        fixture_reader.__file__,
        scheduled_observation.__file__,
    ):
        path = Path(module).resolve()
        source_pins[str(path.relative_to(source_root))] = hashlib.sha256(
            path.read_bytes()
        ).hexdigest()
    case_subject = runtime.digest(runtime.encode(source_pins))
    records = []
    with ExitStack() as owned:
        if case_flag == "--original-d-fs01":
            ops = _operations(owned, profile["root_receipt"], case_subject)
        elif case_flag == "--original-d-preimage01":
            ops = _preimage_operations(owned, profile["root_receipt"], case_subject)
        else:
            ops = _migration_operations(owned, profile["root_receipt"], case_subject)
        enrollment_nonces = {}
        if slot_binding is not None:
            runtime.need(
                slot_binding["slot"] == profile["slot"] and slot_binding["case"] == case_flag,
                "schedule_slot_binding",
            )
            for op in ops:
                nonce = secrets.token_hex(24)
                enrollment_nonces[op.code] = nonce
                request_id = runtime.digest(runtime.encode([slot_binding, op.code, nonce]))[:48]
                op.enrollment = replace(
                    op.enrollment,
                    request_id=request_id,
                    slot=slot_binding["slot"],
                    candidate_head=slot_binding["candidate_head"],
                )
        deliveries, writers = [], []
        with ExitStack() as inherited:
            read_fds = []
            for op in ops:
                read_fd, write_fd = os.pipe2(os.O_CLOEXEC)
                inherited.callback(os.close, read_fd)
                read_fds.append(read_fd)
                writers.append(owned.enter_context(os.fdopen(write_fd, "wb", buffering=0)))
                pipe = os.fstat(read_fd)
                row = {
                    "root": str(op.root),
                    "prefix": op.prefix,
                    "fd": read_fd,
                    "pipe": [pipe.st_dev, pipe.st_ino],
                }
                if case_flag == "--original-d04-migration01":
                    row["phase"] = op.code
                    row["receipt_id"] = op.enrollment.request_id
                deliveries.append(row)
            ready_read, ready_write = os.pipe2(os.O_CLOEXEC)
            owned.callback(os.close, ready_read)
            inherited.callback(os.close, ready_write)
            ack_read, ack_write = os.pipe2(os.O_CLOEXEC)
            inherited.callback(os.close, ack_read)
            ack = owned.enter_context(os.fdopen(ack_write, "wb", buffering=0))

            def pipe_spec(fd):
                st = os.fstat(fd)
                return {"fd": fd, "pipe": [st.st_dev, st.st_ino]}

            setup_peers = {"setup_ready": pipe_spec(ready_write), "setup_ack": pipe_spec(ack_read)}
            bootstrap_read, bootstrap_write = os.pipe2(os.O_CLOEXEC)
            owned.callback(os.close, bootstrap_read)
            inherited.callback(os.close, bootstrap_write)
            bootstrap_peer = pipe_spec(bootstrap_write)
            phase_argument = []
            if case_flag == "--original-d04-migration01":
                # Bind the schedule from the actual retained writer ends before
                # launching the child. The delivery carries the matching read ends.
                retained_assignment = []
                for op, writer in zip(ops, writers, strict=True):
                    info = os.fstat(writer.fileno())
                    retained_assignment.append(
                        [op.code, op.enrollment.request_id, info.st_dev, info.st_ino]
                    )
                phase_argument.append(runtime.digest(runtime.encode(retained_assignment)))
            case = subprocess.Popen(
                [
                    scheduled_observation.PYTHON,
                    "-I",
                    "-S",
                    "-B",
                    str(checks),
                    case_flag,
                    profile_sha,
                    str(bootstrap_write),
                    *phase_argument,
                ],
                cwd=profile["cwd"],
                env=profile["environment"],
                pass_fds=(*read_fds, ready_write, ack_read, bootstrap_write),
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                umask=0o077,
            )
            owned.callback(_stop, case)
        deadline = time.monotonic_ns() + 10_000_000_000
        if slot_deadline is not None:
            deadline = min(deadline, slot_deadline)
        delivery = {
            "case": case_flag,
            "parent": os.getpid(),
            "child": case.pid,
            "operations": deliveries,
            **setup_peers,
        }
        if case_flag == "--original-d04-migration01":
            delivery["bootstrap"] = bootstrap_peer
        scheduled_observation._write_frame(
            case.stdin.fileno(), {"profile": profile, "delivery": delivery}, deadline
        )
        case.stdin.close()
        case.stdin = None
        _await_bootstrap(bootstrap_read, case, deadline)
        for op, writer in zip(ops, writers, strict=True):
            ready_after_preimage_ns = None
            mutation = None
            if op.code == "d22":
                signal = fixture_reader.pipe_read(ready_read, deadline, 1)
                runtime.need(signal == b"1", "schedule_setup")
                ready_after_preimage_ns = time.monotonic_ns()
                ack.write(b"1")
                ack.close()
            if op.code == "migration-rewritten":
                signal = fixture_reader.pipe_read(ready_read, deadline, 1)
                if signal != b"1":
                    _, stderr = _capture(case, deadline)
                    raise RuntimeError(
                        "original migration phase rejected: " + stderr.decode()[-3000:]
                    )
                runtime.need(
                    len(records) == 1
                    and records[0]["operation"] == "migration-positive"
                    and records[0]["result"] == {"observation": op.expected},
                    "schedule_migration_phase",
                )
                mutation = _rewrite_migration_file(op, profile["root_receipt"])
                ack.write(b"1")
                ack.close()
            if op.code == "d24":
                signal = fixture_reader.pipe_read(ready_read, deadline, 1)
                if not signal:
                    break
                runtime.need(signal == b"1", "schedule_setup")
                target = op.root / NORMAL
                replacement = target.with_name("same-bytes-new-identity.rs")
                parent = op.mutation_parent
                runtime.need(
                    os.path.samestat(target.parent.lstat(), os.fstat(parent))
                    and os.path.samestat(
                        os.stat(target.name, dir_fd=parent, follow_symlinks=False),
                        os.fstat(op.initial),
                    )
                    and os.path.samestat(
                        os.stat(replacement.name, dir_fd=parent, follow_symlinks=False),
                        os.fstat(op.terminal),
                    ),
                    "schedule_setup",
                )
                os.replace(replacement.name, target.name, src_dir_fd=parent, dst_dir_fd=parent)
                runtime.need(op.ready() and os.fstat(op.initial).st_nlink == 0, "schedule_setup")
                ack.write(b"1")
                ack.close()
            while not op.ready() and case.poll() is None:
                runtime.need(time.monotonic_ns() < deadline, "schedule_setup_timeout")
                time.sleep(0.002)
            if case.poll() is not None:
                break
            parent_binding = None
            if case_flag in ("--original-d-preimage01", "--original-d04-migration01"):
                container = Path(profile["root_receipt"]["container"]["path"])
                parent_info = os.fstat(op.anchor)
                expected_case = (
                    "B05-D04-MIGRATION01"
                    if case_flag == "--original-d04-migration01"
                    else "B05-D-PREIMAGE01"
                )
                runtime.need(
                    op.enrollment.case_id == expected_case
                    and op.root.parent == container
                    and os.path.samestat(container.lstat(), parent_info)
                    and os.path.samestat(op.root.lstat(), os.fstat(op.root_fd))
                    and (str(parent_info.st_dev), str(parent_info.st_ino))
                    == (
                        profile["root_receipt"]["container"]["dev"],
                        profile["root_receipt"]["container"]["ino"],
                    ),
                    "schedule_fixture_parent",
                )
                parent_binding = {
                    "path": str(container),
                    "dev": str(parent_info.st_dev),
                    "ino": str(parent_info.st_ino),
                    "uid": str(parent_info.st_uid),
                    "mode": str(stat.S_IMODE(parent_info.st_mode)),
                }
            result, started, settlement = _read(
                op,
                on_read_started
                if case_flag == "--original-d04-migration01" or op is ops[0]
                else None,
            )
            if case_flag in ("--original-d-preimage01", "--original-d04-migration01"):
                runtime.need(
                    settlement["subject"]["case_id"] == op.enrollment.case_id
                    and (
                        case_flag != "--original-d04-migration01"
                        or settlement["subject"]["request_id"] == op.enrollment.request_id
                    ),
                    "schedule_case_identity",
                )
            runtime.need(
                settlement["subject"] == fixture_reader.subject(op.enrollment),
                "schedule_settled_subject",
            )
            key = op.fingerprint()
            record = {
                "operation": op.code if case_flag == "--original-d04-migration01" else op.prefix,
                "operation_sha256": key,
                "result": result,
                "first_byte_pids": started,
                "settlement": settlement,
                "fixture_root": str(op.root),
                "ready_after_preimage_ns": ready_after_preimage_ns,
            }
            if slot_binding is not None:
                record["enrollment_nonce"] = enrollment_nonces[op.code]
                record["operation_code"] = op.code
            if parent_binding is not None:
                record["fixture_parent"] = parent_binding
                runtime.need(
                    record["fixture_parent"] == profile["root_receipt"]["container"],
                    "schedule_fixture_parent_receipt",
                )
            if mutation is not None:
                record["mutation"] = mutation
            records.append(record)
            frame = {"operation_sha256": key, "result": result}
            if case_flag == "--original-d04-migration01":
                frame.update(phase=op.code, receipt_id=op.enrollment.request_id)
            scheduled_observation._write_frame(writer.fileno(), frame, deadline)
            writer.close()
        for writer in writers:
            writer.close()
        stdout, stderr = _capture(case, deadline)
        if not stdout:
            raise RuntimeError("original case bootstrap failed: " + stderr.decode()[-3000:])
        terminal = json.loads(stdout)
        digests = [
            {
                "operation": row["operation"],
                "result_sha256": runtime.digest(runtime.encode(row["result"])),
                **(
                    {"receipt_id": row["settlement"]["subject"]["request_id"]}
                    if case_flag == "--original-d04-migration01"
                    else {}
                ),
            }
            for row in records
        ]
        ok = (
            case.returncode == 0
            and terminal["scope"] == "isolated-original-case"
            and terminal["selector"]
            == {
                "--original-d-fs01": "test_b05_d_fs01_synthetic_dependency_component_controls",
                "--original-d-preimage01": (
                    "test_b05_d_preimage01_missing_component_preimage_precedes_refusal"
                ),
                "--original-d04-migration01": (
                    "test_b05_d04_migration01_synthetic_sql_bytes_are_manifest_and_runtime_joined"
                ),
            }[case_flag]
            and terminal["successful"]
            and terminal["tests_run"] == 1
            and len(records) == len(ops)
            and terminal["operations"] == digests
            and terminal["guarded_preimport"]
            and terminal["link_count"] == (1 if case_flag == "--original-d-fs01" else 0)
        )
        result = {
            "scope": "isolated-original-case",
            "success": ok,
            "profile_sha256": profile_sha,
            "case_subject_sha256": case_subject,
            "case_source_pins": source_pins,
            "supervisor_pid": os.getpid(),
            "case_pid": case.pid,
            "operations": records,
            "case_terminal": terminal,
            "case_stderr": stderr.decode(),
            "case_exit": case.returncode,
            "stdout": _stream_receipt(stdout),
            "stderr": _stream_receipt(stderr),
            "slot_binding": slot_binding,
        }
    runtime.need(all(not os.path.lexists(op.root) for op in ops), "schedule_fixture_cleanup")
    return {**result, "fixtures_removed": True}


def run_original_d_fs01(profile, *, on_read_started=None):
    """Run the original six-operation D-FS01 method in its guarded child."""
    return _run_original_case(profile, "--original-d-fs01", on_read_started=on_read_started)


def run_original_d_preimage01(profile, *, on_read_started=None):
    """Run the original two-operation D-PREIMAGE01 method in its guarded child."""
    return _run_original_case(profile, "--original-d-preimage01", on_read_started=on_read_started)


def run_original_d04_migration01(profile, *, on_read_started=None):
    """Run the original D04 SQL migration method with one held fixture and two reads."""
    return _run_original_case(
        profile, "--original-d04-migration01", on_read_started=on_read_started
    )
