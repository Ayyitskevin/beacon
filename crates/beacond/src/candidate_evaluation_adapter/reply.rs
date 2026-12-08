//! The pure reply seam: provider envelope bytes in, an [`Extraction`] out.
//!
//! Contract: `B16-opus2-s3a-adapter-contract.md` §B.5 (H4/R76), ordered first by R81.
//!
//! The guard needs `prompt_eval_count`, which lives in the provider's envelope; the strict result
//! profile has exactly eight root keys and rejects unknown ones. One body cannot carry both, so
//! this seam separates them — and it is **total**: every byte sequence yields BOTH fields, derived
//! independently from the same bytes. A content failure never fabricates note evidence, and broken
//! note evidence is never reported as absence.
//!
//! Nothing here performs I/O, reads a clock, touches the store, or parses a judgment.

use std::collections::BTreeMap;

use serde::de::IgnoredAny;

use crate::proposal::sha256;

/// The provider's accounting fields, exactly as the envelope carried them.
///
/// Each `None` means the JSON was readable and that field was **observably absent**. It never
/// means the evidence was broken: that is [`NoteEvidence::Unreadable`], a different fact.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderCompletionNote {
    pub done_reason: Option<String>,
    pub prompt_eval_count: Option<u32>,
    pub eval_count: Option<u32>,
}

/// Why the model's own reply could not be taken from the envelope. Closed, exactly three arms.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContentRefusal {
    EnvelopeNotJson,
    MessageContentAbsent,
    MessageContentNotString,
}

/// Why the accounting evidence could not be read. Closed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NoteRefusal {
    EnvelopeNotJson,
    /// The named field was present and its value was not the type the field's domain admits.
    AccountingFieldWrongType(&'static str),
}

/// The note, or a named reason it is unreadable. These two states never collapse: `Read` with
/// `None` fields says the fields were absent, `Unreadable` says nothing about absence at all.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NoteEvidence {
    Read(ProviderCompletionNote),
    Unreadable(NoteRefusal),
}

/// One envelope's two independent readings. Both fields always exist.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Extraction {
    content: Result<Vec<u8>, ContentRefusal>,
    note: NoteEvidence,
}

impl Extraction {
    /// The model's own reply bytes, or the named reason they are not available.
    pub fn content(&self) -> Result<&[u8], ContentRefusal> {
        match &self.content {
            Ok(bytes) => Ok(bytes),
            Err(refusal) => Err(*refusal),
        }
    }

    pub fn note(&self) -> &NoteEvidence {
        &self.note
    }

    /// `None` EXACTLY when content failed; otherwise SHA-256 over the content bytes.
    ///
    /// This is the result identity, and it covers the content and nothing else. The transport
    /// identity is [`raw_digest`] over the whole envelope; the two never substitute.
    pub fn result_digest(&self) -> Option<[u8; 32]> {
        self.content.as_ref().ok().map(|bytes| sha256(bytes))
    }
}

/// The transport identity: SHA-256 over the FULL envelope exactly as retained.
pub fn raw_digest(envelope: &[u8]) -> [u8; 32] {
    sha256(envelope)
}

/// Read one provider envelope. Total over every byte sequence, pure, and never early-returning:
/// content and note are derived independently, so neither failure can erase the other's evidence.
pub fn extract_judgment(envelope: &[u8]) -> Extraction {
    // Keep fields as borrowed JSON until their own types are needed. A syntactically valid
    // number can exceed every Rust numeric type while unrelated fields remain readable.
    let parsed = std::str::from_utf8(envelope).ok().and_then(|text| {
        serde_json::from_str::<IgnoredAny>(text).ok()?;
        object_fields(
            text,
            &["message", "done_reason", "prompt_eval_count", "eval_count"],
        )
    });
    Extraction {
        content: read_content(parsed.as_ref()),
        note: read_note(parsed.as_ref()),
    }
}

type Fields<'a> = BTreeMap<String, &'a str>;

/// Index only the requested fields of an already validated JSON value. Serde consumes each entire key and
/// value (including nested objects and escaped quotes) and supplies its exact byte length.
/// Non-objects have no fields, and repeated names retain the last value.
fn object_fields<'a>(text: &'a str, wanted: &[&str]) -> Option<Fields<'a>> {
    let mut fields = Fields::new();
    let Some(mut entries) = text.trim_ascii_start().strip_prefix('{') else {
        return Some(fields);
    };
    while !entries.trim_ascii_start().starts_with('}') {
        let mut keys = serde_json::Deserializer::from_str(entries).into_iter::<String>();
        let key = keys.next()?.ok()?;
        let value_start = entries[keys.byte_offset()..]
            .trim_ascii_start()
            .strip_prefix(':')?
            .trim_ascii_start();
        let mut values = serde_json::Deserializer::from_str(value_start).into_iter::<IgnoredAny>();
        values.next()?.ok()?;
        let (value, rest) = value_start.split_at(values.byte_offset());
        if wanted.contains(&key.as_str()) {
            fields.insert(key, value);
        }
        let Some(next) = rest.trim_ascii_start().strip_prefix(',') else {
            break;
        };
        entries = next;
    }
    Some(fields)
}

