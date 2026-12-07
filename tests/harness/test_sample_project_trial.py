"""Controls for the offline metadata lifecycle and the independent evidence grader."""

import base64
import hashlib
import http.client
import json
import select
import subprocess
import sys
from pathlib import Path
from uuid import UUID

import pytest

TRIAL = Path(__file__).resolve().parents[2] / "scripts" / "sample_project_trial"
MODEL = "beacon-isolation-synthetic:1"
IDENTITY = "480d24e1829c13fd397ecad8d5a42a4c9addd01405e6d8ef0089908c057ec933"


@pytest.mark.parametrize("extra_request", [False, True])
def test_fixture_process_exit(tmp_path, extra_request):
    status = tmp_path / "status"
    with subprocess.Popen(
        [
            sys.executable,
            TRIAL / "provider.py",
            "--run-nonce",
            "test",
            "--port",
            "0",
            "--readiness-fd",
            "1",
            "--status-file",
            status,
        ],
        stdout=subprocess.PIPE,
    ) as fixture:
        try:
            assert select.select([fixture.stdout], [], [], 5)[0]
            ready = json.loads(fixture.stdout.readline())
            assert ready["status"] == "ready" and ready["identityDigest"] == IDENTITY
            for route in ("tags", "tags", "show", "tags", "tags", "show", "tags"):
                conn = http.client.HTTPConnection(ready["endpoint"], timeout=3)
                if route == "show":
                    conn.request(
                        "POST", "/api/show", json.dumps({"model": MODEL, "verbose": False})
                    )
                else:
                    conn.request("GET", "/api/tags")
                reply = conn.getresponse()
                assert reply.status == 200
                body = json.loads(reply.read())
                if route == "show":
                    assert body["capabilities"] == ["completion"]
                else:
                    assert body["models"][0]["name"] == MODEL
                conn.close()
            if extra_request:
                conn = http.client.HTTPConnection(ready["endpoint"], timeout=3)
                conn.request("GET", "/api/unsupported-metadata")
                assert conn.getresponse().status == 404
                conn.close()
        finally:
            fixture.terminate()
            code = fixture.wait(timeout=5)
    receipt = json.loads(status.read_text())
    assert receipt["counts"] == {
        "show": 2,
        "tags": 5,
        "unexpected": int(extra_request),
        "total": 7 + int(extra_request),
    }
    assert code == (3 if extra_request else 0)
    assert receipt["status"] == ("fail" if extra_request else "pass")


@pytest.fixture
def evidence(tmp_path):
    def save(name, value):
        (tmp_path / name).write_text(json.dumps(value))

    def response(name, kind, field, value):
        save(name, {"protocol": 1, "error": None, "result": {"kind": kind, field: value}})

    names = (
        "operator_setup_and_sign_in",
        "starter_organization_with_author_and_reviewer",
        "disposable_project_installed",
        "policy_team_and_mission",
        "mission_impact_classified",
        "mission_completion_recorded",
        "outcome_candidate_prepared",
        "candidate_bytes_inspected",
        "evaluation_requested",
        "evaluation_recorded",
        "outcome_published",
        "outcome_saved_to_file",
        "restart_and_compare",
    )
    steps = {}
    for order, name in enumerate(names, 1):
        observed = order <= 8
        steps[name] = {
            "order": order,
            "exit": 0 if observed else None,
            "status": "observed" if observed else "not_yet",
            "commands": [{"command": "test", "exit": 0}] if observed else [],
        }
    save("summary.json", {"steps": steps})
    save(
        "fixture",
        {
            "identityDigest": IDENTITY,
            "status": "pass",
            "version": 1,
            "latched": None,
            "counts": {"tags": 5, "show": 2, "total": 7, "unexpected": 0},
        },
    )
    (tmp_path / ".export-safe").touch()
    mission = str(UUID(int=1))
    response("04-policy-team-mission-mission.json", "mission", "mission", {"id": mission})
    response(
        "06-completion-preview.json",
        "mission_completion_preview",
        "preview",
        {
            "intentSha256": "a" * 64,
            "conditions": ["The candidate document is retained and readable."],
            "request": {"missionId": mission, "conditionResults": [{"outcome": "not_assessed"}]},
        },
    )
    response(
        "06-completion-recorded.json",
        "mission_completion_acknowledgement",
        "intent",
        {"intentSha256": "a" * 64},
    )
    for index, role in enumerate(("author", "reviewer"), 3):
        response(
            f"02-starter-organization-{role}-activated.json",
            "resident",
            "resident",
            {"id": str(UUID(int=index)), "role": "builder" if role == "author" else "reviewer"},
        )
        response(
            f"02-starter-organization-{role}-configured.json",
            "resident_configuration",
            "configuration",
            {"residentId": str(UUID(int=index))},
        )
    content = b"private synthetic candidate"
    pin = hashlib.sha256(content).hexdigest()
    candidate = {
        "missionId": mission,
        "manifestId": str(UUID(int=2)),
        "mediaType": "text/markdown; charset=utf-8",
        "candidateContentBytes": len(content),
    }
    for key, scheme, value in (
        ("candidateContentDigest", "beacon.raw.v1", pin),
        ("manifestDigest", "beacon.outcome.manifest.v2", "b" * 64),
        ("candidateArtifactDigest", "beacon.artifact.v1", "c" * 64),
    ):
        candidate[key] = {"algorithm": "sha256", "canonicalizer": scheme, "value": value}
    response(
        "07-candidate-prepared-prepared.json", "prepared_outcome_candidate", "candidate", candidate
    )
    response(
        "08-candidate-document-document.json",
        "outcome_candidate_document",
        "document",
        dict(candidate, candidateContentBase64=base64.b64encode(content).decode()),
    )
    return tmp_path


