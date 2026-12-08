"""Run the frozen SQ3/SQ4 roster in order with separate guarded workers."""

import base64
import hashlib
import os
import re
import subprocess
import sys
import time
from pathlib import Path

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

from scripts.qualification.pbdep import original_case, runtime
from scripts.qualification.pbdep.tests import checks


def _ordinary(profile, ordinal, names, deadline):
    raw = runtime.encode(profile)
    digest = hashlib.sha256(raw).hexdigest()
    command = [
        original_case.scheduled_observation.PYTHON,
        "-I",
        "-S",
        "-B",
        str(Path(checks.__file__).resolve()),
        "--ordinary-batch",
        str(ordinal),
        "--profile-sha256",
        digest,
        "--profile-b64",
        base64.b64encode(raw).decode("ascii"),
    ]
    child = subprocess.Popen(
        command,
        cwd=profile["cwd"],
        env=profile["environment"],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        umask=0o077,
    )
    try:
        stdout, stderr = original_case._capture(child, deadline)
    finally:
        original_case._stop(child)
    terminal = checks._strict_profile_json(stdout.splitlines()[-1])
    runtime.need(
        terminal["schema_version"] == "pbdep.synthetic-runner-terminal.v2"
        and terminal["profile"]
        == {"expected_sha256": digest, "raw_sha256": digest, "validated": True}
        and terminal["slot"] == profile["slot"]
        and terminal["supervised_batch"] == ordinal
        and terminal["selectors_planned"] == names
        and terminal["selectors_declared"] == profile["selectors"]
        and terminal["root_receipt"] == profile["root_receipt"]
        and terminal["link_count"] == 0,
        "ordinary_worker_receipt",
    )
    return {
        "pid": child.pid,
        "exit": child.returncode,
        "stdout": original_case._stream_receipt(stdout),
        "stderr": original_case._stream_receipt(stderr),
        "terminal": terminal,
    }


def _head(profile):
    root = str(Path(__file__).resolve().parents[3])
    runtime.need(root == profile["source_root"], "supervisor_source")
    git = ["/usr/bin/git", "-C", root]
    subprocess.run(
        [*git, "diff", "--quiet", "HEAD", "--", "scripts/qualification/pbdep"],
        check=True,
        env=profile["environment"],
        timeout=10,
    )
    head = (
        subprocess.check_output(
            [*git, "rev-parse", "--verify", "HEAD"], env=profile["environment"], timeout=10
        )
        .decode("ascii")
        .strip()
    )
    runtime.need(re.fullmatch("[0-9a-f]{40}", head), "supervisor_candidate")
    return head


