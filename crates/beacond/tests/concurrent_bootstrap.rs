//! Exercise FF-49 in its own test process. The eight callers share one new store
//! and start with a cold schema cache. Unrelated tests building hundreds of other
//! stores must not consume the five-second writer budget of this particular queue.
//! The library test for schema replay separately bounds work per version.

use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Barrier};
use std::thread;

use beacond::{StartupConfig, StartupReport, Supervisor};
use uuid::Uuid;

struct TestStore(PathBuf);

impl Drop for TestStore {
    fn drop(&mut self) {
        for suffix in ["", "-wal", "-shm"] {
            let _ = fs::remove_file(format!("{}{suffix}", self.0.display()));
        }
    }
}

/// How many supervisors start against one store file at once in the test below.
///
/// Two proved the mutual exclusion and nothing about the queue behind it: every waiter is
/// serialized behind the holder's write transaction, so the last one waits N times the hold,
/// and when that product passes the busy timeout the wait becomes `SQLITE_BUSY` -- FF-49.
/// Thirty-two reproduced it on an idle box while the fix was being measured (7 to 11 refused
/// per run, recorded in that commit), and thirty-two is NOT what this test settles at: with the
/// hold fixed it still failed 2 runs in 3 inside the full suite, because thirty-two threads on
/// top of the suite's own thirty-two make the assertion a measure of the box rather than of the
/// store. Eight is a queue the store owns. What guards the hold is
/// `startup_does_not_replay_the_ladder_for_a_version_already_computed`, which counts the work
/// instead of racing a clock.
const CONCURRENT_BOOTSTRAP_SUPERVISORS: usize = 8;

#[test]
fn concurrent_bootstrap_creates_exactly_one_workspace_and_event() {
    let store = TestStore(
        std::env::temp_dir().join(format!("beacond-concurrent-{}.sqlite3", Uuid::new_v4())),
    );
    let barrier = Arc::new(Barrier::new(CONCURRENT_BOOTSTRAP_SUPERVISORS));
    let handles = (0..CONCURRENT_BOOTSTRAP_SUPERVISORS)
        .map(|_| {
            let path = store.0.clone();
            let barrier = Arc::clone(&barrier);
            thread::spawn(move || {
                barrier.wait();
                // The refusal is the evidence, so it is returned rather than unwrapped: a
                // panicking thread reports "the main thread saw a JoinError", which is what
                // FF-49 looked like from the outside for weeks.
                Supervisor::bootstrap(StartupConfig {
                    store_path: path,
                    initial_workspace_name: "Personal".to_owned(),
                })
                .map_err(|error| format!("{error:?}"))
            })
        })
        .collect::<Vec<_>>();
    let results = handles
        .into_iter()
        .map(|handle| handle.join().expect("a bootstrap thread panicked"))
        .collect::<Vec<_>>();

    let refused: Vec<&String> = results
        .iter()
        .filter_map(|result| result.as_ref().err())
        .collect();
    assert!(
        refused.is_empty(),
        "{} of {CONCURRENT_BOOTSTRAP_SUPERVISORS} supervisors were refused by the store they \
         were waiting for: {refused:?}",
        refused.len()
    );
    let reports: Vec<&StartupReport> = results
        .iter()
        .filter_map(|result| result.as_ref().ok())
        .collect();
    assert_eq!(
        reports
            .iter()
            .filter(|report| report.workspace.created)
            .count(),
        1,
        "exactly one supervisor may create the first Workspace"
    );
    assert!(
        reports
            .iter()
            .all(|report| report.workspace.id == reports[0].workspace.id)
    );
    assert!(
        reports
            .iter()
            .all(|report| report.diagnostics.workspace_count == 1)
    );
    assert!(
        reports
            .iter()
            .all(|report| report.diagnostics.persisted_event_count == 1)
    );
}
