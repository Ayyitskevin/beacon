"""Exercise the packaged Outcome journey without launching an AppImage.

A fake driver tests the step sequence, evidence names, digest comparison and summary.
Recovery confirmation and Starter admission exercise AppImageDriver with simulated screen
capture, OCR and input subprocesses to check which control it clicks and when it refuses input.

The digest tests are the point of the eighth step. A journey that reports the bytes are right
because two hex strings are the same LENGTH would pass every well-formed pair in the system.
"""

from __future__ import annotations

import base64
import hashlib
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]

_SPEC = importlib.util.spec_from_file_location(
    "packaged_outcome_journey", REPO / "scripts" / "packaged_outcome_journey.py"
)
journey = importlib.util.module_from_spec(_SPEC)
sys.modules["packaged_outcome_journey"] = journey
assert _SPEC.loader is not None
_SPEC.loader.exec_module(journey)

AUTHOR = "11111111-1111-4111-8111-111111111111"
REVIEWER = "22222222-2222-4222-8222-222222222222"
PROJECT = "33333333-3333-4333-8333-333333333333"
TEAM = "44444444-4444-4444-8444-444444444444"
MISSION = "55555555-5555-4555-8555-555555555555"
MANIFEST = "66666666-6666-4666-8666-666666666666"
# Two DIFFERENT owners' identities. `activate_resident` mints a ResidentLifecycleDecision; the
# activation id comes from `activate_local_model`. Configuration needs the second, never the first.
LIFECYCLE_DECISION = "77777777-7777-4777-8777-777777777777"
ACTIVATION = "88888888-8888-4888-8888-888888888888"

CONTENT = b"# Outcome candidate\n\nThe disposable journey Mission concluded.\n"
CONTENT_VALUE = hashlib.sha256(CONTENT).hexdigest()
MANIFEST_VALUE = hashlib.sha256(b"manifest").hexdigest()
ARTIFACT_VALUE = hashlib.sha256(b"artifact").hexdigest()


def _envelope(value: str, canonicalizer: str = "beacon.raw.v1") -> dict:
    return {"algorithm": "sha256", "canonicalizer": canonicalizer, "value": value}


def _prepared() -> dict:
    return {
        "missionId": MISSION,
        "appendixRequest": "policy_default",
        "appendixMode": "policy_state_not_high_impact",
        "manifestId": MANIFEST,
        "manifestDigest": _envelope(MANIFEST_VALUE, "beacon.manifest.v1"),
        "candidateArtifactDigest": _envelope(ARTIFACT_VALUE, "beacon.candidate.v1"),
        "candidateContentDigest": _envelope(CONTENT_VALUE),
        "candidateContentBytes": len(CONTENT),
        "mediaType": "text/markdown; charset=utf-8",
    }


def _document(**changes: object) -> dict:
    prepared = _prepared()
    document = {
        "missionId": MISSION,
        "manifestId": MANIFEST,
        "manifestDigest": prepared["manifestDigest"],
        "candidateArtifactDigest": prepared["candidateArtifactDigest"],
        "candidateContentDigest": prepared["candidateContentDigest"],
        "candidateContentBytes": len(CONTENT),
        "mediaType": prepared["mediaType"],
        "candidateContentBase64": base64.b64encode(CONTENT).decode("ascii"),
    }
    document.update(changes)
    return document


RESULTS: dict[str, dict] = {
    "status": {"status": {"phase": "unlocked", "workspaceAccess": True}},
    "starter_organization": {"organization": {"proposalVersion": 1, "decision": "pending"}},
    "accept_starter_organization": {"organization": {"proposalVersion": 1, "decision": "accepted"}},
    "residents": {
        "residents": [
            {"id": AUTHOR, "role": "builder", "lifecycle": "inactive", "latestDecisionId": None},
            {"id": REVIEWER, "role": "reviewer", "lifecycle": "inactive", "latestDecisionId": None},
        ]
    },
    "discover_local_models": {
        "report": {
            "status": "reachable",
            "endpoint": "127.0.0.1:11434",
            "models": [{"name": "qwen3.8:27b", "digest": "sha256:" + "0" * 64}],
        }
    },
    "inspect_local_model": {
        "review": {
            "binding": {
                "provider": "ollama",
                "endpoint": "127.0.0.1:11434",
                "modelName": "qwen3.8:27b",
                "modelDigest": "sha256:" + "0" * 64,
                "inspectionDigest": "sha256:" + "1" * 64,
            },
            "providerFeatures": ["completion"],
            "unrecognizedFeatures": [],
        }
    },
    "activate_local_model": {"activation": {"id": ACTIVATION, "state": "active"}},
    "activate_resident": {
        "resident": {"lifecycle": "active", "latestDecisionId": LIFECYCLE_DECISION}
    },
    "configure_resident": {"configuration": {"id": "configuration-1"}},
    "sample_project_status": {"status": {"installed": False}},
    "install_sample_project": {"result": {"outcome": "installed"}},
    "projects": {"projects": [{"id": PROJECT, "name": "Sample", "charterRevision": 1}]},
    "project": {"project": {"id": PROJECT, "charter": {"revision": 1}}},
    "publish_project_policy": {"policy": {"revision": 1, "charterRevision": 1}},
    "form_team": {"team": {"id": TEAM}},
    "admit_mission": {"mission": {"id": MISSION}},
    "classify_mission_impact": {"classification": {"latest": {"impact": "ordinary"}}},
    "preview_mission_completion": {"preview": {"intentSha256": "a" * 64}},
    "record_mission_completion": {"intent": {"intentSha256": "a" * 64}},
    "prepare_outcome_candidate": {"candidate": _prepared()},
    "read_outcome_candidate_document": {"document": _document()},
}


