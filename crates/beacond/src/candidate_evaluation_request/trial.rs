//! The S3 request owner for the separately named offline trial executable.
use std::fs::{self, File, OpenOptions};
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use data_encoding::HEXLOWER;
use rusqlite::{Connection, OpenFlags, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

use super::packet::{self, TrialPacketScope};
use super::{EvaluationAttempt, EvaluationAttemptState as State, EvaluationRequestError as Error};
use crate::candidate_evaluation::{
    CandidateEvaluationError, CandidateEvaluationService, ProvenCandidate,
};
use crate::candidate_evaluation_packet::PacketCap;
use crate::evaluation::Evaluator;
use crate::model_invocation::{
    InvocationAdmissionV1, OwnerAuthorizationBasis, RetainedAuthority, RetainedBinding,
    RetainedLimits,
};
use crate::model_invocation_store::admit_invocation_within;
use crate::outcome::SourceDigest;
use crate::proposal::sha256;

mod closure;
#[cfg(all(test, target_os = "linux"))]
mod closure_tests;
mod identity;
#[cfg(all(test, target_os = "linux"))]
mod identity_tests;
mod provision;
mod reader;
mod successor;
#[cfg(all(test, target_os = "linux"))]
mod successor_tests;
mod terminal;
pub(crate) use closure::EvaluationLossView;
pub(super) use closure::{close_loss, inspect_loss};
use reader::{by_key, load, view};
pub(super) use reader::{list, read};
pub(super) use successor::{prepare as successor_prepare, request as successor_request};
use terminal::LossCause;

const PURPOSE: &str = "outcome_fidelity_evaluation";
const RUN_KIND: &str = "model_evaluation";
const KEY_DOMAIN: &[u8] = b"beacon.evaluation_request.key.v1\0";
const ADMISSION_CODEC: &str = "beacon.evaluation_request.admission.v1";
const TRANSITION_CODEC: &str = "beacon.evaluation_request.transition.v1";
const PACKET_CAP: PacketCap = PacketCap::new(32 * 1024 * 1024);
const ENVELOPE_CEILING: u32 = 1024 * 1024;
const DEADLINE_MS: i64 = 600_000;
const INITIAL_LEASE_MS: i64 = 5_000;
const RAW: &str = "beacon.raw.v1";
const GRANT_LABEL: &str = "synthetic_trial";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FileIdentity {
    device: u64,
    inode: u64,
}

impl FileIdentity {
    fn from_metadata(meta: &fs::Metadata) -> Self {
        Self {
            device: meta.dev(),
            inode: meta.ino(),
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ClosureStamp {
    identity: FileIdentity,
    closure_version: u8,
}

#[derive(Deserialize, Serialize)]
#[serde(untagged)]
enum TrialStoreStamp {
    Legacy(FileIdentity),
    Closure(ClosureStamp),
}

impl TrialStoreStamp {
    fn closure_enrolled(&self, identity: FileIdentity) -> io::Result<bool> {
        match self {
            Self::Legacy(held) if *held == identity => Ok(false),
            Self::Closure(held) if held.identity == identity && held.closure_version == 1 => {
                Ok(true)
            }
            _ => Err(invalid_io("trial store provenance mismatch")),
        }
    }
}

/// This grant is compiled in. The database, caller and ordinary server cannot supply it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SyntheticGrant {
    version: u32,
    grant_id: Uuid,
    store: FileIdentity,
    workspace_id: Uuid,
    mission_id: Uuid,
    manifest_digest: String,
    artifact_digest: String,
    author_resident_id: Uuid,
    evaluator_resident_id: Uuid,
    evaluator_configuration_id: Uuid,
    activation_id: Uuid,
    rubric_digest: String,
    accept_unclosed: bool,
}

pub(crate) struct SyntheticReviewStore {
    path: PathBuf,
    identity: FileIdentity,
    inode_lock: Arc<File>,
    receipt: Arc<File>,
    grant: Option<SyntheticGrant>,
    closure_enrolled: bool,
    successor: Option<successor::SuccessorGrant>,
}

fn invalid_io(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

impl SyntheticReviewStore {
    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    pub(crate) fn verify_inode(&self) -> io::Result<()> {
        verify_held_inode(&self.path, self.identity, &self.inode_lock)
    }

    pub(crate) fn open_store_connection(&self) -> Result<Connection, crate::SupervisorError> {
        let connection = open_bound_connection(
            &self.path,
            self.identity,
            &self.inode_lock,
            OpenFlags::SQLITE_OPEN_READ_WRITE,
        )?;
        // journal_mode may write. Do not set any store pragmas until the live SQLite main
        // file is bound to the custody descriptor by open_bound_connection.
        crate::configure_store_connection(&connection)?;
        Ok(connection)
    }

    pub(crate) fn verify_connection_identity(&self, connection: &Connection) -> io::Result<()> {
        verify_bound_connection(connection, &self.path, self.identity, &self.inode_lock)
    }

    #[cfg(test)]
    fn open(root: &Path, compiled_grant: Option<&str>) -> Result<Self, Box<dyn std::error::Error>> {
        Self::open_enrollment(
            root,
            compiled_grant,
            option_env!("BEACON_SYNTHETIC_REVIEW_CLOSURE") == Some("1"),
        )
    }

    #[cfg(test)]
    fn open_enrollment(
        root: &Path,
        compiled_grant: Option<&str>,
        closure_build: bool,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        Self::open_with(root, compiled_grant, closure_build, None)
    }

    /// The successor grant is a second, separately compiled authority. Without it the store opens
    /// exactly as before.
    fn open_with(
        root: &Path,
        compiled_grant: Option<&str>,
        closure_build: bool,
        compiled_successor: Option<&str>,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        identity::require_build()?;
        let newly_created = match fs::DirBuilder::new().mode(0o700).create(root) {
            Ok(()) => true,
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => false,
            Err(error) => return Err(error.into()),
        };
        if root.canonicalize()? != root || fs::symlink_metadata(root)?.mode() & 0o077 != 0 {
            return Err(invalid_io("trial root must be a canonical private directory").into());
        }
        let path = root.join("store.sqlite3");
        let mut file = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(newly_created)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&path)?;
        let metadata = file.metadata()?;
        if !metadata.is_file() || metadata.nlink() != 1 || metadata.mode() & 0o077 != 0 {
            return Err(invalid_io("trial requires a private, single-link database file").into());
        }
        let identity = FileIdentity::from_metadata(&metadata);
        // SAFETY: the file owns a live descriptor. The lock lives as long as the server or task.
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            return Err(io::Error::last_os_error().into());
        }
        let identity_path = root.join("trial-store.json");
        let closure_enrolled = if newly_created {
            provision::copy_seed_if_configured(&mut file)?;
            let mut stamp = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&identity_path)?;
            let enrollment = if closure_build {
                TrialStoreStamp::Closure(ClosureStamp {
                    identity,
                    closure_version: 1,
                })
            } else {
                TrialStoreStamp::Legacy(identity)
            };
            serde_json::to_writer(&mut stamp, &enrollment)?;
            stamp.sync_all()?;
            File::open(root)?.sync_all()?;
            closure_build
        } else {
            let stamp = OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NOFOLLOW)
                .open(&identity_path)?;
            let stamp_meta = stamp.metadata()?;
            if !stamp_meta.is_file()
                || stamp_meta.nlink() != 1
                || stamp_meta.mode() & 0o077 != 0
                || stamp_meta.len() > 256
                || stamp_meta.uid() != metadata.uid()
            {
                return Err(invalid_io("trial store provenance mismatch").into());
            }
            let enrolled =
                serde_json::from_reader::<_, TrialStoreStamp>(stamp)?.closure_enrolled(identity)?;
            if enrolled && !closure_build {
                return Err(invalid_io("trial store requires the closure fixture build").into());
            }
            let reader =
                open_bound_connection(&path, identity, &file, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            let schema: i64 = reader.query_row(
                "SELECT version FROM schema_meta WHERE singleton=1",
                [],
                |row| row.get(0),
            )?;
            if schema != 38 {
                return Err(invalid_io("existing trial runtime store must be schema 38").into());
            }
            enrolled
        };
        let grant = compiled_grant
            .map(serde_json::from_str::<SyntheticGrant>)
            .transpose()?;
        if let Some(grant) = &grant {
            if grant.version != 1
                || grant.store != identity
                || grant.grant_id.is_nil()
                || (grant.accept_unclosed && !closure_enrolled)
            {
                return Err(
                    invalid_io("compiled grant does not name this exact trial store").into(),
                );
            }
            for value in [
                &grant.manifest_digest,
                &grant.artifact_digest,
                &grant.rubric_digest,
            ] {
                raw_digest(value).map_err(|_| invalid_io("invalid compiled grant digest"))?;
            }
        }
        // A successor needs an accepted predecessor, which only a closure-enrolled root can hold.
        if compiled_successor.is_some() && !closure_enrolled {
            return Err(
                invalid_io("successor grant requires a closure-enrolled trial store").into(),
            );
        }
        let successor = compiled_successor
            .map(|text| successor::SuccessorGrant::parse(text, identity, grant.as_ref()))
            .transpose()?;
        let receipt = OpenOptions::new()
            .append(true)
            .create(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(root.join("synthetic-dispatch.jsonl"))?;
        let meta = receipt.metadata()?;
        if !meta.is_file() || meta.nlink() != 1 || meta.mode() & 0o077 != 0 {
            return Err(invalid_io("synthetic peer receipt is not a private file").into());
        }
        Ok(Self {
            path,
            identity,
            inode_lock: Arc::new(file),
            receipt: Arc::new(receipt),
            grant,
            closure_enrolled,
            successor,
        })
    }

    fn verify_connection(&self, connection: &Connection) -> Result<(), Error> {
        self.verify_connection_identity(connection)
            .map_err(|_| Error::EvidenceUnavailable)
    }
}

fn verify_held_inode(path: &Path, expected: FileIdentity, lock: &File) -> io::Result<()> {
    for metadata in [lock.metadata()?, fs::symlink_metadata(path)?] {
        if !metadata.is_file()
            || metadata.nlink() != 1
            || metadata.mode() & 0o077 != 0
            || FileIdentity::from_metadata(&metadata) != expected
        {
            return Err(invalid_io("disposable trial store identity changed"));
        }
    }
    Ok(())
}

fn verify_bound_connection(
    connection: &Connection,
    path: &Path,
    expected: FileIdentity,
    lock: &File,
) -> io::Result<()> {
    verify_held_inode(path, expected, lock)?;
    identity::verify_main_file(connection, expected)?;
    if connection.path().map(Path::new) != Some(path) {
        return Err(invalid_io(
            "SQLite main path does not match the trial store path",
        ));
    }
    Ok(())
}

fn open_bound_connection(
    path: &Path,
    expected: FileIdentity,
    lock: &File,
    mode: OpenFlags,
) -> Result<Connection, crate::SupervisorError> {
    verify_held_inode(path, expected, lock)?;
    // No create, URI, or alternative VFS. The locked regular file must already exist.
    let connection = Connection::open_with_flags_and_vfs(
        path,
        mode | OpenFlags::SQLITE_OPEN_NOFOLLOW | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        "unix",
    )?;
    verify_bound_connection(&connection, path, expected, lock)?;
    Ok(connection)
}

pub(super) fn serve() -> Result<(), Box<dyn std::error::Error>> {
    if std::env::args_os().len() != 1 {
        return Err(invalid_io("the trial executable takes no options").into());
    }
    let root = Path::new(
        option_env!("BEACON_SYNTHETIC_REVIEW_TRIAL_ROOT")
            .ok_or_else(|| invalid_io("build has no disposable trial root"))?,
    );
    let store = Arc::new(SyntheticReviewStore::open_with(
        root,
        option_env!("BEACON_SYNTHETIC_REVIEW_GRANT"),
        option_env!("BEACON_SYNTHETIC_REVIEW_CLOSURE") == Some("1"),
        option_env!("BEACON_SYNTHETIC_REVIEW_SUCCESSOR_GRANT"),
    )?);
    let token = root.join("client.token");
    if !token.exists() {
        crate::initialize_local_auth_token(&token)?;
    }
    let config = crate::LocalServerConfig {
        store_path: store.path().to_owned(),
        initial_workspace_name: "Disposable synthetic review".to_owned(),
        socket_path: root.join("beacond.sock"),
        auth_token_path: token,
        lock_path: root.join("control.lock"),
        local_model_endpoint: crate::LocalModelEndpoint::new("127.0.0.1:1".parse()?)?,
    };
    crate::LocalSupervisorServer::bind_synthetic_trial(config, store)?.serve()?;
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Digest {
    algorithm: String,
    canonicalizer: String,
    value: String,
}

impl From<&SourceDigest> for Digest {
    fn from(value: &SourceDigest) -> Self {
        Self {
            algorithm: value.algorithm.clone(),
            canonicalizer: value.canonicalizer.clone(),
            value: value.value.clone(),
        }
    }
}

impl From<&crate::ArtifactDigest> for Digest {
    fn from(value: &crate::ArtifactDigest) -> Self {
        Self {
            algorithm: value.algorithm.clone(),
            canonicalizer: value.canonicalizer.clone(),
            value: value.value.clone(),
        }
    }
}

impl From<&Digest> for SourceDigest {
    fn from(value: &Digest) -> Self {
        Self {
            algorithm: value.algorithm.clone(),
            canonicalizer: value.canonicalizer.clone(),
            value: value.value.clone(),
        }
    }
}

impl Digest {
    fn of(canonicalizer: &str, bytes: &[u8]) -> Self {
        Self {
            algorithm: "sha256".to_owned(),
            canonicalizer: canonicalizer.to_owned(),
            value: HEXLOWER.encode(&sha256(bytes)),
        }
    }
}

fn raw_digest(value: &str) -> Result<[u8; 32], Error> {
    HEXLOWER
        .decode(value.as_bytes())
        .ok()
        .and_then(|decoded| decoded.try_into().ok())
        .ok_or(Error::EvidenceUnavailable)
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RequestIdentity {
    workspace: Uuid,
    mission: Uuid,
    project: Uuid,
    manifest: Digest,
    artifact: Digest,
    content: Digest,
    author: Uuid,
    evaluator: Uuid,
    configuration: Uuid,
    rubric: Digest,
}

fn push_text(bytes: &mut Vec<u8>, value: &str) {
    bytes.extend_from_slice(&(value.len() as u64).to_be_bytes());
    bytes.extend_from_slice(value.as_bytes());
}

fn push_digest(bytes: &mut Vec<u8>, digest: &Digest) -> Result<(), Error> {
    if digest.algorithm != "sha256" {
        return Err(Error::EvidenceUnavailable);
    }
    push_text(bytes, &digest.algorithm);
    push_text(bytes, &digest.canonicalizer);
    bytes.extend_from_slice(&raw_digest(&digest.value)?);
    Ok(())
}

impl RequestIdentity {
    fn key(&self) -> Result<String, Error> {
        let mut bytes = KEY_DOMAIN.to_vec();
        bytes.extend_from_slice(self.workspace.as_bytes());
        push_digest(&mut bytes, &self.manifest)?;
        push_digest(&mut bytes, &self.artifact)?;
        bytes.extend_from_slice(self.evaluator.as_bytes());
        bytes.extend_from_slice(self.configuration.as_bytes());
        push_digest(&mut bytes, &self.rubric)?;
        push_text(&mut bytes, PURPOSE);
        Ok(HEXLOWER.encode(&sha256(&bytes)))
    }
}

fn context_error(error: CandidateEvaluationError) -> Error {
    match error {
        CandidateEvaluationError::Account(error) => Error::Account(error),
        _ => Error::EvidenceUnavailable,
    }
}

fn selected(
    service: &CandidateEvaluationService,
    connection: &Connection,
    digest: &str,
    evaluator: Uuid,
    configuration: Uuid,
) -> Result<(ProvenCandidate, RequestIdentity), Error> {
    let candidate = service
        .read_candidate(connection, digest)
        .map_err(context_error)?
        .ok_or(Error::CandidateNotFound)?;
    let author = candidate.artifact.payload().accountable_resident_id;
    if evaluator == author {
        return Err(Error::SelfReview);
    }
    if !candidate.mission.members.iter().any(|member| {
        member.resident_id == evaluator && member.admission_configuration_id == configuration
    }) {
        return Err(Error::ReviewerNotAdmitted);
    }
    let rubric = Digest::of(
        RAW,
        include_bytes!("../../resources/evaluation/outcome-fidelity-v1.txt"),
    );
    let identity = RequestIdentity {
        workspace: candidate.mission.workspace_id,
        mission: candidate.mission.id,
        project: candidate.mission.project_id,
        manifest: candidate.manifest.digest().into(),
        artifact: candidate.artifact.digest().into(),
        content: (&candidate.artifact.payload().content_digest).into(),
        author,
        evaluator,
        configuration,
        rubric,
    };
    Ok((candidate, identity))
}

fn grant_matches(
    store: &SyntheticReviewStore,
    identity: &RequestIdentity,
) -> Result<SyntheticGrant, Error> {
    let grant = store.grant.as_ref().ok_or(Error::PolicyUnresolved)?;
    if grant.store != store.identity || !grant.matches(identity) {
        return Err(Error::PolicyUnresolved);
    }
    Ok(grant.clone())
}

impl SyntheticGrant {
    fn matches(&self, identity: &RequestIdentity) -> bool {
        self.version == 1
            && !self.grant_id.is_nil()
            && self.workspace_id == identity.workspace
            && self.mission_id == identity.mission
            && self.manifest_digest == identity.manifest.value
            && self.artifact_digest == identity.artifact.value
            && self.author_resident_id == identity.author
            && self.evaluator_resident_id == identity.evaluator
            && self.evaluator_configuration_id == identity.configuration
            && self.rubric_digest == identity.rubric.value
    }
}

pub(super) fn prepare(
    service: &CandidateEvaluationService,
    store: &SyntheticReviewStore,
    manifest: &str,
    evaluator: Uuid,
    configuration: Uuid,
) -> Result<String, Error> {
    service.accounts.with_authenticated_store(|connection, _| {
        let tx = connection.transaction_with_behavior(TransactionBehavior::Deferred)?;
        store.verify_connection(&tx)?;
        if store.grant.is_none() {
            return Err(Error::PolicyUnresolved);
        }
        let (_, identity) = selected(service, &tx, manifest, evaluator, configuration)?;
        let key = identity.key()?;
        if let Some(existing) = by_key(&tx, service.workspace_id, &key)? {
            if existing.admission.identity != identity {
                return Err(Error::KeyConflict);
            }
        } else {
            grant_matches(store, &identity)?;
        }
        Ok(key)
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Admission {
    grant_kind: String,
    grant: SyntheticGrant,
    identity: RequestIdentity,
    attempt: Uuid,
    run: Uuid,
    invocation: Uuid,
    generation: Uuid,
    purpose: String,
    request_key: String,
    packet: Digest,
    request_digest: Digest,
    binding_digest: Digest,
    charter_revision: u32,
    pause_generation: u64,
    requested_at_ms: i64,
    deadline_at_ms: i64,
    /// Present only on a separately granted successor; absent fields keep every original
    /// admission's canonical bytes and digest unchanged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    successor: Option<successor::SuccessorLink>,
}

fn to_bytes<T: Serialize>(value: &T) -> Result<Vec<u8>, Error> {
    serde_json::to_vec(value).map_err(|_| Error::EvidenceUnavailable)
}

fn digest_bytes(codec: &str, bytes: &[u8]) -> [u8; 32] {
    let mut preimage = codec.as_bytes().to_vec();
    preimage.push(0);
    preimage.extend_from_slice(bytes);
    sha256(&preimage)
}

fn append_event(
    tx: &Transaction<'_>,
    admission: &Admission,
    kind: &str,
    extras: Value,
    now: i64,
) -> Result<i64, Error> {
    let mut payload = json!({
        "version": 1, "attemptId": admission.attempt, "runId": admission.run,
        "invocationId": admission.invocation,
    });
    let fields = payload.as_object_mut().ok_or(Error::EvidenceUnavailable)?;
    fields.extend(
        extras
            .as_object()
            .ok_or(Error::EvidenceUnavailable)?
            .clone(),
    );
    Ok(crate::event_chain::append_event(
        tx,
        &admission.identity.workspace.to_string(),
        kind,
        &payload.to_string(),
        now,
    )?)
}

pub(super) fn request(
    service: &CandidateEvaluationService,
    store: &SyntheticReviewStore,
    manifest: &str,
    evaluator: Uuid,
    configuration: Uuid,
    offered_key: &str,
) -> Result<EvaluationAttempt, Error> {
    let (attempt, task) = admit(
        service,
        store,
        manifest,
        evaluator,
        configuration,
        offered_key,
    )?;
    if let Some(AdmittedTask { permit, request }) = task {
        start_task(permit, request, Arc::clone(&store.receipt));
    }
    Ok(attempt)
}

struct AdmittedTask {
    permit: SyntheticTaskPermit,
    request: Vec<u8>,
}

fn admit(
    service: &CandidateEvaluationService,
    store: &SyntheticReviewStore,
    manifest: &str,
    evaluator: Uuid,
    configuration: Uuid,
    offered_key: &str,
) -> Result<(EvaluationAttempt, Option<AdmittedTask>), Error> {
    let deadline = Instant::now() + Duration::from_millis(DEADLINE_MS as u64);
    service
        .accounts
        .with_authenticated_store(|connection, now| {
            let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
            store.verify_connection(&tx)?;
            if store.grant.is_none() {
                return Err(Error::PolicyUnresolved);
            }
            let (candidate, identity) = selected(service, &tx, manifest, evaluator, configuration)?;
            let key = identity.key()?;
            if key != offered_key {
                return Err(Error::KeyConflict);
            }
            if let Some(held) = by_key(&tx, service.workspace_id, &key)? {
                if held.admission.identity != identity {
                    return Err(Error::KeyConflict);
                }
                return Ok((held.attempt, None));
            }
            let (admission, request) = admit_within(
                service,
                &tx,
                now,
                candidate,
                identity,
                key,
                |identity| grant_matches(store, identity),
                None,
            )?;
            tx.commit()?;
            started(service, store, admission, request, deadline)
        })
}

/// Every current admission rule after the key, from Pause through the frozen packet, then the
/// durable admission. Shared by the original request and the fixture successor so the successor can
/// never take a shorter path. The caller commits and only then starts the task.
#[allow(clippy::too_many_arguments)]
fn admit_within(
    service: &CandidateEvaluationService,
    tx: &Transaction<'_>,
    now: i64,
    candidate: ProvenCandidate,
    identity: RequestIdentity,
    key: String,
    grant: impl FnOnce(&RequestIdentity) -> Result<SyntheticGrant, Error>,
    successor: Option<successor::SuccessorLink>,
) -> Result<(Admission, Vec<u8>), Error> {
    let (evaluator, configuration) = (identity.evaluator, identity.configuration);
    let (paused, pause_generation) =
        crate::dispatch::verified_pilot_pause(tx).map_err(|_| Error::EvidenceUnavailable)?;
    if paused {
        return Err(Error::Paused);
    }
    let (busy, lost): (bool, bool) = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM runs WHERE kind=?1 AND state='requesting'),
            EXISTS(SELECT 1 FROM runs WHERE kind=?1 AND state='unconfirmed')",
        [RUN_KIND],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    if lost {
        return Err(Error::UnresolvedAttempt);
    }
    if busy {
        return Err(Error::ConcurrencyReached);
    }
    let grant = grant(&identity)?;
    let context = service
        .context_for_candidate(tx, candidate)
        .map_err(context_error)?;
    let evaluator_evidence = context
        .current_evaluator_evidence()
        .iter()
        .find(|proof| proof.admitted().resident_id == evaluator)
        .ok_or(Error::ReviewerNotAdmitted)?;
    let activation = evaluator_evidence
        .activation()
        .ok_or(Error::PolicyUnresolved)?
        .configured();
    if activation.id != grant.activation_id
        || !evaluator_evidence.gaps().is_empty()
        || !activation
            .approved_features
            .contains(&crate::ProviderFeature::Completion)
    {
        return Err(Error::PolicyUnresolved);
    }
    let scope = TrialPacketScope {
        workspace_id: identity.workspace,
        mission_id: identity.mission,
        manifest_sha256: raw_digest(&identity.manifest.value)?,
        artifact_sha256: raw_digest(&identity.artifact.value)?,
        evaluator: Evaluator {
            resident_id: evaluator,
            configuration_id: configuration,
        },
        activation_id: grant.activation_id,
        rubric_sha256: raw_digest(&identity.rubric.value)?,
        cap: PACKET_CAP,
    };
    let packet = packet::freeze(tx, &context, &scope).map_err(|_| Error::EvidenceUnavailable)?;
    let request =
        packet::prepare_scripted_request(&packet).map_err(|_| Error::EvidenceUnavailable)?;
    let charter =
        crate::project::current_charter_revision(tx, service.workspace_id, identity.project)
            .map_err(|_| Error::EvidenceUnavailable)?
            .ok_or(Error::EvidenceUnavailable)?;
    let admission = Admission {
        grant_kind: GRANT_LABEL.to_owned(),
        grant,
        identity,
        attempt: Uuid::new_v4(),
        run: Uuid::new_v4(),
        invocation: Uuid::new_v4(),
        generation: Uuid::new_v4(),
        purpose: PURPOSE.to_owned(),
        request_key: key,
        packet: packet.digest().into(),
        request_digest: Digest::of(RAW, &request.bytes),
        binding_digest: Digest::of(RAW, &to_bytes(&activation.binding)?),
        charter_revision: charter,
        pause_generation,
        requested_at_ms: now,
        deadline_at_ms: now
            .checked_add(DEADLINE_MS)
            .ok_or(Error::EvidenceUnavailable)?,
        successor,
    };
    write_admission(tx, &admission, packet.bytes(), &request)?;
    Ok((admission, request.bytes))
}

type StartedTask = Option<AdmittedTask>;

/// Mint the single-use permit for a committed admission. Call only after COMMIT.
fn started(
    service: &CandidateEvaluationService,
    store: &SyntheticReviewStore,
    admission: Admission,
    request: Vec<u8>,
    deadline: Instant,
) -> Result<(EvaluationAttempt, StartedTask), Error> {
    let attempt = view(&admission, State::Requesting)?;
    let permit = SyntheticTaskPermit {
        path: store.path.clone(),
        identity: store.identity,
        inode_lock: Arc::clone(&store.inode_lock),
        account: Arc::clone(&service.accounts),
        admission,
        deadline,
    };
    Ok((attempt, Some(AdmittedTask { permit, request })))
}

fn write_admission(
    tx: &Transaction<'_>,
    held: &Admission,
    input: &[u8],
    request: &packet::ScriptedRequest,
) -> Result<(), Error> {
    let identity = &held.identity;
    let workspace = identity.workspace.to_string();
    let run = held.run.to_string();
    let now = held.requested_at_ms;
    tx.execute(
        "INSERT INTO runs (workspace_id,id,project_id,kind,repository_applicability,repository_revision,
                           charter_revision,state,lease_expires_at_ms,started_at_ms,ended_at_ms)
         VALUES (?1,?2,?3,?4,'not_applicable',NULL,?5,'requesting',?6,?7,NULL)",
        params![workspace, run, identity.project.to_string(), RUN_KIND, held.charter_revision,
            now.checked_add(INITIAL_LEASE_MS).ok_or(Error::EvidenceUnavailable)?, now],
    )?;
    let invocation = InvocationAdmissionV1 {
        invocation_id: held.invocation,
        workspace_id: identity.workspace,
        project_id: identity.project,
        mission_id: identity.mission,
        resident_id: identity.evaluator,
        admitted_configuration_id: identity.configuration,
        activation_id: held.grant.activation_id,
        authority: RetainedAuthority {
            reference: GRANT_LABEL.to_owned(),
            claimed_digest: sha256(&to_bytes(&held.grant)?),
        },
        binding: RetainedBinding {
            reference: "synthetic-trial-activation".to_owned(),
            claimed_digest: raw_digest(&held.binding_digest.value)?,
        },
        prompt_profile: crate::candidate_evaluation_packet::CANONICALIZER.to_owned(),
        claimed_prompt_digest: sha256(&request.prompt),
        claimed_prompt_bytes_len: u32::try_from(request.prompt.len())
            .map_err(|_| Error::EvidenceUnavailable)?,
        adapter_profile: "beacon.synthetic-review.request.v1".to_owned(),
        claimed_request_digest: sha256(&request.bytes),
        claimed_request_bytes_len: u32::try_from(request.bytes.len())
            .map_err(|_| Error::EvidenceUnavailable)?,
        limits: RetainedLimits {
            request_bytes: ENVELOPE_CEILING,
            response_bytes: ENVELOPE_CEILING,
            prefix_bytes: 4096,
        },
        owner_basis: OwnerAuthorizationBasis::Owner,
        admitted_at_ms: now,
    };
    admit_invocation_within(
        tx,
        identity.workspace,
        &invocation,
        &request.prompt,
        &request.bytes,
    )
    .map_err(|_| Error::EvidenceUnavailable)?;
    let bytes = to_bytes(held)?;
    let digest = digest_bytes(ADMISSION_CODEC, &bytes);
    let event = append_event(
        tx,
        held,
        "evaluation.request.admitted",
        json!({"admissionDigest":HEXLOWER.encode(&digest)}),
        now,
    )?;
    tx.execute(
        "INSERT INTO evaluation_attempts (workspace_id,id,request_key,run_id,invocation_id,project_id,
           mission_id,purpose,task_generation,admitted_at_ms,hard_deadline_at_ms,accept_unclosed,
           canonicalizer,sha256,canonical_bytes,input_bytes,admission_event_seq)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17)",
        params![workspace, held.attempt.to_string(), held.request_key, run, held.invocation.to_string(),
            identity.project.to_string(), identity.mission.to_string(), PURPOSE, held.generation.to_string(),
            now, held.deadline_at_ms, held.grant.accept_unclosed, ADMISSION_CODEC, &digest[..], bytes, input, event],
    )?;
    Ok(())
}

/// Single-use authority for actual observations of one committed synthetic task.
pub(crate) struct SyntheticTaskPermit {
    path: PathBuf,
    identity: FileIdentity,
    inode_lock: Arc<File>,
    account: Arc<crate::OperatorAccountService>,
    admission: Admission,
    deadline: Instant,
}

impl SyntheticTaskPermit {
    fn verify_on_connection(
        &self,
        account: &crate::OperatorAccountService,
        tx: &Transaction<'_>,
    ) -> Result<reader::Held, Error> {
        if !std::ptr::eq(account, self.account.as_ref()) {
            return Err(Error::EvidenceUnavailable);
        }
        verify_bound_connection(tx, &self.path, self.identity, &self.inode_lock)
            .map_err(|_| Error::EvidenceUnavailable)?;
        let held = load(
            tx,
            self.admission.identity.workspace,
            self.admission.attempt,
        )?
        .ok_or(Error::EvidenceUnavailable)?;
        if held.admission != self.admission || held.attempt.state != State::Requesting {
            return Err(Error::EvidenceUnavailable);
        }
        Ok(held)
    }

    pub(crate) fn dispatch_on_connection(
        &self,
        account: &crate::OperatorAccountService,
        connection: &mut Connection,
        receipt: &mut File,
        request: &[u8],
    ) -> Result<Vec<u8>, Error> {
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        self.verify_on_connection(account, &tx)?;
        let (paused, generation) =
            crate::dispatch::verified_pilot_pause(&tx).map_err(|_| Error::EvidenceUnavailable)?;
        if paused || generation != self.admission.pause_generation {
            return Err(Error::Paused);
        }
        let now = crate::unix_time_ms().map_err(|_| Error::EvidenceUnavailable)?;
        if now >= self.admission.requested_at_ms + INITIAL_LEASE_MS {
            return Err(Error::TrialLeaseExpired);
        }
        if Instant::now() >= self.deadline
            || now >= self.admission.deadline_at_ms
            || Digest::of(RAW, request) != self.admission.request_digest
        {
            return Err(Error::EvidenceUnavailable);
        }
        // The local peer has no network surface. Hold the writer boundary across its acceptance
        // so Pause cannot interleave between the gate and this local observation.
        let reply = packet::execute_scripted_peer(receipt, self.admission.attempt, request)
            .map_err(|_| Error::EvidenceUnavailable)?;
        tx.commit()?;
        Ok(reply)
    }

    pub(crate) fn finish_on_connection(
        &self,
        account: &crate::OperatorAccountService,
        connection: &mut Connection,
        response: Vec<u8>,
    ) -> Result<(), Error> {
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let held = self.verify_on_connection(account, &tx)?;
        let now = crate::unix_time_ms().map_err(|_| Error::EvidenceUnavailable)?;
        terminal::finish(&tx, &held.admission, &held.packet, response, now)?;
        tx.commit()?;
        Ok(())
    }

    pub(crate) fn mark_lost_on_connection(
        self,
        account: &crate::OperatorAccountService,
        connection: &mut Connection,
        lease_expired: bool,
    ) -> Result<(), Error> {
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let held = self.verify_on_connection(account, &tx)?;
        let now = crate::unix_time_ms().map_err(|_| Error::EvidenceUnavailable)?;
        let cause = if lease_expired {
            LossCause::LeaseExpired
        } else {
            LossCause::TaskLost
        };
        terminal::mark_lost(&tx, &held.admission, now, cause)?;
        tx.commit()?;
        Ok(())
    }
}

fn report_loss(permit: SyntheticTaskPermit, reason: &dyn std::fmt::Display, lease_expired: bool) {
    eprintln!("synthetic review {}: {reason}", permit.admission.attempt);
    let account = Arc::clone(&permit.account);
    if let Err(error) = account.lose_synthetic_evaluation(permit, lease_expired) {
        eprintln!(
            "synthetic review: could not retain loss; exclusive startup recovery will recheck: {error}"
        );
    }
}

fn start_task(permit: SyntheticTaskPermit, request: Vec<u8>, receipt: Arc<File>) {
    let (sender, receiver) = std::sync::mpsc::sync_channel::<SyntheticTaskPermit>(1);
    let worker = std::thread::Builder::new()
        .name("beacon-offline-review".to_owned())
        .spawn(move || {
            let Ok(permit) = receiver.recv() else {
                return;
            };
            let account = Arc::clone(&permit.account);
            let actual = receipt
                .try_clone()
                .map_err(|_| Error::EvidenceUnavailable)
                .and_then(|mut receipt| {
                    account.dispatch_synthetic_evaluation(&permit, &mut receipt, &request)
                });
            match actual {
                Ok(response) => {
                    if let Err(error) = account.finish_synthetic_evaluation(permit, response) {
                        eprintln!("synthetic review: could not retain the response: {error}");
                    }
                }
                Err(error) => {
                    report_loss(permit, &error, matches!(error, Error::TrialLeaseExpired))
                }
            }
        });
    match worker {
        Ok(_) => {
            if let Err(error) = sender.send(permit) {
                report_loss(error.0, &"worker did not take custody", false);
            }
        }
        Err(error) => report_loss(permit, &error, false),
    }
}

fn startup_error(error: Error) -> rusqlite::Error {
    rusqlite::Error::ToSqlConversionFailure(Box::new(error))
}

fn all_attempt_ids(tx: &Transaction<'_>) -> Result<Vec<(Uuid, Uuid)>, Error> {
    let mut statement = tx.prepare(
        "SELECT workspace_id,id FROM evaluation_attempts ORDER BY workspace_id,id LIMIT 65",
    )?;
    let ids = statement
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if ids.len() > 64 {
        return Err(Error::EvidenceUnavailable);
    }
    ids.into_iter()
        .map(|(workspace, id)| {
            let parse = |text: &str| Uuid::parse_str(text).map_err(|_| Error::EvidenceUnavailable);
            Ok((parse(&workspace)?, parse(&id)?))
        })
        .collect()
}

pub(crate) fn verify_store_within(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    let ids = all_attempt_ids(tx).map_err(startup_error)?;
    let mut count = 0_i64;
    for (workspace, id) in ids {
        let held = load(tx, workspace, id)
            .map_err(startup_error)?
            .ok_or_else(|| startup_error(Error::EvidenceUnavailable))?;
        count += match held.attempt.state {
            State::Requesting => 1,
            State::Interrupted if held.attempt.accepted_unclosed => 3,
            _ => 2,
        };
    }
    let events: i64 = tx.query_row(
        "SELECT count(*) FROM events WHERE kind IN
          ('evaluation.request.admitted','evaluation.request.unconfirmed','evaluation.request.finished')",
        [], |row| row.get(0),
    )?;
    let orphan_runs: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM runs r WHERE r.kind='model_evaluation' AND NOT EXISTS
           (SELECT 1 FROM evaluation_attempts a WHERE a.workspace_id=r.workspace_id AND a.run_id=r.id))",
        [], |row| row.get(0),
    )?;
    let producers: i64 = tx.query_row("SELECT count(*) FROM evaluation_producers", [], |row| {
        row.get(0)
    })?;
    if events != count || orphan_runs || producers != 0 {
        return Err(startup_error(Error::EvidenceUnavailable));
    }
    Ok(())
}

/// The successor already holds the store-inode lock. Never infer delivery from the trial side log
/// and never reconstruct a permit for an already committed task.
pub(crate) fn reconcile_lost_within(tx: &Transaction<'_>, now: i64) -> rusqlite::Result<()> {
    verify_store_within(tx)?;
    for (workspace, id) in all_attempt_ids(tx).map_err(startup_error)? {
        let held = load(tx, workspace, id)
            .map_err(startup_error)?
            .ok_or_else(|| startup_error(Error::EvidenceUnavailable))?;
        if held.attempt.state == State::Requesting {
            terminal::mark_lost(tx, &held.admission, now, LossCause::SupervisorLost)
                .map_err(startup_error)?;
        }
    }
    Ok(())
}

pub(crate) fn verify_store_after_recovery(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    verify_store_within(tx)?;
    let requesting: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM runs WHERE kind='model_evaluation' AND state='requesting')",
        [],
        |row| row.get(0),
    )?;
    if requesting {
        return Err(startup_error(Error::EvidenceUnavailable));
    }
    Ok(())
}
