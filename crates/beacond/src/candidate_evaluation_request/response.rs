//! Pure replay of a complete retained synthetic response.
//!
//! The request owner supplies the complete C2 envelope after proving its storage and transport
//! bounds. Replay re-derives both extraction arms and the context verdict from the actual bytes.

use data_encoding::{BASE64, HEXLOWER};
use serde::Serialize;
use serde_json::{Value, json};

use super::EvaluationAttemptState;
use crate::candidate_evaluation_adapter::reply::{
    ContentRefusal, NoteEvidence, NoteRefusal, extract_judgment, raw_digest,
};
use crate::candidate_evaluation_packet::VerifiedEvaluationPacket;
use crate::candidate_evaluation_result::{Judgment, ResultOutcome, TerminalObservation, classify};

const CONTEXT_BUDGET: u32 = 32_768 - 8_192;

#[derive(Debug, PartialEq, Eq)]
pub(super) struct ResponseProof {
    pub(super) state: EvaluationAttemptState,
    pub(super) invalid_cause: Option<String>,
    pub(super) judgment: Option<Judgment>,
    pub(super) canonical_evidence: Value,
}

#[derive(Clone, Copy)]
enum ContextGuard {
    Passed,
    ContextEvidenceUnreadable,
    ContextBudgetExhausted,
}

impl ContextGuard {
    fn recheck(note: &NoteEvidence) -> Self {
        match note {
            NoteEvidence::Read(note) => match note.prompt_eval_count {
                Some(count) if count < CONTEXT_BUDGET => Self::Passed,
                Some(_) => Self::ContextBudgetExhausted,
                None => Self::ContextEvidenceUnreadable,
            },
            NoteEvidence::Unreadable(_) => Self::ContextEvidenceUnreadable,
        }
    }

    fn invalid_cause(self) -> Option<&'static str> {
        match self {
            Self::Passed => None,
            Self::ContextEvidenceUnreadable => Some("ContextEvidenceUnreadable"),
            Self::ContextBudgetExhausted => Some("ContextBudgetExhausted"),
        }
    }

    fn tag(self) -> u8 {
        match self {
            Self::Passed => 1,
            Self::ContextEvidenceUnreadable => 2,
            Self::ContextBudgetExhausted => 3,
        }
    }
}

fn retained_option<T: Serialize>(value: Option<T>) -> Value {
    match value {
        None => json!([1]),
        Some(value) => json!([2, value]),
    }
}

fn retained_note(note: &NoteEvidence) -> Value {
    match note {
        NoteEvidence::Read(note) => json!([
            1,
            retained_option(note.done_reason.as_deref()),
            retained_option(note.prompt_eval_count),
            retained_option(note.eval_count)
        ]),
        NoteEvidence::Unreadable(NoteRefusal::EnvelopeNotJson) => json!([2, [1]]),
        NoteEvidence::Unreadable(NoteRefusal::AccountingFieldWrongType(field)) => {
            json!([2, [2, field]])
        }
    }
}

fn retained_content(content: Result<&[u8], ContentRefusal>) -> Value {
    match content {
        Ok(bytes) => json!([1, BASE64.encode(bytes)]),
        Err(ContentRefusal::EnvelopeNotJson) => json!([2, 1]),
        Err(ContentRefusal::MessageContentAbsent) => json!([2, 2]),
        Err(ContentRefusal::MessageContentNotString) => json!([2, 3]),
    }
}