class FakeDriver:
    """Answers every journey command from a table. Records what it was asked."""

    def __init__(self, overrides: dict | None = None, exits: dict | None = None) -> None:
        self.overrides = overrides or {}
        self.exits = exits or {}
        self.asked: list[str] = []
        self.params: list[dict] = []
        self.actions: list[str] = []

    def request(self, command: str, /, **params: object) -> journey.CommandOutcome:
        self.asked.append(command)
        # Snapshot the wire payload even if the caller later reuses its nested request.
        self.params.append(json.loads(json.dumps(params)))
        if command in self.exits:
            return journey.CommandOutcome(command, self.exits[command], None, "fake refusal")
        result = json.loads(json.dumps(RESULTS[command]))
        result["kind"] = journey.COMMAND_RESULT_KIND[command]
        if command == "starter_organization" and "admit_selected_residents" in self.actions:
            result["organization"]["decision"] = "accepted"
        if command in self.overrides:
            result = self.overrides[command](result)
        return journey.CommandOutcome(command, 0, {"protocol": 1, "result": result, "error": None})

    def observe(
        self, needle: str, target: Path, *, redact_recovery_key: bool = False
    ) -> journey.CommandOutcome:
        observation = f"observe:{needle}"
        if observation in self.exits:
            return journey.CommandOutcome(observation, self.exits[observation])
        if (
            needle == "Residents in this Workspace"
            and "admit_selected_residents" not in self.actions
        ):
            return journey.CommandOutcome(observation, 1, None, "Starter form is still visible")
        target.write_bytes(b"screenshot")
        return journey.CommandOutcome(f"observe:{needle}", 0)

    def capture(self, target: Path) -> journey.CommandOutcome:
        target.write_bytes(b"screenshot")
        return journey.CommandOutcome("capture", 0)

    def act(self, action: str) -> journey.CommandOutcome:
        self.actions.append(action)
        return journey.CommandOutcome(f"act:{action}", 0)


def _run(tmp_path: Path, driver: FakeDriver) -> tuple[int, dict]:
    evidence = tmp_path / "evidence"
    evidence.mkdir(parents=True)
    status = journey.run_journey(driver, evidence, "/nowhere/Beacon.AppImage")
    return status, json.loads((evidence / "summary.json").read_text())


@pytest.fixture
def recovery_screen(tmp_path, monkeypatch, capsys):
    """Supply only the display tools. The actual driver chooses the inputs and evidence."""
    work = tmp_path / "private"
    work.mkdir(mode=0o700)
    phrase = "synthetic-passphrase-marker"
    marker = "synthetic-recovery-screen-marker"
    driver = journey.AppImageDriver(tmp_path / "data", ":123", phrase, work)
    calls = []
    raw = marker.encode()

    def configure(words, ocr_exit=0, click_exit=0):
        header = (
            "level page_num block_num par_num line_num word_num left top width height conf text"
        )
        tsv = header.replace(" ", "\t") + "\n"
        for number, (word, left, top) in enumerate([(marker, 110, 150), *words], 1):
            tsv += f"5\t1\t1\t1\t1\t{number}\t{left}\t{top}\t40\t16\t97\t{word}\n"

        def run(command, **kwargs):
            args = list(map(str, command))
            calls.append(args)
            stdout, stderr, status = b"", b"", 0
            if args[:2] == ["xdotool", "search"]:
                stdout = b"37\n"
            elif args[0] == "import":
                assert args[args.index("-window") + 1] == "37"
                image = Path(args[-1])
                assert image.is_relative_to(work)
                image.write_bytes(raw)
            elif args[0] == "tesseract":
                assert Path(args[1]).read_bytes() == raw
                assert args[2] == "stdout"
                if not kwargs.get("capture_output"):
                    assert kwargs.get("stdout") == subprocess.PIPE
                    assert kwargs.get("stderr") in (subprocess.PIPE, subprocess.DEVNULL)
                stdout, stderr, status = tsv.encode(), raw + phrase.encode(), ocr_exit
            elif args[0] == "xdotool" and "click" in args and click_exit:
                stderr, status = raw + phrase.encode(), click_exit
            elif args[0] != "xdotool":
                raise AssertionError(f"unexpected screen tool: {args[0]}")
            if kwargs.get("text"):
                stdout, stderr = stdout.decode(), stderr.decode()
            return subprocess.CompletedProcess(command, status, stdout, stderr)

        monkeypatch.setattr(subprocess, "run", run)

    def assert_private(outcome):
        captured = capsys.readouterr()
        public = repr(outcome) + captured.out + captured.err
        assert marker not in public and phrase not in public
        assert all(phrase not in arg and marker not in arg for call in calls for arg in call)

    return driver, configure, calls, assert_private


