//! One real feature through the whole library path, on disposable copies of the Sample Project.
//!
//! The feature is `TaskTracker::reopen`. It is checked by the Sample Project's own two commands in
//! the real sandbox, proposed, decided, landed in a Beacon-made copy, checked again where it
//! landed, and read back after a restart.
//!
//! **What this does not show.** The change was written outside Beacon by the author of this file,
//! who also chose the checks; no Resident produced or reviewed it, and this file acts as the Owner.
//! That the checked bytes are the landed bytes is asserted HERE, by comparing Git trees. Beacon
//! stores no such link, and its own Receipt still names the checks among what it did not verify.
//! `docs/implementation/reopen-loop.md` says the same for a reader who will not open this file.
//!
//! **Nothing here skips.** A missing tool or a host that cannot enforce the sandbox fails by name:
//! a loop that quietly checked nothing would read exactly like one that passed.
//!
//! Rows B1 to B9 in the assertion messages are the acceptance rows listed in that document.

use std::fs;
use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, OnceLock};
use std::thread::{self, JoinHandle};

use beacond::{
    AccessOrigin, BeaconCapability, Candidate, CandidateImages, CandidateService, DeclaredCheck,
    DeclaredCheckService, DispatchOutcome, DispatchReceipt, DispatchService, ExecutionBounds,
    ExecutionOutcome, ExecutionReceipt, ExecutionRecord, LocalModelActivationService,
    LocalModelEndpoint, MissionDraft, MissionMemberDraft, MissionService, NotVerified,
    OperatorAccountError, OperatorAccountService, PreflightOutcome, ProjectPolicyDraft,
    ProjectPolicyService, ProjectRepositoryService, Proposal, ProposalService, ProviderFeature,
    RepositoryDraft, RepositorySourceKind, ResidentConfigurationService, ResidentLifecycleService,
    Ruling, RulingDecision, RulingService, RulingSupersedes, SampleProjectError,
    SampleProjectInstallation, SampleProjectService, SampleProjectStatus, SecretString,
    StarterOrganizationService, StarterResidentDraft, StarterRole, StartupConfig, StartupReport,
    Supervisor, SuppliedContent, TeamDraft, TeamLeadAmbiguityRule, TeamLeadAvailabilityRule,
    TeamLeadConflictRule, TeamLeadSelectionPolicy, TeamMemberDraft, TeamService,
    TrackRecordEvidenceKind, TrackRecordRequirement, detect_sandbox,
};
use rusqlite::{Connection, params};
use serde::de::DeserializeOwned;
use sha2::{Digest, Sha256};
use uuid::Uuid;

const PASSPHRASE: &str = "a long local passphrase";
const MODEL_NAME: &str = "qwen3.8:27b";
const MODEL_DIGEST: &str = "22130167c4c20e20c7b71454612966ca8e8171e9b3cc8ab6ce8aa6cbfec79643";

// ---------------------------------------------------------------------------------------------
// The change
// ---------------------------------------------------------------------------------------------

/// The one file the change touches.
const TARGET: &str = "src/lib.rs";
/// The method goes in front of this line of the bundled file, and the tests in front of that one.
const METHOD_ANCHOR: &str = "    pub fn tasks(&self) -> &[Task] {\n";
const TESTS_ANCHOR: &str = "    #[test]\n    fn empty_titles_and_unknown_tasks_are_refused() {\n";

const REOPEN: &str = r#"    pub fn reopen(&mut self, index: usize) -> Result<(), &'static str> {
        let task = self.tasks.get_mut(index).ok_or("task was not found")?;
        task.state = TaskState::Open;
        Ok(())
    }

"#;

const REOPEN_TESTS: &str = r#"    #[test]
    fn a_done_task_can_be_reopened() {
        let mut tracker = TaskTracker::default();
        tracker.add("Verify the proving loop").unwrap();
        tracker.complete(0).unwrap();

        tracker.reopen(0).unwrap();

        assert_eq!(tracker.tasks()[0].state(), TaskState::Open);
    }

    #[test]
    fn reopening_an_unknown_task_is_refused() {
        let mut tracker = TaskTracker::default();

        assert_eq!(tracker.reopen(0), Err("task was not found"));
    }

    #[test]
    fn reopening_one_task_leaves_its_neighbours_alone() {
        let mut tracker = TaskTracker::default();
        for title in ["First", "Second", "Third"] {
            tracker.add(title).unwrap();
        }
        for index in 0..3 {
            tracker.complete(index).unwrap();
        }

        tracker.reopen(1).unwrap();

        let tasks: Vec<_> = tracker
            .tasks()
            .iter()
            .map(|task| (task.title(), task.state()))
            .collect();
        assert_eq!(
            tasks,
            [
                ("First", TaskState::Done),
                ("Second", TaskState::Open),
                ("Third", TaskState::Done),
            ]
        );
    }

"#;

const REOPENED: &str = "a_done_task_can_be_reopened";
const UNKNOWN: &str = "reopening_an_unknown_task_is_refused";
const NEIGHBOURS: &str = "reopening_one_task_leaves_its_neighbours_alone";

/// The bundled file with `method` and the feature's tests added, and nothing else.
fn with_method(bundled: &str, method: &str) -> String {
    for anchor in [METHOD_ANCHOR, TESTS_ANCHOR] {
        assert_eq!(
            bundled.matches(anchor).count(),
            1,
            "the bundled file no longer holds {anchor:?} exactly once"
        );
    }
    bundled
        .replace(METHOD_ANCHOR, &format!("{method}{METHOD_ANCHOR}"))
        .replace(TESTS_ANCHOR, &format!("{REOPEN_TESTS}{TESTS_ANCHOR}"))
}