def run_slot(profile, *, on_read_started=None, on_event=None, profile_raw=None):
    """Run a single official roster. The caller retains a separate aggregate deadline."""
    deadline = time.monotonic_ns() + 300_000_000_000
    raw = runtime.encode(profile) if profile_raw is None else profile_raw
    digest = hashlib.sha256(raw).hexdigest()
    parsed, _, sources, data, runtimes = checks._validate_runner_profile(raw, digest)
    runtime.need(parsed == profile, "supervisor_input")
    checks._verify_profile_pins((*sources, *data, *runtimes))
    slot = profile["slot"]
    schedule = checks.supervised_schedule(slot)
    runtime.need(
        profile["hardlink_allowance"]
        == {"slot": slot, "control_id": "B05-D21-INODE01", "max_calls": 1},
        "supervisor_d21_authority",
    )
    candidate = _head(profile)
    planned = profile["selectors"]
    record = {
        "schema_version": "pbdep.supervised-slot.v1",
        "slot": slot,
        "profile_sha256": digest,
        "candidate_head": candidate,
        "supervisor_pid": os.getpid(),
        "outcome": "FAIL",
        "selectors_planned": list(planned),
        "attempted_selectors": [],
        "returned_selectors": [],
        "unattempted_selectors": list(planned),
        "unknown_selectors": [],
        "batches": [],
        "link_count": 0,
        "link_count_known": True,
    }
    try:
        for ordinal, (mode, names) in enumerate(schedule):
            runtime.need(time.monotonic_ns() < deadline, "supervisor_deadline")
            batch = {"index": ordinal, "mode": mode, "selectors": names}
            record["batches"].append(batch)
            if on_event is not None:
                on_event({"index": ordinal, "mode": mode, "selectors": tuple(names)})
            # Dispatch does not establish that unittest reached or returned from a method.
            # Only a validated worker terminal resolves this provisional coverage.
            record["unknown_selectors"] = names
            if mode == "--original-d-fs01":
                record["link_count_known"] = False
            if mode == "ordinary":
                worker = _ordinary(
                    {**profile, "hardlink_allowance": None}, ordinal, names, deadline
                )
                batch["worker"] = worker
                terminal = worker["terminal"]
                attempted = terminal["attempted_selectors"]
                returned = terminal["returned_selectors"]
                successful = worker["exit"] == 0 and terminal["outcome"] == "SUCCESS"
                count = terminal["link_count"]
            else:
                binding = {
                    "candidate_head": candidate,
                    "slot": slot,
                    "profile_sha256": digest,
                    "case": mode,
                    "selector": names[0],
                    "index": ordinal,
                }
                dfs = mode == "--original-d-fs01"
                worker_profile = profile if dfs else {**profile, "hardlink_allowance": None}
                worker = original_case._run_original_case(
                    worker_profile,
                    mode,
                    on_read_started=on_read_started if dfs else None,
                    slot_binding=binding,
                    slot_deadline=deadline,
                )
                batch["worker"] = worker
                terminal = worker["case_terminal"]
                runtime.need(terminal["selector"] == names[0], "supervisor_case_identity")
                attempted = terminal["attempted_selectors"]
                returned = terminal["returned_selectors"]
                count = terminal["link_count"]
                successful = (
                    worker["success"]
                    and worker["fixtures_removed"]
                    and worker["case_exit"] == 0
                    and count == int(dfs)
                )
            runtime.need(
                attempted == names[: len(attempted)] and returned == attempted[: len(returned)],
                "supervisor_coverage",
            )
            runtime.need(type(count) is int and count >= 0, "supervisor_link_receipt")
            record["unknown_selectors"] = []
            record["link_count_known"] = True
            record["attempted_selectors"].extend(attempted)
            record["returned_selectors"].extend(returned)
            record["link_count"] += count
            runtime.need(successful and returned == names, "supervisor_worker_failed")
        runtime.need(
            record["returned_selectors"] == planned
            and record["link_count"] == 1
            and time.monotonic_ns() < deadline,
            "supervisor_completion",
        )
        record["outcome"] = "SUCCESS"
    except (
        RuntimeError,
        ValueError,
        OSError,
        subprocess.SubprocessError,
        KeyError,
        IndexError,
        TypeError,
    ) as error:
        record["error"] = {"type": type(error).__name__, "detail": str(error)[:1024]}
    covered = len(record["attempted_selectors"]) + len(record["unknown_selectors"])
    record["unattempted_selectors"] = planned[covered:]
    return record


def main(argv):
    if len(argv) != 2:
        raise ValueError("expected profile file and SHA-256")
    with open(argv[0], "rb") as source:
        raw = source.read(262145)
    runtime.need(
        len(raw) <= 262144 and hashlib.sha256(raw).hexdigest() == argv[1], "supervisor_input_digest"
    )
    record = run_slot(checks._strict_profile_json(raw), profile_raw=raw)
    output = runtime.encode(record)
    runtime.need(len(output) <= 4 * 1024 * 1024, "supervisor_terminal_size")
    sys.stdout.buffer.write(output)
    sys.stdout.buffer.flush()
    return 0 if record["outcome"] == "SUCCESS" else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