@pytest.mark.parametrize(("left", "top"), [(317, 401), (761, 269)])
def test_recovery_confirmation_clicks_the_observed_label_then_submits(recovery_screen, left, top):
    driver, configure, calls, assert_private = recovery_screen
    configure([("saved", left, top)])
    outcome = driver.act("confirm_recovery_saved")

    assert_private(outcome)
    assert outcome.exit == 0
    commands = [cmd[0] for cmd in calls]
    assert "import" in commands and "tesseract" in commands
    assert commands.index("import") < commands.index("tesseract")
    ocr_index = commands.index("tesseract")
    assert "tsv" in calls[ocr_index]
    inputs = [cmd[1:] for cmd in calls if cmd[0] == "xdotool" and cmd[1] != "search"]
    assert inputs and calls.index(["xdotool", *inputs[0]]) > ocr_index
    tokens = [arg for cmd in inputs for arg in cmd]
    click = tokens.index("click")
    assert tokens.index("mousemove") < click < tokens.index("Tab") < tokens.index("Return")
    move = tokens[tokens.index("mousemove") + 1 : click]
    assert "--window" in move and move[move.index("--window") + 1] == "37"
    assert tokens[click + 1] == "1" and tokens.count("click") == 1
    x, y = map(int, tokens[click - 2 : click])
    assert left <= x < left + 40 and top <= y < top + 16


@pytest.mark.parametrize(
    ("words", "ocr_exit"),
    [
        ([("unsaved", 317, 401)], 0),
        ([("saved", 317, 401), ("saved", 560, 400)], 0),
        ([("saved", 317, 401)], 1),
    ],
    ids=["absent", "ambiguous", "ocr-error"],
)
def test_recovery_confirmation_refuses_without_input(recovery_screen, words, ocr_exit):
    driver, configure, calls, assert_private = recovery_screen
    configure(words, ocr_exit)
    outcome = driver.act("confirm_recovery_saved")

    assert_private(outcome)
    assert outcome.exit != 0
    assert any(cmd[0] == "tesseract" for cmd in calls)
    assert all(cmd[0] != "xdotool" or cmd[1] == "search" for cmd in calls)


def test_recovery_confirmation_stops_on_failed_label_click(recovery_screen):
    driver, configure, calls, assert_private = recovery_screen
    configure([("saved", 317, 401)], click_exit=8)
    outcome = driver.act("confirm_recovery_saved")

    assert outcome.exit != 0
    assert any(cmd[0] == "xdotool" and "click" in cmd for cmd in calls)
    assert all("Tab" not in cmd and "Return" not in cmd for cmd in calls)
    assert_private(outcome)


def test_starter_screen_timeout_keeps_the_raw_recovery_image_private(
    recovery_screen, tmp_path, monkeypatch
):
    driver, configure, calls, assert_private = recovery_screen
    configure([("saved", 317, 401)])
    now = 0

    def advance_clock(_delay):
        nonlocal now
        now += 61

    monkeypatch.setattr(time, "monotonic", lambda: now)
    monkeypatch.setattr(time, "sleep", advance_clock)
    evidence = tmp_path / "evidence"
    evidence.mkdir()
    outcome = driver.observe("Build your starter organization", evidence / "unlocked.png")

    assert_private(outcome)
    assert outcome.exit != 0
    assert any(cmd[0] == "tesseract" for cmd in calls)
    assert not list(evidence.iterdir())


def test_starter_admission_clicks_the_visible_admit_control(recovery_screen):
    driver, configure, calls, assert_private = recovery_screen
    configure([("Admit", 280, 404), ("selected", 337, 404), ("Residents", 399, 404)])
    outcome = driver.act("admit_selected_residents")

    assert_private(outcome)
    assert outcome.exit == 0
    tools = [cmd[0] for cmd in calls]
    assert tools.index("import") < tools.index("tesseract")
    inputs = [cmd for cmd in calls if cmd[0] == "xdotool" and cmd[1] != "search"]
    assert inputs and calls.index(inputs[0]) > tools.index("tesseract")
    tokens = [arg for cmd in inputs for arg in cmd[1:]]
    click = tokens.index("click")
    move = tokens[tokens.index("mousemove") + 1 : click]
    assert "--window" in move and move[move.index("--window") + 1] == "37"
    x, y = map(int, move[-2:])
    assert 280 <= x < 320 and 404 <= y < 420
    assert tokens.count("click") == 1 and tokens[click + 1] == "1"
    assert "key" not in tokens and "type" not in tokens


