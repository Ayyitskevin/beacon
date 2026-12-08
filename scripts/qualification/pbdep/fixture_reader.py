"""Supervisor-owned, one-shot Landlock reader for one enrolled fixture dependency."""

import ctypes
import errno
import fcntl
import hashlib
import json
import os
import re
import select
import stat
import struct
import subprocess
import sys
import time
from dataclasses import asdict, dataclass
from pathlib import Path

PYTHON = "/usr/bin/python3.14"
MAX_SECONDS = 5.0
MAX_BYTES = 16 * 1024 * 1024
MAX_FRAME = 128 * 1024
MAX_COMPONENTS = 64
PATH_FLAGS = os.O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC
DIR_FLAGS = PATH_FLAGS | os.O_DIRECTORY
FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
ID = re.compile(r"[A-Za-z0-9_.-]{1,96}")
SHA = re.compile(r"[0-9a-f]{64}")
BOOT = """\
import hashlib, sys
from pathlib import Path
path, pin, *args = sys.argv[1:]
with Path(path).open("rb") as stream:
    raw = stream.read(131073)
if len(raw) > 131072 or hashlib.sha256(raw).hexdigest() != pin:
    raise SystemExit(2)
sys.argv = [path, *args]
__file__ = path
exec(compile(raw, path, "exec"))
"""


@dataclass(frozen=True)
class Enrollment:
    request_id: str
    candidate_head: str
    slot: str
    case_id: str
    root_path: str
    raw_token: str
    canonical_relative: str
    expected_sha256: str
    manifest_sha256: str


class ReaderError(Exception):
    """An enrollment, transport or worker-settlement failure."""

    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


class Refusal(ReaderError):
    def __init__(self, reason, provenance=None, context=None):
        super().__init__(reason)
        self.provenance = provenance
        self.context = context


class SupervisorDisconnected(Exception):
    """The enrolled request lost its supervisor before the read could continue."""


def require(condition, reason):
    if not condition:
        raise Refusal(reason)


def encode(value):
    return json.dumps(value, separators=(",", ":"), ensure_ascii=True).encode("ascii") + b"\n"


def unique_pairs(pairs):
    value = dict(pairs)
    require(len(value) == len(pairs), "protocol_error")
    return value


def decode(raw):
    return json.loads(raw, object_pairs_hook=unique_pairs)


def token_parts(e):
    require(
        type(e.raw_token) is str
        and 0 < len(e.raw_token) <= 512
        and type(e.canonical_relative) is str
        and 0 < len(e.canonical_relative) <= 512,
        "enrollment_invalid",
    )
    parts = e.raw_token.split("/")
    require(len(parts) <= MAX_COMPONENTS, "enrollment_invalid")
    stack = []
    for part in parts:
        require(
            part not in ("", ".") and "\x00" not in part and len(os.fsencode(part)) <= 255,
            "enrollment_invalid",
        )
        if part == "..":
            require(stack, "enrollment_invalid")
            stack.pop()
        else:
            stack.append(part)
    require(stack and "/".join(stack) == e.canonical_relative, "enrollment_invalid")
    return parts


def validate(e):
    require(type(e) is Enrollment, "enrollment_invalid")
    require(
        all(type(v) is str and ID.fullmatch(v) for v in (e.request_id, e.slot, e.case_id))
        and type(e.candidate_head) is str
        and re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", e.candidate_head)
        and all(type(v) is str and SHA.fullmatch(v) for v in (e.expected_sha256, e.manifest_sha256))
        and type(e.root_path) is str
        and e.root_path.startswith("/")
        and not e.root_path.startswith("//")
        and e.root_path != "/"
        and "\x00" not in e.root_path
        and len(os.fsencode(e.root_path)) <= 4095
        and os.path.normpath(e.root_path) == e.root_path,
        "enrollment_invalid",
    )
    return token_parts(e)


def stamp(info):
    return (
        info.st_dev,
        info.st_ino,
        info.st_mode,
        info.st_uid,
        info.st_nlink,
        info.st_size,
        info.st_mtime_ns,
        info.st_ctime_ns,
    )


def identity(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_uid)


def meta_fd(fd, *, directory):
    require(
        type(fd) is int and fd >= 3 and fcntl.fcntl(fd, fcntl.F_GETFL) & os.O_PATH,
        "enrollment_invalid",
    )
    info = os.fstat(fd)
    require((stat.S_ISDIR if directory else stat.S_ISREG)(info.st_mode), "enrollment_invalid")
    return info


def entry(fd, name):
    return os.stat(name, dir_fd=fd, follow_symlinks=False)


