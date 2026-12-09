use std::io;
use std::process::ExitCode;

use beacon_trial_review_cli::{SupervisorGateway, USAGE, parse_args, run_interactive};

fn main() -> ExitCode {
    let config = match parse_args(std::env::args().skip(1)) {
        Ok(Some(config)) => config,
        Ok(None) => {
            print!("{USAGE}");
            return ExitCode::SUCCESS;
        }
        Err(error) => {
            eprintln!("beacon-trial-review-cli: {error}");
            eprintln!("{USAGE}");
            return ExitCode::from(2);
        }
    };

    let mut gateway = SupervisorGateway::new(config);
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = stdin.lock();
    let mut writer = stdout.lock();

    match run_interactive(&mut gateway, &mut reader, &mut writer) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("beacon-trial-review-cli: {error}");
            ExitCode::FAILURE
        }
    }
}