@pytest.mark.parametrize(
    ("words", "ocr_exit"),
    [
        ([("Admitted", 280, 404)], 0),
        ([("Admit", 280, 404), ("Admit", 510, 405)], 0),
        ([("Admit", 280, 404)], 1),
    ],
    ids=["absent", "ambiguous", "ocr-error"],
)
def test_starter_admission_refuses_without_input(recovery_screen, words, ocr_exit):
    driver, configure, calls, assert_private = recovery_screen
    configure(words, ocr_exit)
    outcome = driver.act("admit_selected_residents")

    assert_private(outcome)
    assert outcome.exit != 0
    assert any(cmd[0] == "tesseract" for cmd in calls)
    assert all(cmd[0] != "xdotool" or cmd[1] == "search" for cmd in calls)


# -- the summary ------------------------------------------------------------------------------


def test_every_f5_step_exists_as_a_row_before_the_first_step_runs() -> None:
    summary = journey.new_summary("/nowhere/Beacon.AppImage")
    journey.validate_summary(summary)

    rows = summary["steps"]
    assert len(rows) == 13
    assert sorted(row["order"] for row in rows.values()) == list(range(1, 14))
    ran = {name: row["status"] for name, row in rows.items() if row["order"] <= 8}
    assert set(ran.values()) == {"not_evaluated"}


def test_the_not_yet_rows_name_the_slice_that_lands_them() -> None:
    rows = journey.new_summary("x")["steps"]
    pending = {name: row for name, row in rows.items() if row["status"] == "not_yet"}

    assert sorted(pending) == [
        "evaluation_recorded",
        "evaluation_requested",
        "outcome_published",
        "outcome_saved_to_file",
        "restart_and_compare",
    ]
    for name, row in pending.items():
        assert row["lands_in"], f"{name} does not say which slice lands it"
        assert row["exit"] is None


def test_a_row_that_grew_a_key_is_a_broken_summary() -> None:
    summary = journey.new_summary("x")
    summary["steps"]["outcome_published"]["observed_anyway"] = True

    try:
        journey.validate_summary(summary)
    except ValueError as error:
        assert "not closed" in str(error)
    else:  # pragma: no cover - the assertion above is the test
        raise AssertionError("a row outside the closed schema was accepted")


def test_evidence_names_carry_the_f5_order() -> None:
    assert journey.evidence_name(8, "candidate-document", "json") == "08-candidate-document.json"
    for bad in [(0, "a", "png"), (100, "a", "png"), (1, "Not-Kebab", "png"), (1, "a", ".png")]:
        try:
            journey.evidence_name(*bad)
        except ValueError:
            continue
        raise AssertionError(f"an invalid evidence name was accepted: {bad}")


# -- the whole journey ------------------------------------------------------------------------


def test_a_complete_journey_observes_all_eight_steps_and_records_the_digest(tmp_path: Path) -> None:
    driver = FakeDriver()

    status, summary = _run(tmp_path, driver)

    assert status == 0
    rows = summary["steps"]
    observed = {name: row["status"] for name, row in rows.items() if row["order"] <= 8}
    assert set(observed.values()) == {"observed"}, observed
    assert {name: row["status"] for name, row in rows.items() if row["order"] > 8} == {
        "evaluation_requested": "not_yet",
        "evaluation_recorded": "not_yet",
        "outcome_published": "not_yet",
        "outcome_saved_to_file": "not_yet",
        "restart_and_compare": "not_yet",
    }
    digest = rows["candidate_bytes_inspected"]["digest"]
    assert digest["recomputed_content_value"] == CONTENT_VALUE
    assert digest["candidate_content_bytes"] == len(CONTENT)
    assert driver.actions == [
        "enter_passphrase",
        "confirm_recovery_saved",
        "admit_selected_residents",
    ]
    # Every command the journey sent is named in its own step's row, with its own exit.
    ordered = sorted(rows.values(), key=lambda step: step["order"])
    named = [row["command"] for step in ordered for row in step["commands"]]
    assert driver.asked == [name for name in named if name in journey.COMMAND_RESULT_KIND]
    step_two = rows["starter_organization_with_author_and_reviewer"]
    assert [row["command"] for row in step_two["commands"]][:4] == [
        "act:admit_selected_residents",
        "observe:Residents in this Workspace",
        "starter_organization",
        "residents",
    ]
    assert "accept_starter_organization" not in driver.asked
    configured = [
        params["resident_id"]
        for command, params in zip(driver.asked, driver.params, strict=True)
        if command == "configure_resident"
    ]
    assert configured == [AUTHOR, REVIEWER]


def test_the_journey_walks_the_f5_order(tmp_path: Path) -> None:
    driver = FakeDriver()

    _run(tmp_path, driver)

    assert driver.asked == [
        "status",
        "starter_organization",
        "residents",
        "discover_local_models",
        "inspect_local_model",
        "activate_local_model",
        "activate_resident",
        "configure_resident",
        "activate_resident",
        "configure_resident",
        "sample_project_status",
        "install_sample_project",
        "projects",
        "project",
        "publish_project_policy",
        "form_team",
        "admit_mission",
        "classify_mission_impact",
        "preview_mission_completion",
        "record_mission_completion",
        "prepare_outcome_candidate",
        "read_outcome_candidate_document",
    ]