def root_entry(anchor, basename):
    try:
        return entry(anchor, basename)
    except FileNotFoundError:
        raise Refusal("dependency_root_drift") from None


def metadata(info, path):
    return {
        "path": path,
        "dev": str(info.st_dev),
        "ino": str(info.st_ino),
        "mode": str(stat.S_IMODE(info.st_mode)),
        "uid": str(info.st_uid),
    }


def install_landlock(terminal):
    require(sys.platform == "linux" and os.uname().machine == "x86_64", "confinement_unavailable")
    libc = ctypes.CDLL(None, use_errno=True)

    def call(fn, *args):
        if (value := fn(*args)) < 0:
            raise OSError(ctypes.get_errno(), "Landlock setup failed")
        return value

    # Stock Mickey x86_64 UAPI. ABI 5 covers truncate and device ioctl;
    # the second attribute handles TCP bind/connect with no rules granting either.
    abi = call(libc.syscall, 444, None, 0, 1)
    require(abi >= 5, "confinement_unavailable")
    config = (ctypes.c_uint64 * 2)((1 << 16) - 1, 3)
    rules = call(libc.syscall, 444, ctypes.byref(config), ctypes.sizeof(config), 0)
    try:
        if terminal is not None:
            # The kernel's path-beneath UAPI is packed: u64 rights, s32 FD.
            rule = ctypes.create_string_buffer(struct.pack("=Qi", 1 << 2, terminal))
            call(libc.syscall, 445, rules, 1, ctypes.byref(rule), 0)
        call(libc.prctl, 38, 1, 0, 0, 0)  # PR_SET_NO_NEW_PRIVS
        call(libc.syscall, 446, rules, 0)
    finally:
        os.close(rules)
    return {"landlock_abi": abi, "file_rule": terminal is not None}


class Handles:
    def __init__(self, *fds):
        self.fds = [fd for fd in fds if fd is not None]

    def open(self, parent, name, flags):
        fd = os.open(name, flags, dir_fd=parent)
        self.fds.append(fd)
        return fd

    def close(self):
        failed = False
        for fd in reversed(self.fds):
            try:
                os.close(fd)
            except OSError:
                failed = True
        self.fds.clear()
        return not failed


@dataclass(frozen=True)
class Edge:
    parent: int
    name: str
    child: int
    info: os.stat_result


class Walk:
    def __init__(self, enrollment, anchor, root, root_pin, deadline, handles):
        self.enrollment = enrollment
        self.anchor = anchor
        self.anchor_pin = identity(os.fstat(anchor))
        self.root = root
        self.root_pin = root_pin
        self.basename = os.path.basename(enrollment.root_path)
        self.deadline = deadline
        self.handles = handles
        self.edges = []

    def check(self):
        require(time.monotonic_ns() < self.deadline, "dependency_walk_bound")
        require(
            identity(os.fstat(self.anchor)) == self.anchor_pin
            and stamp(os.fstat(self.root)) == self.root_pin
            and stamp(root_entry(self.anchor, self.basename)) == self.root_pin,
            "dependency_root_drift",
        )
        for edge in self.edges:
            try:
                observed = entry(edge.parent, edge.name)
            except FileNotFoundError:
                raise Refusal("dependency_directory_drift") from None
            require(
                stamp(observed) == stamp(os.fstat(edge.child)) == stamp(edge.info),
                "dependency_directory_drift",
            )

    def parent(self, parts, *, witness_absence):
        stack = []
        traversed = []
        for name in parts:
            self.check()
            if name == "..":
                stack.pop()
                continue
            parent = stack[-1].child if stack else self.root
            path = os.path.join(self.enrollment.root_path, *(edge.name for edge in stack))
            try:
                info = entry(parent, name)
            except FileNotFoundError as exc:
                if not witness_absence or exc.errno != errno.ENOENT or exc.filename != name:
                    raise
                self.check()
                observed = os.fstat(parent)
                raise Refusal(
                    "dependency_missing_component",
                    "verified-missing-component",
                    {
                        "raw_token": self.enrollment.raw_token,
                        "component": name,
                        "parent_path": path,
                        "parent_dev": str(observed.st_dev),
                        "parent_ino": str(observed.st_ino),
                        "errno": errno.ENOENT,
                    },
                ) from None
            require(
                stat.S_ISDIR(info.st_mode) and info.st_dev == self.root_pin[0],
                "dependency_directory",
            )
            child = self.handles.open(parent, name, DIR_FLAGS)
            require(stamp(os.fstat(child)) == stamp(info), "dependency_directory_drift")
            edge = Edge(parent, name, child, info)
            self.edges.append(edge)
            stack.append(edge)
            traversed.append(metadata(info, os.path.join(path, name)))
        self.check()
        return (stack[-1].child if stack else self.root), traversed