/// `reopen` with its one effective statement replaced.
fn reopen_doing(statement: &str) -> String {
    let real = "task.state = TaskState::Open;";
    assert_eq!(REOPEN.matches(real).count(), 1);
    REOPEN.replace(real, statement)
}

// ---------------------------------------------------------------------------------------------
// The toolchain and the checks
// ---------------------------------------------------------------------------------------------

/// The folder that really holds the Rust tools, never a wrapper or a rustup shim.
///
/// Cargo names itself in `CARGO` when it runs a test; without that, whichever `rustc` this
/// directory selects is asked. Either way the answer comes from the compiler's own sysroot, so a
/// shim earlier on the path cannot be mistaken for the tool.
fn toolchain() -> PathBuf {
    let rustc = std::env::var_os("CARGO")
        .map(|cargo| PathBuf::from(cargo).with_file_name("rustc"))
        .filter(|rustc| rustc.is_file())
        .unwrap_or_else(|| PathBuf::from("rustc"));
    let output = Command::new(&rustc)
        .args(["--print", "sysroot"])
        .output()
        .unwrap_or_else(|error| panic!("cannot run {}: {error}", rustc.display()));
    assert!(
        output.status.success(),
        "{} --print sysroot failed: {}",
        rustc.display(),
        String::from_utf8_lossy(&output.stderr)
    );
    let tools = Path::new(String::from_utf8(output.stdout).unwrap().trim()).join("bin");
    for tool in ["cargo", "rustc", "cargo-fmt", "rustfmt"] {
        assert!(
            tools.join(tool).is_file(),
            "this test needs {tool} in {}, and it is not there",
            tools.display()
        );
    }
    tools
}

/// Where a check looks for programs: the real Rust tools, then the system's compiler and linker.
fn search_path(tools: &Path) -> String {
    let tools = tools.to_str().expect("the tool folder has a UTF-8 name");
    format!("{tools}:/usr/bin:/bin")
}

/// Keeps lld to one thread. lld starts one per core and each reserves address space, so under the
/// default ceiling the same check otherwise passes or fails by the size of the machine.
const ONE_LLD_THREAD: &str = "-Clink-arg=-Wl,--threads=1";

/// The compiler flags the checks need on this machine: [`ONE_LLD_THREAD`] when lld does the
/// linking, and none otherwise, because GNU ld refuses that option and uses one thread anyway.
///
/// Decided by linking a small program exactly as a check would and reading who linked it from the
/// result. Looking for an lld file would only show that one is installed.
fn linker_flags(tools: &Path) -> Option<&'static str> {
    static FLAGS: OnceLock<Option<&'static str>> = OnceLock::new();
    *FLAGS.get_or_init(|| {
        let refused = match links_with_lld(tools, Some(ONE_LLD_THREAD)) {
            Ok(true) => return Some(ONE_LLD_THREAD),
            Ok(false) => None,
            Err(reason) => Some(reason),
        };
        match links_with_lld(tools, None) {
            Ok(false) => None,
            Ok(true) => panic!("lld links here and refused {ONE_LLD_THREAD}: {refused:?}"),
            Err(reason) => panic!("this test needs a working linker: {reason}"),
        }
    })
}

/// Build and run a program that names its own file, and read the linker's signature in that file.
fn links_with_lld(tools: &Path, flags: Option<&str>) -> Result<bool, String> {
    let package = TempRoot(std::env::temp_dir().join(format!("beacond-linker-{}", Uuid::new_v4())));
    fs::create_dir_all(package.0.join("src")).unwrap();
    fs::write(
        package.0.join("Cargo.toml"),
        "[package]\nname = \"linker-probe\"\nedition = \"2024\"\n[workspace]\n",
    )
    .unwrap();
    fs::write(
        package.0.join("src/main.rs"),
        "fn main() { println!(\"{}\", std::env::current_exe().unwrap().display()); }\n",
    )
    .unwrap();
    let output = Command::new(tools.join("cargo"))
        .args(["run", "--quiet", "--offline"])
        .current_dir(&package.0)
        .env_clear()
        .env("PATH", search_path(tools))
        .env("TMPDIR", ".")
        .envs(flags.map(|flags| ("RUSTFLAGS", flags)))
        .output()
        .map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).into_owned());
    }
    let program = fs::read(String::from_utf8(output.stdout).unwrap().trim()).unwrap();
    let signature = b"Linker: LLD ";
    Ok(program
        .windows(signature.len())
        .any(|bytes| bytes == signature))
}

/// The Sample Project's own two commands, told where the tools are.
///
/// Beacon clears the environment and confines writes to the worktree, so the tool folder and a
/// writable temporary folder are named in the command itself.
fn runnable_checks() -> Vec<DeclaredCheck> {
    let tools = toolchain();
    let mut settings = vec![
        "/usr/bin/env".to_owned(),
        format!("PATH={}", search_path(&tools)),
        "TMPDIR=.".to_owned(),
    ];
    settings.extend(linker_flags(&tools).map(|flags| format!("RUSTFLAGS={flags}")));
    let check = |name: &str, command: &[&str]| DeclaredCheck {
        name: name.to_owned(),
        argv: settings
            .iter()
            .cloned()
            .chain(command.iter().map(|word| (*word).to_owned()))
            .collect(),
        working_directory: ".".to_owned(),
    };
    vec![
        check("format", &["cargo", "fmt", "--all", "--", "--check"]),
        check("test", &["cargo", "test", "--locked"]),
    ]
}