@pytest.mark.parametrize(
    ("name", "path", "value", "reason"),
    [
        (None, [], None, None),
        (
            "summary.json",
            ["steps", "mission_impact_classified", "status"],
            "broken",
            "step_incomplete",
        ),
        ("summary.json", ["steps", "evaluation_requested", "status"], "observed", "scope_exceeded"),
        (
            "06-completion-recorded.json",
            ["result", "intent", "intentSha256"],
            "d" * 64,
            "completion_token_mismatch",
        ),
        (
            "06-completion-preview.json",
            ["result", "preview", "request", "conditionResults", 0, "outcome"],
            "met",
            "completion_condition_changed",
        ),
        ("fixture", ["counts", "unexpected"], 1, "fixture_lifecycle_failed"),
        (
            "08-candidate-document-document.json",
            ["result", "document", "manifestId"],
            str(UUID(int=7)),
            "manifest_id_mismatch",
        ),
        (
            "08-candidate-document-document.json",
            ["result", "document", "candidateContentBytes"],
            12,
            "content_length_mismatch",
        ),
        (
            "08-candidate-document-document.json",
            ["result", "document", "candidateContentBase64"],
            base64.b64encode(b"private synthetic candidatE").decode(),
            "content_sha256_mismatch",
        ),
    ],
)
def test_grade(evidence, name, path, value, reason):
    if name:
        file = evidence / name
        data = json.loads(file.read_text())
        obj = data
        for key in path[:-1]:
            obj = obj[key]
        obj[path[-1]] = value
        file.write_text(json.dumps(data))
    proc = subprocess.run(
        [sys.executable, "-B", TRIAL / "grade.py", evidence, evidence / "fixture", "0", "0"],
        capture_output=True,
        check=False,
        timeout=5,
    )
    report = json.loads(proc.stdout)
    assert b"private synthetic candidate" not in proc.stdout
    assert b"candidateContentBase64" not in proc.stdout
    assert proc.returncode == int(reason is not None)
    if reason is None:
        assert report["verdict"] == "PASS"
        check = report["independent_candidate_check"]
        assert check["verifiedContentBytes"] == len(b"private synthetic candidate")
        assert (
            check["recomputedContentSha256"]
            == hashlib.sha256(b"private synthetic candidate").hexdigest()
        )
    else:
        assert report["verdict"] == "FAIL"
        if report["reason"] == "candidate_verification_failed":
            assert report["independent_candidate_check"]["reason"] == reason
        else:
            assert report["reason"] == reason


@pytest.mark.parametrize("change", ["invalid_uuid", "swapped_configurations", "wrong_role"])
def test_grade_rejects_wrong_resident(evidence, change):
    def replace(role, stage, field, value):
        file = evidence / f"02-starter-organization-{role}-{stage}.json"
        data = json.loads(file.read_text())
        payload = "resident" if stage == "activated" else "configuration"
        data["result"][payload][field] = value
        file.write_text(json.dumps(data))

    if change == "invalid_uuid":
        replace("author", "activated", "id", " ")
        replace("author", "configured", "residentId", " ")
    elif change == "swapped_configurations":
        replace("author", "configured", "residentId", str(UUID(int=4)))
        replace("reviewer", "configured", "residentId", str(UUID(int=3)))
    else:
        replace("author", "activated", "role", "reviewer")

    proc = subprocess.run(
        [sys.executable, "-B", TRIAL / "grade.py", evidence, evidence / "fixture", "0", "0"],
        capture_output=True,
        timeout=5,
    )
    report = json.loads(proc.stdout)
    assert proc.returncode == 1
    assert report["verdict"] == "FAIL"
    assert report["reason"] == "configured_resident_mismatch"