def test_step_two_requires_the_briefing_screen_before_model_discovery(tmp_path):
    driver = FakeDriver(exits={"observe:Residents in this Workspace": 1})
    status, summary = _run(tmp_path, driver)

    row = summary["steps"]["starter_organization_with_author_and_reviewer"]
    assert status == 1 and row["status"] == "absent"
    assert driver.actions[-1] == "admit_selected_residents"
    assert "discover_local_models" not in driver.asked


def test_step_two_requires_native_acceptance_even_when_briefing_is_visible(tmp_path):
    def still_pending(result):
        result["organization"]["decision"] = "pending"
        return result

    driver = FakeDriver(overrides={"starter_organization": still_pending})
    status, summary = _run(tmp_path, driver)

    row = summary["steps"]["starter_organization_with_author_and_reviewer"]
    assert status == 1 and row["status"] == "broken"
    assert "pending" in row["detail"]
    assert driver.asked[-1] == "starter_organization"


def test_step_two_rejects_one_native_resident_serving_both_roles(tmp_path):
    def duplicate_identity(result):
        result["residents"][1]["id"] = result["residents"][0]["id"]
        return result

    driver = FakeDriver(overrides={"residents": duplicate_identity})
    status, summary = _run(tmp_path, driver)

    row = summary["steps"]["starter_organization_with_author_and_reviewer"]
    assert status == 1 and row["status"] == "broken"
    assert "same Resident" in row["detail"]
    assert driver.asked[-1] == "residents"


def test_journey_publishes_the_disposable_project_team_lead_policy(tmp_path: Path) -> None:
    driver = FakeDriver()
    status, _ = _run(tmp_path, driver)

    assert status == 0
    (policy,) = [
        params
        for command, params in zip(driver.asked, driver.params, strict=True)
        if command == "publish_project_policy"
    ]
    # The native Outcome transport fixture publishes this policy before forming its Team.
    selection = policy["draft"]["teamLeadSelection"]
    assert selection["requiredCapabilities"] == ["work.coordinate_mission"]
    assert selection["trackRecordRequirements"] == [
        {"evidenceKind": "mission_outcome", "minimumCount": 1}
    ]


def test_completion_records_candidate_readback_as_not_assessed_before_preparation(tmp_path):
    reviewed_token = hashlib.sha256(b"readback condition preview").hexdigest()

    def preview(result):
        result["preview"]["intentSha256"] = reviewed_token
        return result

    driver = FakeDriver(overrides={"preview_mission_completion": preview})
    status, _ = _run(tmp_path, driver)

    assert status == 0
    admission = driver.params[driver.asked.index("admit_mission")]["draft"]
    assert admission["successConditions"] == ["The candidate document is retained and readable."]
    assert driver.asked[-4:] == [
        "preview_mission_completion",
        "record_mission_completion",
        "prepare_outcome_candidate",
        "read_outcome_candidate_document",
    ]
    reviewed = driver.params[-4]["request"]
    assert reviewed["disposition"] == "concluded"
    assert reviewed["conditionResults"] == [
        {"ordinal": 0, "outcome": "not_assessed", "support": [], "note": None}
    ]
    assert driver.params[-3] == {"request": reviewed, "reviewed_intent_sha256": reviewed_token}


def test_a_refused_step_stops_the_journey_and_leaves_later_steps_not_evaluated(
    tmp_path: Path,
) -> None:
    driver = FakeDriver(exits={"admit_mission": 1})

    status, summary = _run(tmp_path, driver)

    assert status == 1
    rows = summary["steps"]
    assert rows["policy_team_and_mission"]["status"] == "broken"
    assert rows["policy_team_and_mission"]["exit"] == 1
    assert "admit_mission exited 1" in rows["policy_team_and_mission"]["detail"]
    assert rows["mission_impact_classified"]["status"] == "not_evaluated"
    assert rows["candidate_bytes_inspected"]["status"] == "not_evaluated"
    # The commands that DID run are still named, with their own exits.
    assert [row["command"] for row in rows["policy_team_and_mission"]["commands"]] == [
        "publish_project_policy",
        "form_team",
        "admit_mission",
    ]


def test_a_result_of_the_wrong_kind_is_a_broken_step(tmp_path: Path) -> None:
    def wrong_kind(result: dict) -> dict:
        result["kind"] = "session_status"
        return result

    status, summary = _run(tmp_path, FakeDriver(overrides={"form_team": wrong_kind}))

    assert status == 1
    row = summary["steps"]["policy_team_and_mission"]
    assert row["status"] == "broken"
    assert "answered 'session_status', not 'team'" in row["detail"]


def test_a_credential_bearing_response_is_never_written_to_evidence() -> None:
    assert "begin_password_setup" in journey.REDACTED_COMMANDS
    assert "recover_with_key" in journey.REDACTED_COMMANDS
    # And no credential-bearing command is in the journey's own vocabulary at all.
    assert journey.REDACTED_COMMANDS.isdisjoint(journey.COMMAND_RESULT_KIND)


# -- the digest comparison --------------------------------------------------------------------


def test_a_digest_that_differs_only_in_bytes_is_refused() -> None:
    left = "0" * 64
    right = "0" * 63 + "1"

    assert len(left) == len(right)
    assert journey.digest_matches(left, left) is True
    assert journey.digest_matches(left, right) is False