/// The `cargo` each recorded check found first is the toolchain's own.
///
/// Read from the Receipt, not from what this file meant to declare. The compiler beside that
/// `cargo` has to name the same folder as its home; a wrapper or a rustup shim lives elsewhere.
fn assert_real_tools(receipt: &ExecutionReceipt) {
    for check in &receipt.checks {
        let first = check
            .argv
            .iter()
            .find_map(|word| word.strip_prefix("PATH="))
            .and_then(|path| path.split(':').next())
            .map(PathBuf::from)
            .expect("a runnable check names its search path");
        assert!(
            first.join("cargo").is_file(),
            "no cargo in {}, so the check used another one",
            first.display()
        );
        let home = Command::new(first.join("rustc"))
            .args(["--print", "sysroot"])
            .output()
            .unwrap_or_else(|error| {
                panic!("{} is not a toolchain folder: {error}", first.display())
            });
        let home = PathBuf::from(String::from_utf8(home.stdout).unwrap().trim()).join("bin");
        assert_eq!(
            fs::canonicalize(&first).unwrap(),
            fs::canonicalize(&home).unwrap(),
            "the checks ran a wrapper or a shim, not the toolchain's own cargo"
        );
    }
}

/// The Cargo command a check runs: the word after `cargo`.
fn subcommand(check: &ExecutionRecord) -> &str {
    let cargo = check.argv.iter().position(|word| word == "cargo").unwrap();
    &check.argv[cargo + 1]
}

/// Each check's exit code, or `None` for one that did not run to an exit.
fn exit_codes(receipt: &ExecutionReceipt) -> Vec<(&str, Option<i32>)> {
    receipt
        .checks
        .iter()
        .map(|check| {
            let code = match check.outcome {
                ExecutionOutcome::Exited { code } => Some(code),
                _ => None,
            };
            (subcommand(check), code)
        })
        .collect()
}

/// Every check exited 0, the feature's own tests are among those that ran, and the Run was pinned
/// to `revision`. The summary is never consulted: `Completed` says only that the checks ran.
fn assert_checks_pass(receipt: &ExecutionReceipt, revision: &str, row: &str) {
    assert_eq!(
        exit_codes(receipt),
        [("fmt", Some(0)), ("test", Some(0))],
        "{row}: a check of the real change did not exit 0: {:#?}",
        receipt.checks
    );
    for test in [REOPENED, UNKNOWN, NEIGHBOURS] {
        assert!(
            receipt.checks[1]
                .stdout
                .contains(&format!("test tests::{test} ... ok")),
            "{row}: {test} did not run and pass: {:#?}",
            receipt.checks[1]
        );
    }
    assert_eq!(
        receipt.admitted_by.base_revision, revision,
        "{row}: the checks ran at another revision"
    );
}

// ---------------------------------------------------------------------------------------------
// Repositories
// ---------------------------------------------------------------------------------------------