pub(super) fn classify_response(
    raw: &[u8],
    packet: &VerifiedEvaluationPacket,
    rubric: &[u8; 32],
) -> ResponseProof {
    let extraction = extract_judgment(raw);
    let content = extraction.content();
    let note = extraction.note();
    let guard = ContextGuard::recheck(note);
    let (judgment, invalid_cause) = match (content, guard.invalid_cause()) {
        (Err(_), _) => (None, Some("ContentUnextractable")),
        (Ok(_), Some(cause)) => (None, Some(cause)),
        (Ok(bytes), None) => {
            let observation = TerminalObservation::Complete {
                bytes: bytes.to_vec(),
                elapsed_ms: 0,
            };
            match classify(&observation, packet, rubric) {
                Ok(ResultOutcome::Valid { judgment, .. }) => (Some(*judgment), None),
                Ok(ResultOutcome::Malformed { code, .. }) => (None, Some(code.name())),
                Ok(ResultOutcome::OverLimit { .. }) => (None, Some("OverLimit")),
                // Complete observations cannot produce an incomplete-body classification.
                _ => (None, Some("ResponseEvidenceIncoherent")),
            }
        }
    };
    let state = if judgment.is_some() {
        EvaluationAttemptState::ResponseRetained
    } else {
        EvaluationAttemptState::ResponseInvalid
    };
    // A private trial evidence grammar, with nonzero tags and every Option present. Exact
    // content bytes preserve what was extracted, rather than treating an equal digest or verdict
    // as equality of the whole Extraction. The owner compares this container on replay.
    let canonical_evidence = json!({
        "profile": "beacon.synthetic-evaluation-trial.response-evidence.v1",
        "rawSha256": HEXLOWER.encode(&raw_digest(raw)),
        "resultSha256": retained_option(extraction.result_digest().map(|digest| HEXLOWER.encode(&digest))),
        "content": retained_content(content),
        "note": retained_note(note),
        "guard": guard.tag(),
        "invalidCause": retained_option(invalid_cause),
    });
    ResponseProof {
        state,
        invalid_cause: invalid_cause.map(str::to_owned),
        judgment,
        canonical_evidence,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::candidate_evaluation_packet::{
        HeaderFacts, PacketCap, PacketInputs, RecipeFacts, RubricFacts, SubjectFacts, WireDigest,
        encode_packet,
    };
    use crate::candidate_evaluation_result::{CRITERION_IDS, PROFILE};
    use crate::evaluation::Evaluator;
    use crate::resident_configuration::ResidentConfigurationState;
    use crate::resident_lifecycle::ResidentLifecycle;
    use uuid::Uuid;

    fn packet_for_reply(rubric: [u8; 32]) -> VerifiedEvaluationPacket {
        let configuration_id = Uuid::from_u128(3);
        let digest = |canonicalizer: &str| WireDigest {
            canonicalizer: canonicalizer.to_owned(),
            value: [0; 32],
        };
        let inputs = PacketInputs {
            header: HeaderFacts {
                workspace_id: Uuid::from_u128(1),
                manifest_digest: [0; 32],
                candidate_record_digest: [0; 32],
                rubric_id: "outcome-fidelity-draft".to_owned(),
                rubric_version: 1,
                rubric_digest: rubric,
                admitted: Evaluator {
                    resident_id: Uuid::from_u128(2),
                    configuration_id,
                },
                current_lifecycle: ResidentLifecycle::Active,
                current_configuration_id: configuration_id,
                current_configuration_state: ResidentConfigurationState::Configured,
                capabilities: Vec::new(),
                activation: None,
                gaps: Vec::new(),
            },
            subject: SubjectFacts {
                record_digest: digest(crate::artifact::CANONICALIZER),
                record_bytes: b"subject".to_vec(),
                content_digest: digest(crate::candidate_evaluation_packet::RAW_CANONICALIZER),
                content_bytes: b"content".to_vec(),
                creation_event_seq: 1,
            },
            recipe: RecipeFacts {
                manifest_bytes: b"manifest".to_vec(),
                manifest_digest: digest(crate::outcome::CANONICALIZER),
                renderer_version: crate::outcome::RENDERER_V1.to_owned(),
            },
            evidence: Vec::new(),
            rubric: RubricFacts {
                bytes: b"rubric".to_vec(),
                criterion_ids: CRITERION_IDS.map(str::to_owned).to_vec(),
            },
        };
        encode_packet(&inputs, PacketCap::new(32 * 1024)).unwrap()
    }

    #[test]
    fn response_replays_whole_extraction_and_context_guard() {
        use sha2::{Digest, Sha256};

        let rubric = [42_u8; 32];
        let packet = packet_for_reply(rubric);
        let result = json!({
            "profile": PROFILE,
            "packet_sha256": packet.digest().value,
            "rubric_sha256": HEXLOWER.encode(&rubric),
            "criteria": CRITERION_IDS.map(|id| json!({"id": id, "verdict":"uncertain"})),
            "overall_verdict":"uncertain",
            "findings": [],
            "conflicts":{"state":"none"},
            "rationale":"Scripted response."
        })
        .to_string();
        let mut envelope = json!({
            "message":{"content":result},
            "done_reason":"length",
            "prompt_eval_count":24575,
            "eval_count":8
        });
        let good_raw = envelope.to_string();
        let classify = |raw: &str| classify_response(raw.as_bytes(), &packet, &rubric);
        let good = classify(&good_raw);
        assert_eq!(good, classify(&good_raw));
        assert_eq!(good.state, EvaluationAttemptState::ResponseRetained);
        assert!(good.judgment.is_some());
        assert_eq!(
            good.canonical_evidence["note"],
            json!([1, [2, "length"], [2, 24575], [2, 8]])
        );
        assert_eq!(
            good.canonical_evidence["rawSha256"],
            HEXLOWER.encode(&Sha256::digest(good_raw.as_bytes()))
        );
        assert_eq!(
            good.canonical_evidence["resultSha256"],
            json!([2, HEXLOWER.encode(&Sha256::digest(result.as_bytes()))])
        );

        envelope["prompt_eval_count"] = json!(24576);
        let exhausted = classify(&envelope.to_string());
        assert_eq!(
            exhausted.invalid_cause.as_deref(),
            Some("ContextBudgetExhausted")
        );
        assert!(exhausted.judgment.is_none());

        envelope["prompt_eval_count"] = json!("broken");
        let malformed = classify(&envelope.to_string());
        envelope
            .as_object_mut()
            .unwrap()
            .remove("prompt_eval_count");
        let absent = classify(&envelope.to_string());
        assert_eq!(
            malformed.invalid_cause.as_deref(),
            Some("ContextEvidenceUnreadable")
        );
        assert_eq!(absent.invalid_cause, malformed.invalid_cause);
        assert_eq!(
            malformed.canonical_evidence["note"],
            json!([2, [2, "prompt_eval_count"]])
        );
        assert_eq!(
            absent.canonical_evidence["note"],
            json!([1, [2, "length"], [1], [2, 8]])
        );
        assert_eq!(
            malformed.canonical_evidence["resultSha256"],
            good.canonical_evidence["resultSha256"]
        );

        let no_content = classify(r#"{"message":{"content":4},"prompt_eval_count":42}"#);
        assert_eq!(no_content.state, EvaluationAttemptState::ResponseInvalid);
        assert_eq!(
            no_content.invalid_cause.as_deref(),
            Some("ContentUnextractable")
        );
        assert_eq!(no_content.canonical_evidence["content"], json!([2, 3]));
        assert_eq!(no_content.canonical_evidence["resultSha256"], json!([1]));
        assert_eq!(
            no_content.canonical_evidence["note"],
            json!([1, [1], [2, 42], [1]])
        );
        let broken = classify("broken");
        assert_eq!(broken.canonical_evidence["content"], json!([2, 1]));
        assert_eq!(broken.canonical_evidence["note"], json!([2, [1]]));
    }
}