def test_a_store_reporting_a_different_content_digest_is_refused(tmp_path: Path) -> None:
    other = hashlib.sha256(b"different bytes entirely").hexdigest()

    def relabel(result: dict) -> dict:
        result["document"]["candidateContentDigest"] = _envelope(other)
        return result

    def relabel_prepared(result: dict) -> dict:
        result["candidate"]["candidateContentDigest"] = _envelope(other)
        return result

    status, summary = _run(
        tmp_path,
        FakeDriver(
            overrides={
                "read_outcome_candidate_document": relabel,
                "prepare_outcome_candidate": relabel_prepared,
            }
        ),
    )

    assert status == 1
    row = summary["steps"]["candidate_bytes_inspected"]
    assert row["status"] == "broken"
    assert "sha256 over the retained bytes is not the content digest" in row["detail"]
    assert row["digest"] is None


def test_a_receipt_and_a_document_that_disagree_are_refused(tmp_path: Path) -> None:
    def relabel(result: dict) -> dict:
        result["document"]["candidateArtifactDigest"] = _envelope(
            hashlib.sha256(b"another artifact").hexdigest(), "beacon.candidate.v1"
        )
        return result

    status, summary = _run(
        tmp_path, FakeDriver(overrides={"read_outcome_candidate_document": relabel})
    )

    assert status == 1
    assert (
        "candidateArtifactDigest disagrees"
        in (summary["steps"]["candidate_bytes_inspected"]["detail"])
    )


def test_a_content_length_that_disagrees_with_the_store_is_refused(tmp_path: Path) -> None:
    def shorten(result: dict) -> dict:
        result["document"]["candidateContentBytes"] = len(CONTENT) - 1
        return result

    status, summary = _run(
        tmp_path, FakeDriver(overrides={"read_outcome_candidate_document": shorten})
    )

    assert status == 1
    detail = summary["steps"]["candidate_bytes_inspected"]["detail"]
    assert f"the store reports {len(CONTENT) - 1} content bytes" in detail


def test_a_non_canonical_base64_tail_is_refused() -> None:
    payload = b"beaco"  # five bytes, so the final quantum is padded with ONE "="
    canonical = base64.b64encode(payload).decode("ascii")
    assert canonical.endswith("=") and not canonical.endswith("==")
    # Same bytes, unused tail bits set: b64decode(validate=True) accepts it.
    alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
    index = alphabet.index(canonical[-2])
    # The last data character carries two unused bits; only those move.
    noncanonical = canonical[:-2] + alphabet[(index & ~3) + ((index & 3) + 1) % 4] + canonical[-1]
    assert noncanonical != canonical
    assert base64.b64decode(noncanonical, validate=True) == payload

    document = _document(candidateContentBase64=noncanonical)
    try:
        journey.decode_candidate_content(document)
    except journey.JourneyRefusal as refusal:
        assert "canonical encoding" in refusal.detail
    else:  # pragma: no cover - the assertion above is the test
        raise AssertionError("a non-canonical base64 encoding was accepted")


def test_a_digest_that_is_not_lowercase_hex_is_refused() -> None:
    for bad in [
        CONTENT_VALUE.upper(),
        CONTENT_VALUE[:-1],
        CONTENT_VALUE + "0",
        "sha256:" + CONTENT_VALUE,
    ]:
        try:
            journey.digest_matches(CONTENT_VALUE, bad)
        except journey.JourneyRefusal:
            continue
        raise AssertionError(f"a malformed digest was compared rather than refused: {bad!r}")


# -- the two Residents ------------------------------------------------------------------------


def test_the_same_resident_cannot_be_both_author_and_reviewer() -> None:
    same = [{"id": AUTHOR, "role": "builder"}, {"id": AUTHOR, "role": "reviewer"}]

    try:
        journey.select_author_and_reviewer(same)
    except journey.JourneyRefusal as refusal:
        assert refusal.status == "broken"
        assert "the same Resident" in refusal.detail
    else:  # pragma: no cover - the assertion above is the test
        raise AssertionError("one Resident was accepted as both author and reviewer")


def test_step_two_uses_the_activation_uuid_not_the_lifecycle_decision(tmp_path: Path) -> None:
    """blue's P1. The two ids come from different owners and must never be the same value."""

    def lifecycle_id_as_the_activation(result: dict) -> dict:
        result["activation"]["id"] = LIFECYCLE_DECISION
        return result

    status, summary = _run(
        tmp_path / "fault",
        FakeDriver(overrides={"activate_local_model": lifecycle_id_as_the_activation}),
    )

    assert status == 1
    row = summary["steps"]["starter_organization_with_author_and_reviewer"]
    assert row["status"] == "broken"
    assert "activation_id is the Resident lifecycle decision id" in row["detail"]
    assert LIFECYCLE_DECISION in row["detail"]

    # The CONTROL leg, in the same bar. Without it this asserts only that something refused, and a
    # production change that sends the lifecycle id would satisfy it for the wrong reason -- which
    # is what the first version of this test did, until the mutant showed it passing.
    control, _ = _run(tmp_path / "control", FakeDriver())
    assert control == 0