fn git(repository: &Path, arguments: &[&str]) -> String {
    // Like the product's Git runner, keep the caller's index and Git settings
    // out of the disposable copy, even when this test runs from a Git hook.
    let output = Command::new("git")
        .args(arguments)
        .current_dir(repository)
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_REPLACE_OBJECTS", "1")
        .env("GIT_GRAFT_FILE", "/dev/null")
        .env("GIT_SHALLOW_FILE", "/dev/null")
        .env("GIT_AUTHOR_NAME", "Beacon Test")
        .env("GIT_AUTHOR_EMAIL", "test@example.invalid")
        .env("GIT_COMMITTER_NAME", "Beacon Test")
        .env("GIT_COMMITTER_EMAIL", "test@example.invalid")
        .output()
        .expect("git is available in the test environment");
    assert!(
        output.status.success(),
        "git {arguments:?} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

fn head(repository: &Path) -> String {
    git(repository, &["rev-parse", "HEAD"])
}

fn tree(repository: &Path, revision: &str) -> String {
    git(repository, &["rev-parse", &format!("{revision}^{{tree}}")])
}

/// Every path below `root`, `.git` included, with its mode and its exact bytes. Runs no Git, which
/// could itself refresh the index it was asked to measure.
fn every_byte(root: &Path) -> Vec<(PathBuf, u32, Vec<u8>)> {
    let mut entries = Vec::new();
    let mut pending = vec![root.to_owned()];
    while let Some(directory) = pending.pop() {
        for entry in fs::read_dir(directory).unwrap() {
            let path = entry.unwrap().path();
            let metadata = fs::symlink_metadata(&path).unwrap();
            let bytes = if metadata.is_symlink() {
                fs::read_link(&path)
                    .unwrap()
                    .as_os_str()
                    .as_bytes()
                    .to_vec()
            } else if metadata.is_dir() {
                pending.push(path.clone());
                Vec::new()
            } else {
                fs::read(&path).unwrap()
            };
            entries.push((path, metadata.mode(), bytes));
        }
    }
    entries.sort();
    entries
}

/// The paths whose bytes, mode or existence differ, so a failure names files instead of dumping
/// them.
fn changed_paths(
    before: &[(PathBuf, u32, Vec<u8>)],
    after: &[(PathBuf, u32, Vec<u8>)],
) -> Vec<PathBuf> {
    let mut changed: Vec<_> = before
        .iter()
        .filter(|entry| !after.contains(entry))
        .chain(after.iter().filter(|entry| !before.contains(entry)))
        .map(|(path, _, _)| path.clone())
        .collect();
    changed.sort();
    changed.dedup();
    changed
}

// ---------------------------------------------------------------------------------------------
// The Proposal's published grammar, encoded independently of the crate
// ---------------------------------------------------------------------------------------------

fn sha256(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

fn push_string(out: &mut Vec<u8>, value: &str) {
    out.extend_from_slice(&(value.len() as u64).to_be_bytes());
    out.extend_from_slice(value.as_bytes());
}

fn push_count(out: &mut Vec<u8>, count: usize) {
    out.extend_from_slice(&u32::try_from(count).unwrap().to_be_bytes());
}

// ---------------------------------------------------------------------------------------------
// The Workspace
// ---------------------------------------------------------------------------------------------

struct TempRoot(PathBuf);

impl Drop for TempRoot {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// A Workspace whose Project is the installed Sample Project, with one admitted Mission.
struct Loop {
    root: TempRoot,
    accounts: Arc<OperatorAccountService>,
    workspace_id: Uuid,
    installation: SampleProjectInstallation,
    mission_id: Uuid,
    resident_id: Uuid,
    configuration_id: Uuid,
    checks: Vec<DeclaredCheck>,
}

impl Loop {
    fn new() -> Self {
        let sandbox = detect_sandbox();
        assert!(
            sandbox.admits_execution(),
            "this test needs a host that enforces the sandbox, and this one reports {sandbox:?}"
        );
        let checks = runnable_checks();

        let root =
            TempRoot(std::env::temp_dir().join(format!("beacond-reopen-{}", Uuid::new_v4())));
        fs::create_dir(&root.0).unwrap();
        let workspace_id = Self::bootstrap(&root.0).workspace.id;
        let accounts = Arc::new(OperatorAccountService::open(Self::store(&root.0)).unwrap());
        accounts
            .begin_password_setup(
                SecretString::new(PASSPHRASE.to_owned()),
                SecretString::new(PASSPHRASE.to_owned()),
            )
            .unwrap();
        accounts.complete_operator_setup(true).unwrap();

        let installation =
            SampleProjectService::new(Arc::clone(&accounts), workspace_id, Self::store(&root.0))
                .unwrap()
                .install()
                .unwrap()
                .installation;
        let (mission_id, resident_id, configuration_id) =
            admit_mission(&accounts, workspace_id, installation.project_id);
        Self {
            root,
            accounts,
            workspace_id,
            installation,
            mission_id,
            resident_id,
            configuration_id,
            checks,
        }
    }

    fn store(root: &Path) -> PathBuf {
        root.join("beacon.sqlite3")
    }

    fn bootstrap(root: &Path) -> StartupReport {
        Supervisor::bootstrap(StartupConfig {
            store_path: Self::store(root),
            initial_workspace_name: "Personal".to_owned(),
        })
        .expect("the store passes startup verification")
    }

    /// Stop, and start again over the same store. This consumes the running loop, and only what it
    /// returns can read a record back, so a test that skips the restart does not compile.
    fn restart(self) -> Reopened {
        let Self { root, accounts, .. } = self;
        Arc::into_inner(accounts).expect("nothing else still holds the old session");
        let startup = Self::bootstrap(&root.0);
        let accounts = Arc::new(OperatorAccountService::open(Self::store(&root.0)).unwrap());
        let reopened = Reopened {
            root,
            accounts,
            startup,
        };
        assert!(
            matches!(
                reopened.samples().status(),
                Err(SampleProjectError::Account(
                    OperatorAccountError::NotAuthenticated
                ))
            ),
            "B6: the old session survived the restart"
        );
        reopened
            .accounts
            .authenticate_password(
                SecretString::new(PASSPHRASE.to_owned()),
                AccessOrigin::SameMachine,
            )
            .unwrap();
        reopened
    }

    fn samples(&self) -> SampleProjectService {
        samples(&self.root.0, &self.accounts, self.workspace_id)
    }

    fn candidates(&self) -> CandidateService {
        CandidateService::new(Arc::clone(&self.accounts), self.workspace_id)
    }

    fn bundled_source(&self) -> String {
        fs::read_to_string(Path::new(&self.installation.repository_path).join(TARGET)).unwrap()
    }

    fn copy(&self, label: &str) -> PathBuf {
        self.samples()
            .copy_for_dispatch(self.root.0.join("copies"), label)
            .unwrap()
    }

    /// A copy with `source` committed on top of the bundled revision.
    fn copy_holding(&self, label: &str, source: &str) -> PathBuf {
        let copy = self.copy(label);
        fs::write(copy.join(TARGET), source).unwrap();
        git(&copy, &["add", "--", TARGET]);
        git(&copy, &["commit", "--quiet", "-m", "Candidate"]);
        copy
    }

    /// Point the Project at `repository`, at its current commit.
    fn bind(&self, repository: &Path) -> u32 {
        let repositories =
            ProjectRepositoryService::new(Arc::clone(&self.accounts), self.workspace_id);
        let previous = repositories
            .history(self.installation.project_id)
            .unwrap()
            .last()
            .map(|binding| binding.revision);
        repositories
            .bind(
                self.installation.project_id,
                self.installation.charter_revision,
                previous,
                RepositoryDraft {
                    source_kind: RepositorySourceKind::LocalPath,
                    source: repository.to_str().unwrap().to_owned(),
                    base_revision: head(repository),
                    declared_checks: self.checks.clone(),
                },
            )
            .unwrap()
            .revision
    }

    /// Run the Declared Checks the Project is bound to now, under Beacon's default bounds.
    fn execute(&self) -> ExecutionReceipt {
        let receipt = DeclaredCheckService::new(Arc::clone(&self.accounts), self.workspace_id)
            .execute(self.installation.project_id, ExecutionBounds::default())
            .unwrap();
        // A Cargo check leaves build output, so Beacon keeps the worktree and says so. The product
        // refuses to delete it; a test that left it behind would be its own kind of failure.
        if let Some(check) = receipt.checks.first() {
            let worktree = Path::new(&check.working_directory);
            if worktree.exists() {
                git(
                    Path::new(&receipt.admitted_by.source),
                    &["worktree", "remove", "--force", &check.working_directory],
                );
            }
            if let Some(scratch) = worktree.parent() {
                let _ = fs::remove_dir(scratch);
            }
        }
        receipt
    }

    fn check(&self, repository: &Path) -> ExecutionReceipt {
        self.bind(repository);
        let receipt = self.execute();
        assert_real_tools(&receipt);
        receipt
    }

    /// Bind the Project to `target`, submit the change from its current bytes to `after`, and
    /// record the Candidate that names both. Returns the two records.
    fn propose(&self, target: &Path, after: &str) -> (Proposal, Candidate) {
        let repository_revision = self.bind(target);
        let before = fs::read(target.join(TARGET)).unwrap();
        let bytes = self.proposal_bytes(repository_revision, &head(target), &before);
        let proposal = ProposalService::new(Arc::clone(&self.accounts), self.workspace_id)
            .submit(&bytes)
            .unwrap();
        let candidate = self
            .candidates()
            .record(
                &proposal.digest().value,
                &[CandidateImages {
                    pre_image_sha256: Some(sha256(&before)),
                    post_image_sha256: Some(sha256(after.as_bytes())),
                }],
            )
            .unwrap();
        (proposal, candidate)
    }

    fn proposal_bytes(&self, repository_revision: u32, base: &str, before: &[u8]) -> Vec<u8> {
        let mut out = b"beacon.proposal.v1\0".to_vec();
        for id in [
            self.workspace_id,
            self.installation.project_id,
            self.mission_id,
            self.resident_id,
            self.configuration_id,
        ] {
            out.extend_from_slice(id.as_bytes());
        }
        out.push(0x01); // requested on the Owner's word
        push_string(
            &mut out,
            "The Owner selected this Resident to request a change prepared outside Beacon.",
        );
        for revision in [self.installation.charter_revision, 1, repository_revision] {
            out.extend_from_slice(&revision.to_be_bytes());
        }
        push_string(&mut out, base);
        push_string(&mut out, "Let a completed task be reopened.");

        out.push(0x02); // readable context: one entry, then the digest of the entry list
        let mut context = Vec::new();
        push_count(&mut context, 1);
        push_string(&mut context, TARGET);
        context.extend_from_slice(&sha256(before));
        out.extend_from_slice(&context);
        out.extend_from_slice(&sha256(&context));

        push_count(&mut out, 1); // target paths
        push_string(&mut out, TARGET);
        push_count(&mut out, 1); // mutations
        out.push(0x02); // modify
        push_string(&mut out, TARGET);

        push_count(&mut out, self.checks.len());
        for check in &self.checks {
            push_string(&mut out, &check.name);
        }
        push_count(&mut out, self.checks.len());
        for check in &self.checks {
            push_string(&mut out, &check.name);
            push_count(&mut out, check.argv.len());
            for argument in &check.argv {
                push_string(&mut out, argument);
            }
            push_string(&mut out, &check.working_directory);
        }

        out.extend_from_slice(&[0x01; 7]); // seven constraint families, none declared
        let bounds = ExecutionBounds::default();
        for bound in [
            bounds.wall_clock_ms,
            bounds.cpu_seconds,
            bounds.address_space_bytes,
            bounds.file_size_bytes,
            bounds.output_bytes,
            0, // tokens
        ] {
            out.extend_from_slice(&bound.to_be_bytes());
        }
        out.push(0x01); // no spend
        out.push(0x01); // discard the disposable worktree
        out
    }

    /// The Owner is shown the recorded Candidate and decides about it.
    fn decide(
        &self,
        proposal: &Proposal,
        decision: RulingDecision,
        supersedes: RulingSupersedes,
    ) -> Ruling {
        let presentation = self.candidates().present(&proposal.digest().value).unwrap();
        RulingService::new(Arc::clone(&self.accounts), self.workspace_id)
            .rule_on_candidate(
                &presentation,
                decision,
                "Decided on the change as presented.",
                supersedes,
            )
            .unwrap()
    }

    fn dispatch(&self, ruling: &Ruling, content: &[u8]) -> DispatchReceipt {
        DispatchService::new(Arc::clone(&self.accounts), self.workspace_id)
            .dispatch(
                &ruling.digest().value,
                &[SuppliedContent {
                    path: TARGET.to_owned(),
                    bytes: Some(content.to_vec()),
                }],
            )
            .unwrap()
    }
}

/// The same Workspace after a restart, signed in again. The only thing here that reads records
/// back.
struct Reopened {
    root: TempRoot,
    accounts: Arc<OperatorAccountService>,
    /// What startup verification reported. Every read takes its Workspace from here.
    startup: StartupReport,
}

impl Reopened {
    fn proposal(&self, digest: &str) -> Proposal {
        ProposalService::new(Arc::clone(&self.accounts), self.startup.workspace.id)
            .get(digest)
            .expect("B6: the Proposal reads back")
    }

    fn candidate(&self, digest: &str) -> Candidate {
        CandidateService::new(Arc::clone(&self.accounts), self.startup.workspace.id)
            .get(digest)
            .expect("B6: the Candidate reads back")
    }

    fn ruling(&self, digest: &str) -> Ruling {
        RulingService::new(Arc::clone(&self.accounts), self.startup.workspace.id)
            .get(digest)
            .expect("B6: the Ruling reads back")
    }

    /// A Receipt has no digest of its own and no service reads one back by its Run, so this asks
    /// the table.
    fn receipt<T: DeserializeOwned>(&self, run_id: Uuid) -> T {
        let stored: String = Connection::open(Loop::store(&self.root.0))
            .unwrap()
            .query_row(
                "SELECT receipt_json FROM receipts WHERE run_id = ?1",
                params![run_id.to_string()],
                |row| row.get(0),
            )
            .unwrap_or_else(|error| panic!("B6: Run {run_id} has no stored Receipt: {error}"));
        serde_json::from_str(&stored).unwrap()
    }

    fn samples(&self) -> SampleProjectService {
        samples(&self.root.0, &self.accounts, self.startup.workspace.id)
    }
}

fn samples(
    root: &Path,
    accounts: &Arc<OperatorAccountService>,
    workspace_id: Uuid,
) -> SampleProjectService {
    SampleProjectService::new(Arc::clone(accounts), workspace_id, Loop::store(root)).unwrap()
}

fn admit_mission(
    accounts: &Arc<OperatorAccountService>,
    workspace_id: Uuid,
    project_id: Uuid,
) -> (Uuid, Uuid, Uuid) {
    ProjectPolicyService::new(Arc::clone(accounts), workspace_id)
        .publish(
            project_id,
            1,
            None,
            ProjectPolicyDraft {
                team_lead_selection: TeamLeadSelectionPolicy {
                    required_capabilities: vec![BeaconCapability::WorkCoordinateMission],
                    availability_rule: TeamLeadAvailabilityRule::CurrentTeamEligibility,
                    track_record_requirements: vec![TrackRecordRequirement {
                        evidence_kind: TrackRecordEvidenceKind::MissionOutcome,
                        minimum_count: 1,
                    }],
                    conflict_rule: TeamLeadConflictRule::RequireNoDeclaredConflict,
                    ambiguity_rule: TeamLeadAmbiguityRule::RequireOperatorDecision,
                },
            },
        )
        .unwrap();
    let resident = StarterOrganizationService::new(Arc::clone(accounts), workspace_id)
        .accept(
            1,
            vec![StarterResidentDraft {
                role: StarterRole::Lead,
                display_name: None,
            }],
        )
        .unwrap()
        .residents
        .remove(0);
    ResidentLifecycleService::new(Arc::clone(accounts), workspace_id)
        .activate(resident.id, None)
        .unwrap();

    // A Resident needs an active model to be configured. A listener stands in for the model
    // service and answers two inspections; no model is ever asked to do anything.
    let (address, inspections) = serve_model_inspections();
    let models = LocalModelActivationService::new(
        Arc::clone(accounts),
        workspace_id,
        LocalModelEndpoint::new(address).unwrap(),
    );
    let review = models.inspect(MODEL_NAME, MODEL_DIGEST).unwrap();
    let activation = models
        .activate(review, vec![ProviderFeature::Completion])
        .unwrap();
    inspections.join().unwrap();

    let configuration = ResidentConfigurationService::new(Arc::clone(accounts), workspace_id)
        .configure(
            resident.id,
            None,
            activation.id,
            vec![
                BeaconCapability::WorkCreateMission,
                BeaconCapability::WorkCoordinateMission,
            ],
        )
        .unwrap();
    let team = TeamService::new(Arc::clone(accounts), workspace_id)
        .form(TeamDraft {
            project_id,
            name: "Task tracker".to_owned(),
            members: vec![TeamMemberDraft {
                resident_id: resident.id,
                expected_configuration_id: configuration.id,
            }],
        })
        .unwrap();
    let mission = MissionService::new(Arc::clone(accounts), workspace_id)
        .admit(MissionDraft {
            project_id,
            expected_charter_revision: 1,
            team_id: team.id,
            desired_outcome: "A completed task can be reopened.".to_owned(),
            success_conditions: vec!["The Sample Project's own checks exit 0".to_owned()],
            constraints: vec!["Change one file in a disposable copy".to_owned()],
            prohibitions: vec!["Do not change the installed Sample Project".to_owned()],
            members: vec![MissionMemberDraft {
                resident_id: resident.id,
                expected_configuration_id: configuration.id,
            }],
        })
        .unwrap();
    (mission.id, resident.id, configuration.id)
}

fn serve_model_inspections() -> (SocketAddr, JoinHandle<()>) {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let address = listener.local_addr().unwrap();
    let tags = format!(
        r#"{{"models":[{{"name":"{MODEL_NAME}","model":"{MODEL_NAME}","modified_at":"2026-08-14T14:38:20.13373148-04:00","size":17741872154,"digest":"{MODEL_DIGEST}","details":{{"format":"gguf","family":"qwen35","families":["qwen35"],"parameter_size":"27.3B","quantization_level":"Q4_K_M"}}}}]}}"#
    );
    let capabilities = r#"{"capabilities":["completion","tools"]}"#;
    let handle = thread::spawn(move || {
        for _ in 0..2 {
            for (expected, body) in [
                ("GET /api/tags", tags.as_str()),
                ("POST /api/show", capabilities),
                ("GET /api/tags", tags.as_str()),
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                let request = read_request(&mut stream);
                assert!(request.starts_with(expected), "unexpected: {request}");
                write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\
                     Connection: close\r\n\r\n{body}",
                    body.len()
                )
                .unwrap();
            }
        }
    });
    (address, handle)
}

fn read_request(stream: &mut impl Read) -> String {
    let mut request = Vec::new();
    let mut chunk = [0_u8; 1024];
    loop {
        let size = stream.read(&mut chunk).unwrap();
        assert!(size > 0, "the request ended early");
        request.extend_from_slice(&chunk[..size]);
        let text = String::from_utf8_lossy(&request);
        let Some((headers, body)) = text.split_once("\r\n\r\n") else {
            continue;
        };
        let expected = headers
            .lines()
            .filter_map(|line| line.split_once(':'))
            .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
            .map_or(0, |(_, value)| value.trim().parse::<usize>().unwrap());
        if body.len() >= expected {
            return text.into_owned();
        }
    }
}

// ---------------------------------------------------------------------------------------------
// The acceptance rows
// ---------------------------------------------------------------------------------------------

#[test]
fn the_checks_refuse_a_reopen_that_is_missing_empty_or_careless() {
    // B1 and B9. A green check is worth what a red one proves, so each wrong change goes through
    // the same sandboxed commands as the real one and has to fail for its own reason.
    let fixture = Loop::new();
    let bundled = fixture.bundled_source();

    let missing = fixture.check(&fixture.copy_holding("missing", &with_method(&bundled, "")));
    assert_eq!(
        exit_codes(&missing),
        [("fmt", Some(0)), ("test", Some(101))],
        "B1: the checks accepted a tracker without the feature: {:#?}",
        missing.checks
    );
    assert!(
        missing.checks[1]
            .stderr
            .contains("no method named `reopen` found"),
        "B1: the check failed for another reason: {}",
        missing.checks[1].stderr
    );

    let wrong = [
        ("B1", "empty", "let _ = task;", REOPENED),
        (
            "B9",
            "every-task",
            "task.state = TaskState::Open;\n        \
             self.tasks\n            .iter_mut()\n            \
             .for_each(|task| task.state = TaskState::Open);",
            NEIGHBOURS,
        ),
        (
            "B9",
            "neighbour-title",
            "task.state = TaskState::Open;\n        self.tasks[0].title = \"Renamed\".to_owned();",
            NEIGHBOURS,
        ),
        (
            "B9",
            "order",
            "task.state = TaskState::Open;\n        self.tasks.reverse();",
            NEIGHBOURS,
        ),
    ];
    for (row, label, statement, failing) in wrong {
        let source = with_method(&bundled, &reopen_doing(statement));
        let receipt = fixture.check(&fixture.copy_holding(label, &source));
        assert_eq!(
            exit_codes(&receipt),
            [("fmt", Some(0)), ("test", Some(101))],
            "{row}: the checks accepted the {label} change: {:#?}",
            receipt.checks
        );
        let output = &receipt.checks[1].stdout;
        assert!(
            output.contains(&format!("test tests::{failing} ... FAILED")),
            "{row}: the {label} change failed for another reason: {output}"
        );
        if row == "B9" {
            assert!(
                output.contains(&format!("test tests::{REOPENED} ... ok")),
                "B9: the {label} change is caught without looking at the neighbours: {output}"
            );
        }
    }
}

#[test]
fn a_reopen_is_checked_decided_landed_and_read_back() {
    let fixture = Loop::new();
    let after = with_method(&fixture.bundled_source(), REOPEN);

    // Checked first, in a copy of its own. Checks leave worktree records in the repository they
    // run from, and binding another repository after proposing would make the Proposal stale.
    let checked_copy = fixture.copy_holding("checked", &after);
    let checked = head(&checked_copy);
    let before_decision = fixture.check(&checked_copy);
    assert_checks_pass(&before_decision, &checked, "B2, before the decision");

    // Proposed against a second, clean copy; shown; decided; landed.
    let target = fixture.copy("landed");
    let base = head(&target);
    assert_eq!(base, fixture.installation.base_revision);
    let (proposal, candidate) = fixture.propose(&target, &after);
    let ruling = fixture.decide(&proposal, RulingDecision::Approve, RulingSupersedes::None);
    let dispatched = fixture.dispatch(&ruling, after.as_bytes());
    assert_eq!(dispatched.outcome, DispatchOutcome::Applied);
    let landed = dispatched.resulting_revision.clone().unwrap();
    assert_eq!(head(&target), landed);
    assert_eq!(git(&target, &["rev-parse", "HEAD^"]), base);
    assert_eq!(
        tree(&target, &landed),
        tree(&checked_copy, &checked),
        "B3: the landed files are not the files that were checked"
    );
    // The equality above is this test's knowledge. Beacon's own record does not claim it.
    for gap in [
        NotVerified::DeclaredChecksAgainstResult,
        NotVerified::NonAuthorEvaluationOfCandidate,
    ] {
        assert!(
            dispatched.not_verified.contains(&gap),
            "the Receipt stopped naming {gap:?}, so docs/implementation/reopen-loop.md is wrong"
        );
    }

    // Checked again, where it landed.
    let after_landing = fixture.check(&target);
    assert_checks_pass(&after_landing, &landed, "B2, where it landed");

    let installation = fixture.installation.clone();
    let reopened = fixture.restart();

    let read = reopened.proposal(&proposal.digest().value);
    assert_eq!(
        read.canonical_bytes(),
        proposal.canonical_bytes(),
        "B6: the Proposal changed"
    );
    let read = reopened.candidate(&candidate.digest().value);
    assert_eq!(
        read.canonical_bytes(),
        candidate.canonical_bytes(),
        "B6: the Candidate changed"
    );
    assert_eq!(read.payload().proposal, *proposal.digest());
    let read = reopened.ruling(&ruling.digest().value);
    assert_eq!(
        read.canonical_bytes(),
        ruling.canonical_bytes(),
        "B6: the Ruling changed"
    );
    assert_eq!(read.candidate(), Some(candidate.digest()));
    let read: DispatchReceipt = reopened.receipt(dispatched.run_id);
    assert_eq!(read, dispatched, "B6: the dispatch Receipt changed");
    for receipt in [before_decision, after_landing] {
        let read: ExecutionReceipt = reopened.receipt(receipt.run_id);
        assert_eq!(read, receipt, "B6: a check Receipt changed");
    }

    // `status` proves the installed files, index, history and revision again before it answers.
    match reopened.samples().status() {
        Ok(SampleProjectStatus::Installed { installation: read }) => {
            assert_eq!(read, installation, "B7");
        }
        other => panic!("B7: the installed Sample Project no longer verifies: {other:?}"),
    }
}

#[test]
fn a_refused_or_altered_change_leaves_the_copy_byte_identical() {
    let fixture = Loop::new();
    let after = with_method(&fixture.bundled_source(), REOPEN);
    let target = fixture.copy("undecided");
    let (proposal, _) = fixture.propose(&target, &after);
    let untouched = every_byte(&target);

    let refusal = fixture.decide(&proposal, RulingDecision::Refuse, RulingSupersedes::None);
    let refused = fixture.dispatch(&refusal, after.as_bytes());
    assert_eq!(
        changed_paths(&untouched, &every_byte(&target)),
        Vec::<PathBuf>::new(),
        "B4: a refused change reached the copy"
    );
    assert_eq!(refused.outcome, DispatchOutcome::RulingRefused, "B4");

    // One letter of the file's opening comment. The altered file still compiles and its tests still
    // pass, so only the comparison with the decided bytes can catch it.
    let approval = fixture.decide(
        &proposal,
        RulingDecision::Approve,
        RulingSupersedes::Ruling(refusal.digest().value.clone()),
    );
    let altered = after.replacen("//! A deliberately", "//! a deliberately", 1);
    assert_eq!(
        after
            .bytes()
            .zip(altered.bytes())
            .filter(|(left, right)| left != right)
            .count(),
        1
    );
    let mismatched = fixture.dispatch(&approval, altered.as_bytes());
    assert_eq!(
        changed_paths(&untouched, &every_byte(&target)),
        Vec::<PathBuf>::new(),
        "B5: bytes nobody decided on reached the copy"
    );
    assert_eq!(
        mismatched.outcome,
        DispatchOutcome::ContentDigestMismatch,
        "B5"
    );

    // The control for both: the same approval lands the exact bytes, and the comparison above
    // notices. Without it, a target nothing could land in would pass this test.
    let applied = fixture.dispatch(&approval, after.as_bytes());
    assert_eq!(applied.outcome, DispatchOutcome::Applied);
    assert!(changed_paths(&untouched, &every_byte(&target)).contains(&target.join(TARGET)));
}

#[test]
fn the_sample_projects_checks_as_shipped_still_cannot_do_their_job() {
    // B8 pins a known gap, so closing it has to come back here. As shipped, the checks name `cargo`
    // and nothing says where the tools are. With no PATH the C library still tries two folders, so
    // what happens depends on whether this host keeps a cargo there. Preflight never looks for a
    // command and reports that it would admit both either way.
    let fixture = Loop::new();

    let receipt = fixture.execute();

    assert_eq!(receipt.admitted_by.outcome, PreflightOutcome::Verified);
    assert_eq!(
        receipt.admitted_by.base_revision,
        fixture.installation.base_revision
    );
    let [format, test] = receipt.checks.as_slice() else {
        panic!("the Sample Project declares two checks: {receipt:#?}");
    };
    assert_eq!([subcommand(format), subcommand(test)], ["fmt", "test"]);
    let closed = "B8: the checks as shipped no longer fail for the known reason. If Beacon now \
                  tells them where the tools are, this test and docs/implementation/reopen-loop.md \
                  must say so";
    if ["/bin/cargo", "/usr/bin/cargo"]
        .iter()
        .any(|cargo| Path::new(cargo).is_file())
    {
        // Cargo starts, and formatting may even pass. Nothing can be built: rustc gives the linker
        // a PATH with only its own tools on it, so the system's `cc` is not found.
        assert!(
            matches!(test.outcome, ExecutionOutcome::Exited { code } if code != 0)
                && test.stderr.contains("linker `cc` not found"),
            "{closed}: {test:#?}"
        );
    } else {
        let not_found = ExecutionOutcome::NotStarted {
            reason: "child setup or command start failed (errno 2)".to_owned(),
        };
        assert_eq!(
            [&format.outcome, &test.outcome],
            [&not_found, &not_found],
            "{closed}: {:#?}",
            receipt.checks
        );
    }
}