def observe(e, walk, pieces, terminal):
    require(pieces[-1] != "..", "dependency_terminal")
    parent, traversed = walk.parent(pieces[:-1], witness_absence=True)
    leaf = pieces[-1]
    info = entry(parent, leaf)
    require(
        stat.S_ISREG(info.st_mode)
        and info.st_nlink == 1
        and 0 <= info.st_size <= MAX_BYTES
        and info.st_dev == walk.root_pin[0],
        "dependency_terminal",
    )
    require(terminal is not None, "terminal_not_enrolled")
    initial = stamp(info)
    require(stamp(os.fstat(terminal)) == initial, "dependency_observation_drift")

    # An independent canonical descriptor walk verifies the binding before any bytes are read.
    canonical = e.canonical_relative.split("/")
    canonical_parent, _ = walk.parent(canonical[:-1], witness_absence=False)
    require(stamp(entry(canonical_parent, canonical[-1])) == initial, "dependency_canonical_join")
    walk.check()
    fd = walk.handles.open(parent, leaf, FILE_FLAGS)

    def verify_terminal():
        walk.check()
        require(
            stamp(os.fstat(fd))
            == stamp(os.fstat(terminal))
            == stamp(entry(parent, leaf))
            == initial,
            "dependency_file_drift",
        )

    verify_terminal()
    digest = hashlib.sha256()
    count = 0
    while True:
        verify_terminal()
        chunk = os.read(fd, 1 if count == 0 else min(1024 * 1024, MAX_BYTES + 1 - count))
        if not chunk:
            break
        count += len(chunk)
        require(count <= MAX_BYTES, "dependency_file_bound")
        digest.update(chunk)
        if count == 1:
            # Keep the content descriptor held until its supervisor acknowledges custody.
            # The acknowledgement cannot supply input to the traversal or choose another file.
            emit({"event": "first_byte", "subject": subject(e)})
            ack = read_frame(sys.stdin.fileno(), walk.deadline, 1024)
            if ack is None:
                raise SupervisorDisconnected
            require(ack == {"continue": e.request_id}, "protocol_error")
    verify_terminal()
    require(count == info.st_size, "dependency_file_drift")
    require(
        stamp(entry(canonical_parent, canonical[-1])) == initial
        and digest.hexdigest() == e.expected_sha256,
        "dependency_canonical_join",
    )
    file = metadata(info, os.path.join(e.root_path, e.canonical_relative))
    file.update(
        sha256=digest.hexdigest(),
        size=str(info.st_size),
        mtime_ns=str(info.st_mtime_ns),
        nlink=str(info.st_nlink),
    )
    return {
        "root": metadata(os.fstat(walk.root), e.root_path),
        "traversed": traversed,
        "file": file,
        "raw_token": e.raw_token,
        "canonical_relative": e.canonical_relative,
        "manifest_sha256": e.manifest_sha256,
    }


def pipe_read(fd, deadline, count):
    remaining = (deadline - time.monotonic_ns()) / 1_000_000_000
    require(remaining > 0 and select.select([fd], [], [], remaining)[0], "reader_timeout")
    return os.read(fd, count)


def read_frame(fd, deadline, limit=MAX_FRAME):
    raw = bytearray()
    while len(raw) <= limit:
        chunk = pipe_read(fd, deadline, min(4096, limit + 1 - len(raw)))
        if not chunk:
            require(not raw, "protocol_error")
            return None
        raw.extend(chunk)
        require(len(raw) <= limit, "protocol_error")
        if b"\n" in raw:
            require(raw.endswith(b"\n") and raw.count(b"\n") == 1, "protocol_error")
            return decode(raw)
    raise Refusal("protocol_error")


def emit(reply):
    frame = encode(reply)
    require(len(frame) <= MAX_FRAME, "protocol_error")
    sys.stdout.buffer.write(frame)
    sys.stdout.buffer.flush()


def subject(e):
    return {key: getattr(e, key) for key in ("request_id", "candidate_head", "slot", "case_id")}


def reply(e, confinement, error=None, result=None):
    return {
        "outcome": "ok" if error is None else "refused",
        "reason": None if error is None else error.reason,
        "provenance": None if error is None else error.provenance,
        "context": None if error is None else error.context,
        "observation": result,
        "subject": subject(e),
        "confinement": confinement,
    }