fn read_content(parsed: Option<&Fields<'_>>) -> Result<Vec<u8>, ContentRefusal> {
    let value = parsed.ok_or(ContentRefusal::EnvelopeNotJson)?;
    let message = value
        .get("message")
        .ok_or(ContentRefusal::MessageContentAbsent)?;
    let fields = object_fields(message, &["content"]).ok_or(ContentRefusal::EnvelopeNotJson)?;
    let content = fields
        .get("content")
        .ok_or(ContentRefusal::MessageContentAbsent)?;
    serde_json::from_str::<String>(content)
        .map(String::into_bytes)
        .map_err(|_| ContentRefusal::MessageContentNotString)
}

fn read_note(parsed: Option<&Fields<'_>>) -> NoteEvidence {
    let Some(value) = parsed else {
        return NoteEvidence::Unreadable(NoteRefusal::EnvelopeNotJson);
    };
    let done_reason = match read_text(value, "done_reason") {
        Ok(field) => field,
        Err(refusal) => return NoteEvidence::Unreadable(refusal),
    };
    let prompt_eval_count = match read_count(value, "prompt_eval_count") {
        Ok(field) => field,
        Err(refusal) => return NoteEvidence::Unreadable(refusal),
    };
    let eval_count = match read_count(value, "eval_count") {
        Ok(field) => field,
        Err(refusal) => return NoteEvidence::Unreadable(refusal),
    };
    NoteEvidence::Read(ProviderCompletionNote {
        done_reason,
        prompt_eval_count,
        eval_count,
    })
}

/// Absent is `None`. PRESENT and not a string -- including an explicit `null` -- is broken
/// evidence: reporting it as absence would claim an observation these bytes never made.
fn read_text(value: &Fields<'_>, field: &'static str) -> Result<Option<String>, NoteRefusal> {
    value
        .get(field)
        .map(|raw| {
            serde_json::from_str(raw).map_err(|_| NoteRefusal::AccountingFieldWrongType(field))
        })
        .transpose()
}

