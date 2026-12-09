//! Separate offline trial executable. It has no store-selection or grant CLI.

fn main() -> std::process::ExitCode {
    #[cfg(unix)]
    match beacond::candidate_evaluation_request::serve_synthetic_review_trial() {
        Ok(()) => return std::process::ExitCode::SUCCESS,
        Err(error) => eprintln!("synthetic review trial: {error}"),
    }
    std::process::ExitCode::FAILURE
}
