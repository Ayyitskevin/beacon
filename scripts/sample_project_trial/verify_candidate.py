#!/usr/bin/env python3
"""Independently check the three saved Beacon responses. Exit 0 PASS, 1 FAIL, 2 UNRUN."""

import base64
import binascii
import hashlib
import json
import re
import sys
from pathlib import Path
from uuid import UUID

MISSION = "04-policy-team-mission-mission.json"
PREPARED = "07-candidate-prepared-prepared.json"
DOCUMENT = "08-candidate-document-document.json"
DIGESTS = {
    "manifestDigest": "beacon.outcome.manifest.v2",
    "candidateArtifactDigest": "beacon.artifact.v1",
    "candidateContentDigest": "beacon.raw.v1",
}
MEDIA_TYPE = "text/markdown; charset=utf-8"


class InvalidEvidence(Exception):
    """Use only closed reason strings in this exception."""


def require(condition, reason):
    if not condition:
        raise InvalidEvidence(reason)


def unique_keys(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, "duplicate_json_key")
        result[key] = value
    return result


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique_keys)


def response(root, filename, kind, field):
    envelope = read_json(root / filename)
    require(isinstance(envelope, dict), "invalid_envelope")
    require(type(envelope["protocol"]) is int and envelope["protocol"] == 1, "wrong_protocol")
    require(envelope["error"] is None, "supervisor_refusal")
    result = envelope["result"]
    require(isinstance(result, dict) and result.get("kind") == kind, "wrong_response_kind")
    require(isinstance(result[field], dict), "invalid_payload")
    return result[field]


def verify(root):
    if not (root / DOCUMENT).is_file():
        summary = root / "summary.json"
        if summary.is_file():
            row = read_json(summary)["steps"]["candidate_bytes_inspected"]
            require(row["status"] == "not_evaluated", "missing_attempted_readback")
        return 2, {"verdict": "UNRUN", "reason": "no_candidate_document_response"}

    mission = response(root, MISSION, "mission", "mission")
    prepared = response(root, PREPARED, "prepared_outcome_candidate", "candidate")
    document = response(root, DOCUMENT, "outcome_candidate_document", "document")
    mission_id = mission["id"]
    manifest_id = prepared["manifestId"]
    for value in (mission_id, manifest_id):
        require(isinstance(value, str) and str(UUID(value)) == value, "invalid_identity")
    require(mission_id == prepared["missionId"] == document["missionId"], "mission_id_mismatch")
    require(manifest_id == document["manifestId"], "manifest_id_mismatch")
    require(prepared["mediaType"] == document["mediaType"] == MEDIA_TYPE, "wrong_media_type")

    pins = {}
    for name, canonicalizer in DIGESTS.items():
        pin = prepared[name]
        require(pin == document[name], "digest_envelope_mismatch")
        require(
            isinstance(pin, dict) and set(pin) == {"algorithm", "canonicalizer", "value"},
            "invalid_digest_envelope",
        )
        require(
            pin["algorithm"] == "sha256" and pin["canonicalizer"] == canonicalizer,
            "wrong_digest_scheme",
        )
        value = pin["value"]
        require(isinstance(value, str) and re.fullmatch(r"[0-9a-f]{64}", value), "invalid_sha256")
        pins[name] = value

    encoded = document["candidateContentBase64"]
    require(isinstance(encoded, str), "invalid_base64")
    try:
        content = base64.b64decode(encoded, validate=True)
    except (ValueError, binascii.Error):
        raise InvalidEvidence("invalid_base64") from None
    require(base64.b64encode(content).decode("ascii") == encoded, "noncanonical_base64")
    require(bool(content), "empty_candidate")
    for record in (prepared, document):
        count = record["candidateContentBytes"]
        require(type(count) is int and count == len(content), "content_length_mismatch")
    digest = hashlib.sha256(content).hexdigest()
    require(digest == pins["candidateContentDigest"], "content_sha256_mismatch")
    return 0, {
        "verdict": "PASS",
        "missionId": mission_id,
        "manifestId": manifest_id,
        "sha256": pins,
        "verifiedContentBytes": len(content),
        "recomputedContentSha256": digest,
    }


def check(root):
    try:
        require(root.is_dir(), "invalid_evidence_directory")
        code, result = verify(root)
    except InvalidEvidence as error:
        code, result = 1, {"verdict": "FAIL", "reason": str(error)}
    except (OSError, KeyError, ValueError, TypeError, RecursionError):
        code, result = 1, {"verdict": "FAIL", "reason": "unreadable_or_malformed_evidence"}
    return code, result


def main():
    if len(sys.argv) != 2:
        return 1
    code, result = check(Path(sys.argv[1]))
    print(json.dumps(result, sort_keys=True))
    return code


if __name__ == "__main__":
    sys.exit(main())