/// The `u32` domain is part of the field. A negative, fractional, oversized or non-numeric value
/// is not a count, and it is not an absence either.
fn read_count(value: &Fields<'_>, field: &'static str) -> Result<Option<u32>, NoteRefusal> {
    value
        .get(field)
        .map(|raw| {
            raw.parse::<u32>()
                .map_err(|_| NoteRefusal::AccountingFieldWrongType(field))
        })
        .transpose()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A complete, well-formed envelope: content present, all three accounting fields present.
    const FULL: &[u8] = br#"{"model":"m","message":{"role":"assistant","content":"{\"profile\":\"x\"}"},"done_reason":"stop","prompt_eval_count":1234,"eval_count":56}"#;

    fn note_of(extraction: &Extraction) -> &NoteEvidence {
        extraction.note()
    }

    /// C-15. Well-formed JSON with accounting but no `message.content`: the content refusal is
    /// exact, the note is the evidence actually present in the SAME bytes, and there is no result
    /// digest to stand in for content that does not exist.
    #[test]
    fn envelope_without_message_content_refuses_extraction() {
        let envelope = br#"{"model":"m","message":{"role":"assistant"},"done_reason":"stop","prompt_eval_count":7,"eval_count":9}"#;
        let extraction = extract_judgment(envelope);

        assert_eq!(
            extraction.content(),
            Err(ContentRefusal::MessageContentAbsent)
        );
        assert_eq!(
            extraction.result_digest(),
            None,
            "no content, no result digest"
        );
        assert_eq!(
            note_of(&extraction),
            &NoteEvidence::Read(ProviderCompletionNote {
                done_reason: Some("stop".to_owned()),
                prompt_eval_count: Some(7),
                eval_count: Some(9),
            }),
            "a content failure must not discard note evidence the same bytes carry"
        );

        // No fallback: the envelope's own bytes are never served as content.
        assert_ne!(extraction.content().ok(), Some(&envelope[..]));

        // Positive sibling: the same shape WITH content succeeds.
        let ok = extract_judgment(FULL);
        assert_eq!(ok.content(), Ok(&br#"{"profile":"x"}"#[..]));
    }

    /// C-16, NOTE distinction only (the guard is S3-A commit 2 and is NOT_YET). Absence and broken
    /// evidence are different retained states and must not collapse into one another.
    #[test]
    fn missing_note_fields_are_context_evidence_unreadable() {
        // Content present, `prompt_eval_count` observably ABSENT -> Read with None, never Unreadable.
        let absent = br#"{"message":{"content":"hi"},"done_reason":"stop","eval_count":4}"#;
        assert_eq!(
            note_of(&extract_judgment(absent)),
            &NoteEvidence::Read(ProviderCompletionNote {
                done_reason: Some("stop".to_owned()),
                prompt_eval_count: None,
                eval_count: Some(4),
            })
        );

        // Wrong-typed count -> Unreadable, naming the field. Distinct from the state above.
        let wrong = br#"{"message":{"content":"hi"},"done_reason":"stop","prompt_eval_count":"many","eval_count":4}"#;
        assert_eq!(
            note_of(&extract_judgment(wrong)),
            &NoteEvidence::Unreadable(NoteRefusal::AccountingFieldWrongType("prompt_eval_count"))
        );
        assert_ne!(
            note_of(&extract_judgment(wrong)),
            note_of(&extract_judgment(absent))
        );

        // The u32 domain is part of the field: a negative or oversized count is broken evidence,
        // not a value and not an absence.
        for bad in [
            &br#"{"message":{"content":"hi"},"prompt_eval_count":-1}"#[..],
            &br#"{"message":{"content":"hi"},"prompt_eval_count":4294967296}"#[..],
            &br#"{"message":{"content":"hi"},"prompt_eval_count":1.5}"#[..],
            // Explicitly present and null is NOT absence: reporting it as `None` would fabricate
            // an observation the bytes do not make.
            &br#"{"message":{"content":"hi"},"prompt_eval_count":null}"#[..],
        ] {
            assert_eq!(
                note_of(&extract_judgment(bad)),
                &NoteEvidence::Unreadable(NoteRefusal::AccountingFieldWrongType(
                    "prompt_eval_count"
                )),
                "bad accounting must be Unreadable, never Read(None)"
            );
        }

        // Each field names itself.
        let bad_reason = br#"{"message":{"content":"hi"},"done_reason":5}"#;
        assert_eq!(
            note_of(&extract_judgment(bad_reason)),
            &NoteEvidence::Unreadable(NoteRefusal::AccountingFieldWrongType("done_reason"))
        );
        let bad_eval = br#"{"message":{"content":"hi"},"eval_count":true}"#;
        assert_eq!(
            note_of(&extract_judgment(bad_eval)),
            &NoteEvidence::Unreadable(NoteRefusal::AccountingFieldWrongType("eval_count"))
        );

        // Content is unaffected by broken accounting: the two readings are independent.
        assert_eq!(extract_judgment(wrong).content(), Ok(&b"hi"[..]));
    }

    #[test]
    fn unrelated_large_numbers_leave_the_content_and_note_intact() {
        let extraction = extract_judgment(
            br#"{"other":{"nested":[1e400]},"message":{"content":"ok","score":1e400},"eval_count":4}"#,
        );
        assert_eq!(extraction.content(), Ok(&b"ok"[..]));
        assert_eq!(
            extraction.note(),
            &NoteEvidence::Read(ProviderCompletionNote {
                done_reason: None,
                prompt_eval_count: None,
                eval_count: Some(4),
            })
        );
    }

    #[test]
    fn escaped_and_repeated_fields_keep_json_object_semantics() {
        let extraction = extract_judgment(
            br#" { "message": 1e400, "m\u0065ssage" : {"content":null,"content":"x\"}y"}, "eval_count":7, "eval_count":3 } "#,
        );
        assert_eq!(extraction.content(), Ok(&b"x\"}y"[..]));
        assert!(matches!(
            extraction.note(),
            NoteEvidence::Read(ProviderCompletionNote {
                eval_count: Some(3),
                ..
            })
        ));
        let malformed = extract_judgment(br#"{"message":{"content":"ok"},"x":1e}"#);
        assert_eq!(malformed.content(), Err(ContentRefusal::EnvelopeNotJson));
        assert_eq!(
            malformed.note(),
            &NoteEvidence::Unreadable(NoteRefusal::EnvelopeNotJson)
        );
    }

    #[test]
    fn out_of_range_accounting_keeps_the_extracted_content() {
        let extraction =
            extract_judgment(br#"{"message":{"content":"ok"},"prompt_eval_count":1e400}"#);
        assert_eq!(extraction.content(), Ok(&b"ok"[..]));
        assert_eq!(
            extraction.note(),
            &NoteEvidence::Unreadable(NoteRefusal::AccountingFieldWrongType("prompt_eval_count"))
        );
    }

    /// C-17, pure digest identity only (persisted readback is S3's and is NOT_YET).
    #[test]
    fn extraction_is_pure_and_both_digests_are_retained() {
        let first = extract_judgment(FULL);
        let second = extract_judgment(FULL);
        assert_eq!(first, second, "two extractions of one envelope are equal");

        // The result digest covers the CONTENT, literally.
        let content = br#"{"profile":"x"}"#;
        assert_eq!(first.result_digest(), Some(sha256(content)));
        assert_ne!(
            first.result_digest(),
            Some(sha256(FULL)),
            "the result digest must not be the transport identity"
        );

        // The raw digest covers the WHOLE envelope, literally.
        assert_eq!(raw_digest(FULL), sha256(FULL));
        assert_ne!(raw_digest(FULL), sha256(content));

        // Literal expected value, independent of this module's own hashing call.
        assert_eq!(
            data_encoding::HEXLOWER.encode(&raw_digest(b"")),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );

        // `None` EXACTLY when content failed.
        let failed = extract_judgment(b"not json at all");
        assert!(failed.content().is_err());
        assert_eq!(failed.result_digest(), None);
    }

    /// `S3A.E2.EXTRACTION_TOTAL_OVER_BYTES`. Every byte sequence yields both fields; nothing
    /// returns early on a content failure.
    #[test]
    fn extraction_total_over_bytes() {
        // Non-JSON: both fields say so, each in its own vocabulary.
        let not_json = extract_judgment(b"\xff\xfe not json");
        assert_eq!(not_json.content(), Err(ContentRefusal::EnvelopeNotJson));
        assert_eq!(
            not_json.note(),
            &NoteEvidence::Unreadable(NoteRefusal::EnvelopeNotJson)
        );

        // Missing content with readable accounting: Err + Read.
        let missing = extract_judgment(br#"{"done_reason":"stop"}"#);
        assert_eq!(missing.content(), Err(ContentRefusal::MessageContentAbsent));
        assert_eq!(
            missing.note(),
            &NoteEvidence::Read(ProviderCompletionNote {
                done_reason: Some("stop".to_owned()),
                prompt_eval_count: None,
                eval_count: None,
            })
        );

        // Content with accounting absent: Ok + Read{None,None,None}.
        let bare = extract_judgment(br#"{"message":{"content":""}}"#);
        assert_eq!(
            bare.content(),
            Ok(&b""[..]),
            "empty content is successful empty content"
        );
        assert_eq!(bare.result_digest(), Some(sha256(b"")));
        assert_eq!(
            bare.note(),
            &NoteEvidence::Read(ProviderCompletionNote {
                done_reason: None,
                prompt_eval_count: None,
                eval_count: None,
            })
        );

        // A non-string content field is its own refusal, and the note still reads.
        let not_string = extract_judgment(br#"{"message":{"content":42},"eval_count":3}"#);
        assert_eq!(
            not_string.content(),
            Err(ContentRefusal::MessageContentNotString)
        );
        assert!(matches!(not_string.note(), NoteEvidence::Read(_)));

        // Total: over an assorted corpus, both fields always exist and neither panics.
        for bytes in [
            &b""[..],
            &b"["[..],
            &b"[]"[..],
            &b"null"[..],
            &b"7"[..],
            &br#"{"message":"not an object"}"#[..],
            &br#"{"message":{"content":{"nested":true}}}"#[..],
            FULL,
        ] {
            let extraction = extract_judgment(bytes);
            let _ = extraction.content();
            let _ = extraction.note();
            assert_eq!(
                extraction.result_digest().is_some(),
                extraction.content().is_ok()
            );
        }
    }

    /// `S3A.E2.FAILED_EXTRACTION_NEVER_INVENTS_NOTE`. A failure is never filled with an all-`None`
    /// note: that would claim the bytes said three fields were absent when they said nothing.
    #[test]
    fn failed_extraction_never_invents_note() {
        let all_none = NoteEvidence::Read(ProviderCompletionNote {
            done_reason: None,
            prompt_eval_count: None,
            eval_count: None,
        });

        for bytes in [&b"not json"[..], &b""[..], &b"{"[..], &b"\x00\x01\x02"[..]] {
            let extraction = extract_judgment(bytes);
            assert_eq!(extraction.content(), Err(ContentRefusal::EnvelopeNotJson));
            assert_eq!(
                extraction.note(),
                &NoteEvidence::Unreadable(NoteRefusal::EnvelopeNotJson),
                "broken bytes are Unreadable, never Read(all None)"
            );
            assert_ne!(extraction.note(), &all_none);
        }

        // A CONTENT failure preserves only the note evidence independently present in those bytes.
        let content_failed = extract_judgment(br#"{"message":{},"prompt_eval_count":"x"}"#);
        assert!(content_failed.content().is_err());
        assert_eq!(
            content_failed.note(),
            &NoteEvidence::Unreadable(NoteRefusal::AccountingFieldWrongType("prompt_eval_count")),
            "a content failure does not downgrade broken accounting to absence"
        );
        assert_ne!(content_failed.note(), &all_none);
    }
}
