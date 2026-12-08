#!/usr/bin/env python3
"""Grade the isolated trial from its raw receipts and emit only aggregate evidence."""

import argparse
import json
import re
from pathlib import Path

from verify_candidate import InvalidEvidence, check, read_json, require, response

OBSERVED = (
    "operator_setup_and_sign_in",
    "starter_organization_with_author_and_reviewer",
    "disposable_project_installed",
    "policy_team_and_mission",
    "mission_impact_classified",
    "mission_completion_recorded",
    "outcome_candidate_prepared",
    "candidate_bytes_inspected",
)
DEFERRED = (
    "evaluation_requested",
    "evaluation_recorded",
    "outcome_published",
    "outcome_saved_to_file",
    "restart_and_compare",
)
COUNTS = {"tags": 5, "show": 2, "total": 7, "unexpected": 0}
IDENTITY = "480d24e1829c13fd397ecad8d5a42a4c9addd01405e6d8ef0089908c057ec933"


def grade(root, fixture_path, journey_exit, fixture_exit):
    candidate_exit, candidate = check(root)
    report = {
        "verdict": "FAIL",
        "journey_exit": journey_exit,
        "fixture_exit": fixture_exit,
        "candidate_check_exit": candidate_exit,
        "independent_candidate_check": candidate,
        "secret_scan_export_marker": (root / ".export-safe").is_file(),
    }
    try:
        rows = read_json(root / "summary.json")["steps"]
        require(set(rows) == set(OBSERVED + DEFERRED), "unexpected_step_set")
        steps = {}
        report["steps"] = steps
        for name in OBSERVED + DEFERRED:
            status = rows[name]["status"]
            require(
                status in ("observed", "broken", "absent", "not_evaluated", "not_yet"),
                "unknown_step_status",
            )
            steps[name] = status
        for order, name in enumerate(OBSERVED + DEFERRED, 1):
            row = rows[name]
            if name in OBSERVED:
                if steps[name] != "observed":
                    report["first_stop"] = name
                    raise InvalidEvidence("step_incomplete")
                require(type(row["exit"]) is int and row["exit"] == 0, "step_exit_failed")
                require(
                    isinstance(row["commands"], list)
                    and row["commands"]
                    and all(type(c["exit"]) is int and c["exit"] == 0 for c in row["commands"]),
                    "step_command_failed",
                )
            else:
                require(
                    steps[name] == "not_yet" and row["exit"] is None and row["commands"] == [],
                    "scope_exceeded",
                )
            require(type(row["order"]) is int and row["order"] == order, "step_order_changed")

        fixture = read_json(fixture_path)
        counts = fixture["counts"]
        require(
            fixture_exit == 0
            and fixture["status"] == "pass"
            and fixture["latched"] is None
            and type(fixture["version"]) is int
            and fixture["version"] == 1
            and fixture["identityDigest"] == IDENTITY
            and counts == COUNTS
            and all(type(n) is int for n in counts.values()),
            "fixture_lifecycle_failed",
        )
        report["fixture"] = {"status": "pass", "counts": COUNTS, "identityDigest": IDENTITY}
        require(journey_exit == 0 and report["secret_scan_export_marker"], "journey_or_scan_failed")
        require(candidate_exit == 0, "candidate_verification_failed")

        preview = response(
            root, "06-completion-preview.json", "mission_completion_preview", "preview"
        )
        intent = response(
            root, "06-completion-recorded.json", "mission_completion_acknowledgement", "intent"
        )
        request = preview["request"]
        require(request["missionId"] == candidate["missionId"], "completion_mission_mismatch")
        token = preview["intentSha256"]
        require(
            isinstance(token, str)
            and re.fullmatch(r"[0-9a-f]{64}", token)
            and token == intent["intentSha256"],
            "completion_token_mismatch",
        )
        require(
            preview["conditions"] == ["The candidate document is retained and readable."]
            and [row["outcome"] for row in request["conditionResults"]] == ["not_assessed"],
            "completion_condition_changed",
        )
        report["completion"] = {
            "preview_token_matches_record": True,
            "all_not_assessed_at_completion": True,
            "condition_count": 1,
        }

        ids = []
        for role, starter_roles in (("author", ("builder", "lead")), ("reviewer", ("reviewer",))):
            prefix = f"02-starter-organization-{role}"
            activated = response(root, f"{prefix}-activated.json", "resident", "resident")
            filename = f"{prefix}-configured.json"
            configuration = response(root, filename, "resident_configuration", "configuration")
            resident = configuration["residentId"]
            require(
                isinstance(resident, str)
                and re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", resident)
                and resident == activated["id"]
                and activated["role"] in starter_roles,
                "configured_resident_mismatch",
            )
            ids.append(resident)
        require(ids[0] != ids[1], "same_resident_configured_twice")
        report["configured_residents_distinct"] = True
        report["verdict"] = "PASS"
    except InvalidEvidence as error:
        report["reason"] = str(error)
    except (OSError, KeyError, ValueError, TypeError, RecursionError, AttributeError):
        report["reason"] = "unreadable_or_malformed_evidence"
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("evidence_dir", type=Path)
    parser.add_argument("fixture_status", type=Path)
    parser.add_argument("journey_exit", type=int)
    parser.add_argument("fixture_exit", type=int)
    args = parser.parse_args()
    report = grade(args.evidence_dir, args.fixture_status, args.journey_exit, args.fixture_exit)
    print(json.dumps(report, indent=2, sort_keys=True))
    return int(report["verdict"] != "PASS")


if __name__ == "__main__":
    raise SystemExit(main())
