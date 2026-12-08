"""Guardian-owned, create-only WAL for a bounded qualification invocation.

This records local evidence and recovery state. It is not a containment boundary:
the caller must keep the journal directory outside disposable fixtures and must
not pass its descriptor or path to the qualified child.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import stat
from dataclasses import dataclass

SCHEMA = "pbdep.guardian-journal.v1"
MAX_EVENTS = 128
MAX_RECORD_BYTES = 8192
_ZERO_HASH = "0" * 64
_TOKEN = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\Z")
_HEX_SHA256 = re.compile(r"[0-9a-f]{64}\Z")
_HEAD = re.compile(r"(?:[0-9a-f]{40}|[0-9a-f]{64})\Z")
_JOURNAL_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\Z")
_EVENT_FILE = re.compile(r"event-([0-9]{6})\.json\Z")
_STAGE_FILE = re.compile(r"\.stage-([0-9a-f]{32})\Z")
_FAILURES = frozenset(
    {
        "cleanup_failed",
        "journal_io",
        "launch_failed",
        "observation_mismatch",
        "protocol_error",
        "reader_refused",
        "reader_timeout",
        "supervisor_interrupted",
        "worker_exit_nonzero",
    }
)
_ROLES = frozenset({"qualification", "reader"})
_RESOURCE_FIXED = frozenset(
    {
        "qualification_process",
        "reader_process",
        "qualification_stdin_pipe",
        "qualification_stdout_pipe",
        "reader_stdin_pipe",
        "reader_stdout_pipe",
        "pidfd",
        "fixture_tree",
        "root_fd",
        "terminal_fd",
    }
)
_DIRECTORY_HANDLE = re.compile(r"directory_fd_(?:[0-5][0-9]|6[0-3])\Z")


class JournalError(Exception):
    """Closed error vocabulary; messages never include paths or record data."""

    def __init__(self, code: str):
        self.code = code
        super().__init__(code)


def _canonical(value: object) -> bytes:
    return json.dumps(
        value,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=True,
        allow_nan=False,
    ).encode("ascii")


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate_key")
        result[key] = value
    return result


def _reject_constant(_value):
    raise ValueError("invalid_constant")


def _exact_keys(value, keys: set[str]) -> bool:
    return type(value) is dict and set(value) == keys


def _token(value: object) -> bool:
    return type(value) is str and _TOKEN.fullmatch(value) is not None


def _digest(value: object) -> bool:
    return type(value) is str and _HEX_SHA256.fullmatch(value) is not None


def _path(value: object) -> str:
    try:
        result = os.fspath(value)
    except TypeError as exc:
        raise JournalError("path_invalid") from exc
    if (
        type(result) is not str
        or not result
        or "\0" in result
        or not os.path.isabs(result)
        or os.path.normpath(result) != result
    ):
        raise JournalError("path_invalid")
    return result


def _open_directory_path(path: str) -> int:
    """Open every component without following a symlink."""
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    current = os.open("/", flags)
    try:
        for component in path.split("/"):
            if not component:
                continue
            next_fd = os.open(component, flags, dir_fd=current)
            os.close(current)
            current = next_fd
        info = os.fstat(current)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o022:
            raise JournalError("parent_directory_untrusted")
        result = current
        current = -1
        return result
    except JournalError:
        raise
    except OSError as exc:
        raise JournalError("directory_open") from exc
    finally:
        if current >= 0:
            os.close(current)


def _open_journal_directory(parent_fd: int, name: str) -> int:
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    try:
        fd = os.open(name, flags, dir_fd=parent_fd)
    except OSError as exc:
        raise JournalError("journal_open") from exc
    try:
        info = os.fstat(fd)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
            raise JournalError("journal_directory_untrusted")
        return fd
    except BaseException:
        os.close(fd)
        raise


@dataclass(frozen=True)
class SubjectPin:
    """Small, path-free identity supplied by the trusted qualification runner."""

    run_id: str
    invocation_id: str
    candidate_head: str
    overlay_sha256: str
    profile_sha256: str
    selector_id: str

    def __post_init__(self):
        if (
            not _token(self.run_id)
            or not _token(self.invocation_id)
            or type(self.candidate_head) is not str
            or _HEAD.fullmatch(self.candidate_head) is None
            or not _digest(self.overlay_sha256)
            or not _digest(self.profile_sha256)
            or not _token(self.selector_id)
        ):
            raise JournalError("subject_invalid")

    def as_dict(self) -> dict[str, str]:
        return {
            "run_id": self.run_id,
            "invocation_id": self.invocation_id,
            "candidate_head": self.candidate_head,
            "overlay_sha256": self.overlay_sha256,
            "profile_sha256": self.profile_sha256,
            "selector_id": self.selector_id,
        }

    @classmethod
    def from_mapping(cls, value: object) -> SubjectPin:
        keys = {
            "run_id",
            "invocation_id",
            "candidate_head",
            "overlay_sha256",
            "profile_sha256",
            "selector_id",
        }
        if not _exact_keys(value, keys):
            raise JournalError("subject_invalid")
        try:
            return cls(**value)
        except TypeError as exc:
            raise JournalError("subject_invalid") from exc


@dataclass(frozen=True)
class Recovery:
    """Read-only view of the valid journal prefix and any unresolved tail."""

    identity: dict[str, str]
    integrity: str
    record_count: int
    last_record_sha256: str | None
    application_result: str
    application_result_recorded: bool
    primary_failure: dict[str, str | None]
    settlement: dict[str, object]
    children: tuple[dict[str, object], ...]
    handles: tuple[dict[str, object], ...]
    orphan_staging: bool
    tail_error: str | None

    def as_dict(self) -> dict[str, object]:
        return {
            "identity": dict(self.identity),
            "integrity": self.integrity,
            "record_count": self.record_count,
            "last_record_sha256": self.last_record_sha256,
            "application_result": self.application_result,
            "application_result_recorded": self.application_result_recorded,
            "primary_failure": dict(self.primary_failure),
            "settlement": dict(self.settlement),
            "children": [dict(row) for row in self.children],
            "handles": [dict(row) for row in self.handles],
            "orphan_staging": self.orphan_staging,
            "tail_error": self.tail_error,
        }


def _new_state() -> dict[str, object]:
    return {
        "prepared": False,
        "launch_intent": False,
        "children": {},
        "handles": {},
        "primary_failure": None,
        "application_result": None,
        "settlement": None,
    }


def _resource_id(value: object) -> bool:
    return type(value) is str and (
        value in _RESOURCE_FIXED or _DIRECTORY_HANDLE.fullmatch(value) is not None
    )


def _resource_observed(resource: str, state: dict[str, object]) -> bool:
    if resource in {"qualification_process", "reader_process"}:
        return resource.removesuffix("_process") in state["children"]
    if resource in {"root_fd", "terminal_fd"} or _DIRECTORY_HANDLE.fullmatch(resource):
        return resource in state["handles"]
    if resource.startswith("qualification_") and resource.endswith("_pipe"):
        return "qualification" in state["children"]
    if resource.startswith("reader_") and resource.endswith("_pipe"):
        return "reader" in state["children"]
    if resource == "pidfd":
        return bool(state["children"])
    if resource == "fixture_tree":
        return "root_fd" in state["handles"]
    return False


def _validate_event(state: dict[str, object], event: object, data: object):
    if type(event) is not str or type(data) is not dict or state["settlement"] is not None:
        raise JournalError("event_transition")
    changed = {key: (dict(value) if type(value) is dict else value) for key, value in state.items()}
    if event == "invocation_prepared":
        if state["prepared"] or state["children"] or not _exact_keys(data, {"journal_version"}):
            raise JournalError("event_transition")
        if type(data["journal_version"]) is not int or data["journal_version"] != 1:
            raise JournalError("event_data_invalid")
        changed["prepared"] = True
    elif event == "launch_intent":
        if (
            not state["prepared"]
            or state["launch_intent"]
            or state["application_result"] is not None
            or not _exact_keys(data, set())
        ):
            raise JournalError("event_transition")
        changed["launch_intent"] = True
    elif event == "child_started":
        if (
            not state["launch_intent"]
            or state["application_result"] is not None
            or not _exact_keys(data, {"role", "pid", "start_ticks"})
        ):
            raise JournalError("event_transition")
        role, pid, ticks = data["role"], data["pid"], data["start_ticks"]
        if (
            type(role) is not str
            or role not in _ROLES
            or role in state["children"]
            or type(pid) is not int
            or not 1 < pid <= 2**31 - 1
            or type(ticks) is not int
            or not 0 < ticks <= 2**63 - 1
        ):
            raise JournalError("event_data_invalid")
        changed["children"][role] = {"pid": pid, "start_ticks": ticks}
    elif event == "handle_opened":
        if (
            not state["prepared"]
            or state["application_result"] is not None
            or not _exact_keys(data, {"handle_id", "device", "inode"})
        ):
            raise JournalError("event_transition")
        handle_id, device, inode = data["handle_id"], data["device"], data["inode"]
        if handle_id != "root_fd" and "reader" not in state["children"]:
            raise JournalError("event_transition")
        if (
            not _resource_id(handle_id)
            or (
                handle_id not in {"root_fd", "terminal_fd"}
                and _DIRECTORY_HANDLE.fullmatch(handle_id) is None
            )
            or handle_id in state["handles"]
            or type(device) is not int
            or not 0 <= device <= 2**63 - 1
            or type(inode) is not int
            or not 0 < inode <= 2**63 - 1
        ):
            raise JournalError("event_data_invalid")
        changed["handles"][handle_id] = {"device": device, "inode": inode}
    elif event == "primary_failure":
        if (
            not state["prepared"]
            or state["primary_failure"] is not None
            or state["application_result"] is not None
            or not _exact_keys(data, {"code"})
            or type(data["code"]) is not str
            or data["code"] not in _FAILURES
        ):
            raise JournalError(
                "event_transition" if state["primary_failure"] is not None else "event_data_invalid"
            )
        changed["primary_failure"] = data["code"]
    elif event == "application_result":
        outcome = data.get("outcome") if _exact_keys(data, {"outcome"}) else None
        if (
            not state["prepared"]
            or state["application_result"] is not None
            or not state["launch_intent"]
            or type(outcome) is not str
            or outcome not in {"success", "failure", "unknown"}
            or (outcome == "failure" and state["primary_failure"] is None)
            or (outcome == "success" and state["primary_failure"] is not None)
        ):
            raise JournalError("event_transition")
        changed["application_result"] = outcome
    elif event == "settlement":
        if state["application_result"] is None or not _exact_keys(
            data, {"status", "settled_resources", "outstanding_resources"}
        ):
            raise JournalError("event_transition")
        status = data["status"]
        settled = data["settled_resources"]
        outstanding = data["outstanding_resources"]
        if (
            type(status) is not str
            or status not in {"complete", "incomplete", "unknown"}
            or type(settled) is not list
            or type(outstanding) is not list
            or len(settled) > 128
            or len(outstanding) > 128
            or any(not _resource_id(item) for item in settled + outstanding)
            or len(set(settled)) != len(settled)
            or len(set(outstanding)) != len(outstanding)
            or set(settled) & set(outstanding)
            or (status == "complete" and outstanding)
            or (status == "incomplete" and not outstanding)
        ):
            raise JournalError("event_data_invalid")
        observed = set(state["handles"]) | {f"{role}_process" for role in state["children"]}
        accounted = set(settled) | set(outstanding)
        if not observed <= accounted or any(
            not _resource_observed(resource, state) for resource in accounted
        ):
            raise JournalError("event_settlement_missing_resource")
        changed["settlement"] = {
            "status": status,
            "settled_resources": sorted(settled),
            "outstanding_resources": sorted(outstanding),
        }
    else:
        raise JournalError("event_unknown")
    return changed


def _recovery_from_state(
    pin: SubjectPin,
    state: dict[str, object],
    *,
    integrity: str,
    record_count: int,
    last_hash: str | None,
    orphan_staging: bool,
    tail_error: str | None,
) -> Recovery:
    application = state["application_result"]
    failure = state["primary_failure"]
    settlement = state["settlement"]
    if failure is not None:
        primary = {"status": "recorded", "code": failure}
    elif application is None or application == "unknown":
        primary = {"status": "unknown", "code": None}
    else:
        primary = {"status": "none_recorded", "code": None}
    settle = (
        dict(settlement)
        if settlement is not None
        else {
            "status": "unknown",
            "settled_resources": [],
            "outstanding_resources": [],
        }
    )
    children = tuple(
        {"role": role, **details} for role, details in sorted(state["children"].items())
    )
    handles = tuple(
        {"handle_id": handle_id, **details}
        for handle_id, details in sorted(state["handles"].items())
    )
    return Recovery(
        identity=pin.as_dict(),
        integrity=integrity,
        record_count=record_count,
        last_record_sha256=last_hash,
        application_result=application or "unknown",
        application_result_recorded=application is not None,
        primary_failure=primary,
        settlement=settle,
        children=children,
        handles=handles,
        orphan_staging=orphan_staging,
        tail_error=tail_error,
    )


class GuardianJournal:
    """Single-writer WAL with no-clobber publication and read-only recovery."""

    def __init__(self, directory_fd: int, name: str, pin: SubjectPin):
        self._directory_fd = directory_fd
        self._name = name
        self._pin = pin
        self._state = _new_state()
        self._sequence = 0
        self._previous_sha256: str | None = None
        self._poisoned = False

    @classmethod
    def create(cls, parent_directory, name: str, pin: SubjectPin) -> GuardianJournal:
        """Create one private journal directory and durably publish its first record.

        ``parent_directory`` must be a guardian-owned durable location outside
        the disposable fixture and child lifetime. The unique ``name`` is
        create-only; an existing journal is never reopened for writing.
        """
        if type(name) is not str or _JOURNAL_NAME.fullmatch(name) is None:
            raise JournalError("journal_name_invalid")
        if not isinstance(pin, SubjectPin):
            raise JournalError("subject_invalid")
        parent_fd = _open_directory_path(_path(parent_directory))
        directory_fd = -1
        try:
            try:
                os.mkdir(name, 0o700, dir_fd=parent_fd)
            except FileExistsError as exc:
                raise JournalError("journal_exists") from exc
            except OSError as exc:
                raise JournalError("journal_create") from exc
            try:
                os.fsync(parent_fd)
            except OSError as exc:
                raise JournalError("parent_sync_uncertain") from exc
            directory_fd = _open_journal_directory(parent_fd, name)
            journal = cls(directory_fd, name, pin)
            directory_fd = -1
            try:
                journal._append("invocation_prepared", {"journal_version": 1})
            except BaseException:
                journal.close()
                raise
            return journal
        finally:
            if directory_fd >= 0:
                os.close(directory_fd)
            os.close(parent_fd)

    @classmethod
    def recover(cls, parent_directory, name: str, expected: SubjectPin) -> Recovery:
        """Verify the immutable published prefix without modifying the journal."""
        if type(name) is not str or _JOURNAL_NAME.fullmatch(name) is None:
            raise JournalError("journal_name_invalid")
        if not isinstance(expected, SubjectPin):
            raise JournalError("subject_invalid")
        parent_fd = _open_directory_path(_path(parent_directory))
        try:
            directory_fd = _open_journal_directory(parent_fd, name)
        finally:
            os.close(parent_fd)
        try:
            return cls._recover_fd(directory_fd, expected)
        finally:
            os.close(directory_fd)

    @classmethod
    def _recover_fd(cls, directory_fd: int, expected: SubjectPin) -> Recovery:
        try:
            names = os.listdir(directory_fd)
        except OSError as exc:
            raise JournalError("journal_list") from exc
        event_files: list[tuple[int, str]] = []
        staging: dict[str, tuple[int, int]] = {}
        tail_error = None
        integrity = "verified"
        for name in names:
            event_match = _EVENT_FILE.fullmatch(name)
            stage_match = _STAGE_FILE.fullmatch(name)
            if event_match:
                event_files.append((int(event_match.group(1)), name))
            elif stage_match:
                try:
                    info = os.stat(name, dir_fd=directory_fd, follow_symlinks=False)
                except OSError:
                    integrity, tail_error = "invalid", "staging_stat"
                    continue
                if (
                    not stat.S_ISREG(info.st_mode)
                    or info.st_uid != os.geteuid()
                    or stat.S_IMODE(info.st_mode) != 0o600
                    or info.st_nlink not in (1, 2)
                ):
                    integrity, tail_error = "invalid", "staging_shape"
                staging[name] = (info.st_dev, info.st_ino)
            else:
                integrity, tail_error = "invalid", "unexpected_entry"
        event_files.sort()
        if len(event_files) > MAX_EVENTS:
            event_files = event_files[:MAX_EVENTS]
            integrity, tail_error = "invalid", "event_limit"
        state = _new_state()
        expected_sequence = 1
        previous_hash = None
        record_count = 0
        last_hash = None
        if not event_files and integrity != "invalid":
            integrity, tail_error = "incomplete", "prepared_record_missing"
        for sequence, filename in event_files:
            if sequence != expected_sequence:
                integrity, tail_error = "invalid", "sequence_gap"
                break
            try:
                record, _raw, link_count = cls._read_record(directory_fd, filename, staging)
            except JournalError as exc:
                integrity, tail_error = "invalid", exc.code
                break
            required = {
                "schema",
                "sequence",
                "subject",
                "previous_sha256",
                "event",
                "data",
                "record_sha256",
            }
            if not _exact_keys(record, required):
                integrity, tail_error = "invalid", "record_shape"
                break
            body = {key: record[key] for key in required if key != "record_sha256"}
            digest = hashlib.sha256(_canonical(body)).hexdigest()
            if (
                record["schema"] != SCHEMA
                or type(record["sequence"]) is not int
                or record["sequence"] != sequence
                or record["subject"] != expected.as_dict()
                or record["previous_sha256"] != previous_hash
                or not _digest(record["record_sha256"])
                or record["record_sha256"] != digest
            ):
                integrity, tail_error = "invalid", "record_binding"
                break
            try:
                state = _validate_event(state, record["event"], record["data"])
            except JournalError as exc:
                integrity, tail_error = "invalid", exc.code
                break
            previous_hash = digest
            last_hash = digest
            record_count += 1
            expected_sequence += 1
            if link_count == 2:
                tail_error = tail_error or "published_stage_link"
        orphan_staging = bool(staging)
        if orphan_staging and integrity == "verified":
            integrity, tail_error = "incomplete", tail_error or "staging_artifact"
        elif orphan_staging and integrity == "incomplete":
            tail_error = tail_error or "staging_artifact"
        return _recovery_from_state(
            expected,
            state,
            integrity=integrity,
            record_count=record_count,
            last_hash=last_hash,
            orphan_staging=orphan_staging,
            tail_error=tail_error,
        )

    @staticmethod
    def _read_record(directory_fd: int, name: str, staging: dict[str, tuple[int, int]]):
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC
        try:
            fd = os.open(name, flags, dir_fd=directory_fd)
        except OSError as exc:
            raise JournalError("record_open") from exc
        try:
            info = os.fstat(fd)
            identity = (info.st_dev, info.st_ino)
            linked_stage_count = sum(value == identity for value in staging.values())
            if (
                not stat.S_ISREG(info.st_mode)
                or info.st_uid != os.geteuid()
                or stat.S_IMODE(info.st_mode) != 0o600
                or info.st_nlink not in (1, 2)
                or (info.st_nlink == 1 and linked_stage_count != 0)
                or (info.st_nlink == 2 and linked_stage_count != 1)
                or info.st_size <= 0
                or info.st_size > MAX_RECORD_BYTES
            ):
                raise JournalError("record_file_shape")
            chunks = []
            remaining = info.st_size
            while remaining:
                try:
                    chunk = os.read(fd, min(4096, remaining))
                except OSError as exc:
                    raise JournalError("record_read") from exc
                if not chunk:
                    raise JournalError("record_short_read")
                chunks.append(chunk)
                remaining -= len(chunk)
            raw = b"".join(chunks)
            if os.fstat(fd).st_size != info.st_size:
                raise JournalError("record_changed")
        finally:
            os.close(fd)
        try:
            record = json.loads(
                raw.decode("ascii"),
                object_pairs_hook=_unique_object,
                parse_constant=_reject_constant,
            )
            if _canonical(record) != raw:
                raise ValueError("noncanonical")
        except (UnicodeError, ValueError, TypeError, json.JSONDecodeError) as exc:
            raise JournalError("record_encoding") from exc
        return record, raw, info.st_nlink

    def _append(self, event: str, data: dict[str, object]):
        if self._directory_fd < 0:
            raise JournalError("journal_closed")
        if self._poisoned:
            raise JournalError("journal_poisoned")
        if self._sequence >= MAX_EVENTS:
            raise JournalError("event_limit")
        try:
            next_state = _validate_event(self._state, event, data)
        except JournalError:
            raise
        sequence = self._sequence + 1
        body = {
            "schema": SCHEMA,
            "sequence": sequence,
            "subject": self._pin.as_dict(),
            "previous_sha256": self._previous_sha256,
            "event": event,
            "data": data,
        }
        digest = hashlib.sha256(_canonical(body)).hexdigest()
        raw = _canonical({**body, "record_sha256": digest})
        if len(raw) > MAX_RECORD_BYTES:
            raise JournalError("record_limit")
        final_name = f"event-{sequence:06d}.json"
        temp_name = None
        fd = -1
        published = False
        for _ in range(4):
            temp_name = f".stage-{os.urandom(16).hex()}"
            try:
                fd = os.open(
                    temp_name,
                    os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                    0o600,
                    dir_fd=self._directory_fd,
                )
                break
            except FileExistsError:
                continue
            except OSError as exc:
                self._poisoned = True
                raise JournalError("stage_create") from exc
        if fd < 0:
            self._poisoned = True
            raise JournalError("stage_collision")
        try:
            view = memoryview(raw)
            offset = 0
            while offset < len(view):
                try:
                    written = os.write(fd, view[offset:])
                except OSError as exc:
                    raise JournalError("stage_write") from exc
                if written <= 0:
                    raise JournalError("stage_short_write")
                offset += written
            try:
                os.fsync(fd)
            except OSError as exc:
                raise JournalError("stage_sync") from exc
            os.close(fd)
            fd = -1
            try:
                os.link(
                    temp_name,
                    final_name,
                    src_dir_fd=self._directory_fd,
                    dst_dir_fd=self._directory_fd,
                    follow_symlinks=False,
                )
            except FileExistsError as exc:
                raise JournalError("event_exists") from exc
            except OSError as exc:
                raise JournalError("event_publish") from exc
            published = True
            try:
                os.fsync(self._directory_fd)
            except OSError as exc:
                self._poisoned = True
                raise JournalError("publish_sync_uncertain") from exc
            try:
                os.unlink(temp_name, dir_fd=self._directory_fd)
                os.fsync(self._directory_fd)
            except OSError as exc:
                self._poisoned = True
                raise JournalError("stage_cleanup_uncertain") from exc
        except JournalError:
            if not published:
                try:
                    os.unlink(temp_name, dir_fd=self._directory_fd)
                    os.fsync(self._directory_fd)
                except FileNotFoundError:
                    pass
                except OSError:
                    self._poisoned = True
            else:
                self._poisoned = True
            raise
        finally:
            if fd >= 0:
                os.close(fd)
        self._sequence = sequence
        self._previous_sha256 = digest
        self._state = next_state

    def record_launch_intent(self):
        self._append("launch_intent", {})

    def record_child_started(self, role: str, pid: int, start_ticks: int):
        self._append(
            "child_started",
            {"role": role, "pid": pid, "start_ticks": start_ticks},
        )

    def record_handle_opened(self, handle_id: str, device: int, inode: int):
        self._append(
            "handle_opened",
            {"handle_id": handle_id, "device": device, "inode": inode},
        )

    def record_primary_failure(self, code: str):
        self._append("primary_failure", {"code": code})

    def record_application_result(self, outcome: str):
        self._append("application_result", {"outcome": outcome})

    def record_settlement(
        self,
        status: str,
        *,
        settled_resources=(),
        outstanding_resources=(),
    ):
        if (
            type(settled_resources) not in (list, tuple)
            or type(outstanding_resources) not in (list, tuple)
            or any(not _resource_id(item) for item in settled_resources)
            or any(not _resource_id(item) for item in outstanding_resources)
        ):
            raise JournalError("event_data_invalid")
        self._append(
            "settlement",
            {
                "status": status,
                "settled_resources": sorted(settled_resources),
                "outstanding_resources": sorted(outstanding_resources),
            },
        )

    def close(self):
        if self._directory_fd >= 0:
            fd = self._directory_fd
            self._directory_fd = -1
            os.close(fd)

    def __enter__(self):
        if self._directory_fd < 0:
            raise JournalError("journal_closed")
        return self

    def __exit__(self, _kind, _value, _traceback):
        self.close()