def check_terminal_enrollment(e, walk, terminal):
    if terminal is None:
        return
    canonical = e.canonical_relative.split("/")
    expected = stamp(meta_fd(terminal, directory=False))
    parent, _ = walk.parent(canonical[:-1], witness_absence=False)
    require(stamp(entry(parent, canonical[-1])) == expected, "dependency_observation_drift")


def close_ambient_fds(held):
    # The stock interpreter's dynamic loader can retain a library FD even
    # with close_fds=True. Landlock cannot revoke already opened file data.
    keep = {0, 1, 2, *held}
    for name in os.listdir("/proc/self/fd"):
        fd = int(name)
        if fd not in keep:
            try:
                os.close(fd)
            except OSError as exc:
                # listdir includes its own already-closed enumeration FD.
                if exc.errno != errno.EBADF:
                    raise


def serve(wire):
    e = Enrollment(**wire["enrollment"])
    anchor, root, terminal = (wire[key] for key in ("anchor_fd", "root_fd", "terminal_fd"))
    deadline = wire["deadline_ns"]
    handles = Handles(anchor, root, terminal)
    pieces = validate(e)
    confinement = None
    result = None
    error = None
    sent_ready = False
    cancelled = False
    try:
        meta_fd(anchor, directory=True)
        meta_fd(root, directory=True)
        walk = Walk(e, anchor, root, tuple(wire["root_stamp"]), deadline, handles)
        walk.check()
        check_terminal_enrollment(e, walk, terminal)
        try:
            close_ambient_fds(handles.fds)
            confinement = install_landlock(terminal)
        except OSError:
            raise Refusal("confinement_unavailable") from None
        emit({"event": "ready", "subject": subject(e), "confinement": confinement})
        sent_ready = True
        try:
            request = read_frame(sys.stdin.fileno(), deadline, 1024)
        except Refusal as exc:
            if exc.reason != "reader_timeout":
                raise
            request = None
        cancelled = request is None
        if not cancelled:
            require(request == {"request_id": e.request_id}, "unidentified_request")
            result = observe(e, walk, pieces, terminal)
    except SupervisorDisconnected:
        cancelled = True
    except Refusal as exc:
        error = exc
    except OSError:
        error = Refusal("dependency_walk_io", "io-exception")
    finally:
        if not handles.close():
            original = None if error is None else error.reason
            error = Refusal("cleanup_failed", "close-error", {"primary_reason": original})
            result = None
    if not sent_ready:
        emit({"event": "startup_error", "reason": error.reason})
        return 2
    if not cancelled or error is not None:
        emit(reply(e, confinement, error, result))
    return 0


class Reader:
    """The supervisor's single-use request channel and worker custody."""

    def __init__(self, process, enrollment, root_pin, deadline):
        self._process = process
        self._enrollment = enrollment
        self._root_pin = root_pin
        self._deadline = deadline
        self._closed = False
        self.confinement = None

    @property
    def pid(self):
        """The exact worker PID for the supervisor's separate custody journal."""
        return self._process.pid

    def __enter__(self):
        require(not self._closed, "enrollment_closed")
        return self

    def __exit__(self, _kind, _value, _trace):
        self.close()

    def _wait(self, *, kill):
        if kill and self._process.poll() is None:
            self._process.kill()
        try:
            code = self._process.wait(timeout=1)
        except subprocess.TimeoutExpired:
            raise ReaderError("worker_unsettled") from None
        self._process.stdout.close()
        return code

    def _abort(self):
        self._closed = True
        try:
            self._process.stdin.close()
        except BrokenPipeError:
            pass
        finally:
            self._wait(kill=True)

    def _abort_after(self, primary):
        try:
            self._abort()
        except (OSError, ReaderError) as cleanup:
            raise ReaderError("worker_unsettled") from BaseExceptionGroup(
                "reader interrupted and cleanup failed", [primary, cleanup]
            )

    def close(self):
        if not self._closed:
            self._closed = True
            try:
                self._process.stdin.close()
                code = self._wait(kill=False)
            except BaseException as exc:
                self._abort_after(exc)
                raise
            require(code == 0, "protocol_error")

    def read(self, request_id, *, on_read_started=None):
        require(not self._closed, "enrollment_closed")
        self._closed = True
        try:
            if type(request_id) is not str or not ID.fullmatch(request_id):
                request_id = None
            require(time.monotonic_ns() < self._deadline, "reader_timeout")
            self._process.stdin.write(encode({"request_id": request_id}))
            self._process.stdin.flush()
            fd = self._process.stdout.fileno()
            result = read_frame(fd, self._deadline)
            if result == {"event": "first_byte", "subject": subject(self._enrollment)}:
                require(request_id == self._enrollment.request_id, "protocol_error")
                if on_read_started is not None:
                    on_read_started(self.pid)
                require(time.monotonic_ns() < self._deadline, "reader_timeout")
                self._process.stdin.write(encode({"continue": request_id}))
                self._process.stdin.flush()
                result = read_frame(fd, self._deadline)
            self._process.stdin.close()
            require(
                type(result) is dict
                and result.get("subject") == subject(self._enrollment)
                and result.get("confinement") == self.confinement
                and result.get("outcome") in ("ok", "refused"),
                "protocol_error",
            )
            require(pipe_read(fd, self._deadline, 1) == b"", "protocol_error")
            code = self._wait(kill=False)
            require(code == 0, "protocol_error")
        except BaseException as exc:
            self._abort_after(exc)
            if isinstance(exc, (OSError, ValueError)):
                raise ReaderError("protocol_error") from exc
            raise

        # The bounded worker uses only descriptor-relative fixture operations.
        # The supervisor rechecks the evidence path after the worker has settled.
        try:
            if result["outcome"] == "ok" or result["provenance"] == "verified-missing-component":
                path = Path(self._enrollment.root_path)
                require(
                    path.resolve(strict=True) == path and stamp(path.lstat()) == self._root_pin,
                    "dependency_root_drift",
                )
        except (Refusal, OSError):
            result = reply(self._enrollment, self.confinement, Refusal("dependency_root_drift"))
        result["settlement"] = {"worker_exit": code, "response_eof": True}
        return result