def test_step_two_configures_against_an_absent_configuration_predecessor(tmp_path: Path) -> None:
    """`expected_decision_id` is the latest CONFIGURATION predecessor, absent on a new Resident."""
    driver = FakeDriver()

    status, _ = _run(tmp_path, driver)

    assert status == 0
    configures = [
        params
        for command, params in zip(driver.asked, driver.params, strict=True)
        if command == "configure_resident"
    ]
    assert len(configures) == 2
    for params in configures:
        assert params["expected_decision_id"] is None
        assert params["activation_id"] == ACTIVATION


def test_an_ambiguous_local_model_host_is_refused_not_guessed() -> None:
    two = [{"name": "a", "digest": "sha256:0"}, {"name": "b", "digest": "sha256:1"}]

    try:
        journey.select_local_model(two, None)
    except journey.JourneyRefusal as refusal:
        assert refusal.status == "absent"
        assert "offers 2, not one" in refusal.detail
    else:  # pragma: no cover - the assertion above is the test
        raise AssertionError("an ambiguous host was silently resolved")

    assert journey.select_local_model(two, "b")["name"] == "b"


def test_command_fields_are_sent_in_snake_case(tmp_path: Path) -> None:
    """`LocalCommand` has no `rename_all_fields`, so its own fields stay snake_case on the wire."""
    driver = FakeDriver()

    _run(tmp_path, driver)

    sent = {key for params in driver.params for key in params}
    assert sent, "the journey sent no parameters at all"
    # A camelCase key differs from its own lowercase; a snake_case one does not.
    assert [key for key in sorted(sent) if key != key.lower()] == []
    for expected in ("model_name", "expected_digest", "activation_id", "expected_decision_id"):
        assert expected in sent, expected


def test_a_roster_with_no_reviewer_is_absent_not_broken() -> None:
    try:
        journey.select_author_and_reviewer([{"id": AUTHOR, "role": "builder"}])
    except journey.JourneyRefusal as refusal:
        assert refusal.status == "absent"
    else:  # pragma: no cover - the assertion above is the test
        raise AssertionError("a roster with no reviewer was accepted")


# -- the entry point's argument refusals ------------------------------------------------------


def _isolated(tmp_path: Path) -> Path:
    root = tmp_path / "checkout"
    (root / "scripts").mkdir(parents=True)
    for name in (
        "packaged-outcome-journey",
        "packaged_outcome_journey.py",
        "clean-host-first-run-state",
        "clean-host-first-run-band.py",
    ):
        destination = root / "scripts" / name
        shutil.copy2(REPO / "scripts" / name, destination)
        destination.chmod(0o755)
    return root


def _entry(root: Path, *arguments: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [str(root / "scripts" / "packaged-outcome-journey"), *arguments],
        cwd=root,
        env=dict(os.environ),
        capture_output=True,
        text=True,
        check=False,
    )


def test_an_absent_appimage_refuses_with_exit_2(tmp_path: Path) -> None:
    root = _isolated(tmp_path)

    result = _entry(root, str(tmp_path / "absent.AppImage"), str(tmp_path / "evidence"))

    assert result.returncode == 2
    assert "AppImage is absent" in result.stderr
    assert not (tmp_path / "evidence").exists()


def test_a_non_executable_appimage_refuses_with_exit_2(tmp_path: Path) -> None:
    root = _isolated(tmp_path)
    appimage = tmp_path / "Beacon.AppImage"
    appimage.write_bytes(b"not executable\n")
    appimage.chmod(0o644)

    result = _entry(root, str(appimage), str(tmp_path / "evidence"))

    assert result.returncode == 2
    assert "is not executable" in result.stderr
    assert not (tmp_path / "evidence").exists()


def test_an_existing_evidence_directory_refuses_with_exit_2(tmp_path: Path) -> None:
    root = _isolated(tmp_path)
    appimage = tmp_path / "Beacon.AppImage"
    appimage.write_bytes(b"#!/bin/sh\nexit 0\n")
    appimage.chmod(0o755)
    evidence = tmp_path / "evidence"
    evidence.mkdir()

    result = _entry(root, str(appimage), str(evidence))

    assert result.returncode == 2
    assert "evidence directory already exists" in result.stderr


def test_wrong_argument_count_refuses_with_exit_2(tmp_path: Path) -> None:
    root = _isolated(tmp_path)

    result = _entry(root, str(tmp_path / "one"))

    assert result.returncode == 2
    assert "usage: scripts/packaged-outcome-journey" in result.stderr


# -- startup at the executable boundary (no account setup or provider) -----------------------


def _startup_entry(tmp_path: Path, mode: str = "delayed") -> subprocess.CompletedProcess[str]:
    root = _isolated(tmp_path)
    commands = tmp_path / "bin"
    commands.mkdir()
    # Compress only the polling interval at the external clock boundary. Service startup
    # below still happens asynchronously; timeout cases need not spend 20 seconds asleep.
    polling_sleep = commands / "sleep"
    polling_sleep.write_text("#!/bin/sh\nexec /bin/sleep 0.005\n")
    polling_sleep.chmod(0o755)

    def executable(name: str, body: str) -> Path:
        path = commands / name
        path.write_text(f"#!{sys.executable}\n" + body)
        path.chmod(0o755)
        return path

    # These processes stand in for the external X server and packaged application. Readiness
    # is delayed independently of the wrapper's polling implementation.
    server = """import os, pathlib, time
state = pathlib.Path(os.environ['STARTUP_STATE'])
mode = os.environ['STARTUP_MODE']
"""
    executable(
        "Xvfb",
        server
        + """(state / 'display.pid').write_text(str(os.getpid()))
if mode == 'dead-display':
    raise SystemExit(7)
time.sleep(0.2)
if mode != 'never-display':
    (state / 'display-ready').touch()
os.execl('/bin/sleep', 'sleep', '60')
""",
    )
    appimage = executable(
        "Beacon.AppImage",
        server
        + """(state / 'app.pid').write_text(str(os.getpid()))
(state / 'private-home').write_text(os.environ['HOME'])
if not (state / 'display-ready').exists():
    raise SystemExit(8)
if mode == 'dead-app':
    raise SystemExit(9)
time.sleep(0.2)
if mode != 'never-window':
    (state / 'window-ready').touch()
os.execl('/bin/sleep', 'sleep', '60')
""",
    )
    executable(
        "xdpyinfo",
        server + "raise SystemExit(0 if (state / 'display-ready').exists() else 1)\n",
    )
    executable(
        "xdotool",
        server
        + """if not (state / 'window-ready').exists():
    raise SystemExit(1)
print('123')
""",
    )
    executable(
        "python3",
        "import os, sys, pathlib\n"
        # Only intercept the driver process, leaving the actual secret scanner running.
        + f"if sys.argv[1] == '-':\n    os.execv({sys.executable!r}, sys.argv)\n"
        + """state = pathlib.Path(os.environ['STARTUP_STATE'])
(state / 'driver-started').touch()
if not (state / 'display-ready').exists() or not (state / 'window-ready').exists():
    print('driver reached before startup was ready', file=sys.stderr)
    raise SystemExit(42)
print('driver reached ready window')
""",
    )
    result = subprocess.run(
        [
            str(root / "scripts" / "packaged-outcome-journey"),
            str(appimage),
            str(tmp_path / "evidence"),
        ],
        cwd=root,
        env={
            **os.environ,
            "PATH": f"{commands}:{os.environ['PATH']}",
            "STARTUP_STATE": str(tmp_path),
            "STARTUP_MODE": mode,
        },
        capture_output=True,
        text=True,
        check=False,
        timeout=35,
    )
    # Successful and failed startup must both reap the disposable processes and private store.
    for pid_file in (tmp_path / "display.pid", tmp_path / "app.pid"):
        if pid_file.exists():
            try:
                os.kill(int(pid_file.read_text()), 0)
            except ProcessLookupError:
                pass
            else:
                raise AssertionError(f"startup process survived cleanup: {pid_file.name}")
    private_home = tmp_path / "private-home"
    if private_home.exists():
        assert not Path(private_home.read_text()).exists(), "private startup store survived cleanup"
    return result


def test_wrapper_waits_for_delayed_display_and_window_before_driver(tmp_path: Path) -> None:
    result = _startup_entry(tmp_path)

    assert result.returncode == 0, result.stderr
    assert "driver reached ready window" in result.stdout
    assert (tmp_path / "evidence" / ".export-safe").exists()


def test_wrapper_reports_dead_display_without_starting_app_or_driver(tmp_path: Path) -> None:
    result = _startup_entry(tmp_path, "dead-display")

    assert result.returncode == 1
    assert "Xvfb exited before startup was ready (exit 7)" in result.stderr
    assert not (tmp_path / "app.pid").exists()
    assert not (tmp_path / "driver-started").exists()
    assert not (tmp_path / "evidence" / ".export-safe").exists()


def test_wrapper_reports_dead_app_without_starting_driver(tmp_path: Path) -> None:
    result = _startup_entry(tmp_path, "dead-app")

    assert result.returncode == 1
    assert "AppImage exited before startup was ready (exit 9)" in result.stderr
    assert not (tmp_path / "driver-started").exists()
    assert not (tmp_path / "evidence" / ".export-safe").exists()


def test_wrapper_times_out_live_app_without_a_mapped_window(tmp_path: Path) -> None:
    result = _startup_entry(tmp_path, "never-window")

    assert result.returncode == 1
    assert "Beacon window readiness timed out" in result.stderr
    assert not (tmp_path / "driver-started").exists()
    assert not (tmp_path / "evidence" / ".export-safe").exists()


def test_wrapper_times_out_live_display_without_starting_app(tmp_path: Path) -> None:
    result = _startup_entry(tmp_path, "never-display")

    assert result.returncode == 1
    assert "X display readiness timed out" in result.stderr
    assert not (tmp_path / "app.pid").exists()
    assert not (tmp_path / "driver-started").exists()
    assert not (tmp_path / "evidence" / ".export-safe").exists()