def start(
    enrollment, *, anchor_fd, root_fd, terminal_fd=None, timeout=MAX_SECONDS, worker_sha256=None
):
    """Start one confined worker using the supervisor's independently held handles."""
    validate(enrollment)
    require(type(timeout) in (int, float) and 0 < timeout <= MAX_SECONDS, "enrollment_invalid")
    try:
        meta_fd(anchor_fd, directory=True)
        root = meta_fd(root_fd, directory=True)
        if terminal_fd is not None:
            meta_fd(terminal_fd, directory=False)
        inherited = (
            (anchor_fd, root_fd) if terminal_fd is None else (anchor_fd, root_fd, terminal_fd)
        )
        require(len(inherited) == len(set(inherited)), "enrollment_invalid")
        basename = os.path.basename(enrollment.root_path)
        root_pin = stamp(root)
        fixture = Path(enrollment.root_path)
        require(
            fixture.resolve(strict=True) == fixture
            and stamp(root_entry(anchor_fd, basename)) == root_pin
            and stamp(fixture.lstat()) == root_pin,
            "dependency_root_drift",
        )
        source = Path(__file__).resolve(strict=True)
        with source.open("rb") as stream:
            raw = stream.read(MAX_FRAME + 1)
        require(len(raw) <= MAX_FRAME, "protocol_error")
        source_hash = hashlib.sha256(raw).hexdigest()
        require(worker_sha256 is None or source_hash == worker_sha256, "worker_pin_mismatch")
        deadline = time.monotonic_ns() + int(timeout * 1_000_000_000)
        wire = {
            "enrollment": asdict(enrollment),
            "anchor_fd": anchor_fd,
            "root_fd": root_fd,
            "terminal_fd": terminal_fd,
            "root_stamp": root_pin,
            "deadline_ns": deadline,
        }
        process = subprocess.Popen(
            [
                PYTHON,
                "-I",
                "-S",
                "-B",
                "-c",
                BOOT,
                str(source),
                source_hash,
                encode(wire).decode("ascii"),
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            cwd="/",
            env={"LC_ALL": "C"},
            pass_fds=inherited,
            umask=0o077,
        )
    except OSError as exc:
        raise ReaderError("enrollment_invalid") from exc
    reader = Reader(process, enrollment, root_pin, deadline)
    try:
        frame = read_frame(process.stdout.fileno(), deadline, 4096)
        require(type(frame) is dict, "protocol_error")
        if frame.get("event") == "startup_error":
            raise ReaderError(frame["reason"])
        require(
            frame.get("event") == "ready" and frame.get("subject") == subject(enrollment),
            "protocol_error",
        )
        confinement = frame["confinement"]
        require(
            type(confinement.get("landlock_abi")) is int
            and confinement["landlock_abi"] >= 5
            and confinement.get("file_rule") is (terminal_fd is not None),
            "confinement_unavailable",
        )
        reader.confinement = confinement
        return reader
    except BaseException as exc:
        reader._abort_after(exc)
        if isinstance(exc, (OSError, ValueError, KeyError, AttributeError)):
            raise ReaderError("protocol_error") from exc
        raise


if __name__ == "__main__":
    raise SystemExit(serve(decode(sys.argv[1])))
