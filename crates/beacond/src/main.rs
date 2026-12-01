use std::path::PathBuf;
use std::process::ExitCode;

#[cfg(target_os = "linux")]
use beacond::{LocalErrorCode, LocalSupervisorClient, LocalTransportError};
#[cfg(unix)]
use beacond::{LocalServerConfig, LocalSupervisorServer};
use beacond::{StartupConfig, Supervisor};

const USAGE: &[&str] = &[
    "Usage:\n  beacond bootstrap [--store PATH] [--workspace NAME]\n",
    #[cfg(unix)]
    "  beacond serve --store PATH --socket PATH --auth-token PATH --lock PATH [--workspace NAME]\n",
    #[cfg(target_os = "linux")]
    "\nLinux Project lookup (requires a running, unlocked local Beacon Workspace):
  beacond projects list
  beacond projects show PROJECT_UUID
",
    "\nBootstrap defaults:
  --store .beacon-alpha/beacon.sqlite3
  --workspace Personal
",
];

enum Command {
    Bootstrap(StartupConfig),
    #[cfg(target_os = "linux")]
    Projects {
        project_id: Option<uuid::Uuid>,
    },
    #[cfg(unix)]
    Serve(LocalServerConfig),
}

fn main() -> ExitCode {
    let arguments = std::env::args().skip(1).collect::<Vec<_>>();
    if matches!(arguments.as_slice(), [help] if help == "-h" || help == "--help") {
        print!("{}", USAGE.concat());
        return ExitCode::SUCCESS;
    }

    match parse_arguments(arguments.into_iter()).and_then(execute) {
        Ok(Some(output)) => {
            println!("{output}");
            ExitCode::SUCCESS
        }
        Ok(None) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("beacond: {error}");
            eprintln!("{}", USAGE.concat());
            ExitCode::from(2)
        }
    }
}

fn execute(command: Command) -> Result<Option<String>, String> {
    match command {
        Command::Bootstrap(config) => {
            let report = Supervisor::bootstrap(config).map_err(|error| error.to_string())?;
            serde_json::to_string_pretty(&report)
                .map(Some)
                .map_err(|error| error.to_string())
        }
        #[cfg(target_os = "linux")]
        Command::Projects { project_id } => {
            let runtime = dirs::data_local_dir()
                .ok_or("cannot resolve the local Beacon data directory")?
                .join("dev.beacon.phase0/runtime");
            let client = LocalSupervisorClient::connect(
                runtime.join("beacond.sock"),
                runtime.join("client.token"),
            )
            .map_err(project_credential_error)?;
            let output = match project_id {
                Some(id) => serde_json::to_string_pretty(
                    &client.project(id).map_err(project_request_error)?,
                ),
                None => {
                    serde_json::to_string_pretty(&client.projects().map_err(project_request_error)?)
                }
            };
            output.map(Some).map_err(|error| error.to_string())
        }
        #[cfg(unix)]
        Command::Serve(config) => LocalSupervisorServer::bind(config)
            .and_then(LocalSupervisorServer::serve)
            .map(|()| None)
            .map_err(|error| error.to_string()),
    }
}

#[cfg(target_os = "linux")]
const DESKTOP_USER_HINT: &str = "Run the lookup as the desktop user with the same XDG_DATA_HOME.";

#[cfg(target_os = "linux")]
fn project_credential_error(error: LocalTransportError) -> String {
    let reason = match error {
        LocalTransportError::Io(cause) if cause.kind() == std::io::ErrorKind::NotFound => {
            "the runtime directory or client.token is missing. Open the Beacon desktop and sign in"
                .to_owned()
        }
        LocalTransportError::Io(cause) => format!("cannot read client.token ({})", cause.kind()),
        other => other.to_string(),
    };
    format!("cannot access the local Beacon supervisor: {reason}. {DESKTOP_USER_HINT}")
}

#[cfg(target_os = "linux")]
fn project_request_error(error: LocalTransportError) -> String {
    match &error {
        // Each request rereads the credential before opening the socket.
        LocalTransportError::Io(cause) => format!(
            "local transport I/O failed: {} while reading client.token or contacting the supervisor socket. Open the Beacon desktop and retry. {DESKTOP_USER_HINT}",
            cause.kind()
        ),
        LocalTransportError::Remote {
            code: LocalErrorCode::NotAuthenticated,
            ..
        } => format!(
            "{error}. Sign in to the Beacon desktop to unlock the Workspace, or complete Owner setup if prompted."
        ),
        LocalTransportError::Remote {
            code: LocalErrorCode::UnauthorizedClient,
            ..
        }
        | LocalTransportError::InvalidTokenFile
        | LocalTransportError::InsecurePermissions => format!("{error}. {DESKTOP_USER_HINT}"),
        _ => error.to_string(),
    }
}

fn parse_arguments(mut arguments: impl Iterator<Item = String>) -> Result<Command, String> {
    match arguments.next().as_deref() {
        #[cfg(target_os = "linux")]
        Some("projects") => {
            let project_id = match arguments.next().as_deref() {
                Some("list") => None,
                Some("show") => {
                    let id = required_value(&mut arguments, "projects show")?;
                    Some(uuid::Uuid::parse_str(&id).map_err(|_| "expected a Project UUID")?)
                }
                _ => return Err("projects requires list or show PROJECT_UUID".to_owned()),
            };
            if arguments.next().is_some() {
                return Err("unexpected argument to projects".to_owned());
            }
            Ok(Command::Projects { project_id })
        }
        Some("bootstrap") => parse_bootstrap(arguments).map(Command::Bootstrap),
        #[cfg(unix)]
        Some("serve") => parse_serve(arguments).map(Command::Serve),
        Some(command) => Err(format!("unknown command: {command}")),
        None => Err("a command is required".to_owned()),
    }
}

fn parse_bootstrap(mut arguments: impl Iterator<Item = String>) -> Result<StartupConfig, String> {
    let mut store_path = PathBuf::from(".beacon-alpha/beacon.sqlite3");
    let mut workspace_name = "Personal".to_owned();
    while let Some(option) = arguments.next() {
        match option.as_str() {
            "--store" => store_path = required_path(&mut arguments, "--store")?,
            "--workspace" => workspace_name = required_value(&mut arguments, "--workspace")?,
            _ => return Err(format!("unknown option: {option}")),
        }
    }
    Ok(StartupConfig {
        store_path,
        initial_workspace_name: workspace_name,
    })
}

#[cfg(unix)]
fn parse_serve(mut arguments: impl Iterator<Item = String>) -> Result<LocalServerConfig, String> {
    let mut store_path = None;
    let mut socket_path = None;
    let mut auth_token_path = None;
    let mut lock_path = None;
    let mut workspace_name = "Personal".to_owned();
    while let Some(option) = arguments.next() {
        match option.as_str() {
            "--store" => store_path = Some(required_path(&mut arguments, "--store")?),
            "--socket" => socket_path = Some(required_path(&mut arguments, "--socket")?),
            "--auth-token" => {
                auth_token_path = Some(required_path(&mut arguments, "--auth-token")?)
            }
            "--lock" => lock_path = Some(required_path(&mut arguments, "--lock")?),
            "--workspace" => workspace_name = required_value(&mut arguments, "--workspace")?,
            _ => return Err(format!("unknown option: {option}")),
        }
    }
    Ok(LocalServerConfig {
        store_path: store_path.ok_or_else(|| "serve requires --store".to_owned())?,
        initial_workspace_name: workspace_name,
        socket_path: socket_path.ok_or_else(|| "serve requires --socket".to_owned())?,
        auth_token_path: auth_token_path.ok_or_else(|| "serve requires --auth-token".to_owned())?,
        lock_path: lock_path.ok_or_else(|| "serve requires --lock".to_owned())?,
        local_model_endpoint: beacond::LocalModelEndpoint::ollama_default(),
    })
}

fn required_path(
    arguments: &mut impl Iterator<Item = String>,
    option: &str,
) -> Result<PathBuf, String> {
    required_value(arguments, option).map(PathBuf::from)
}

fn required_value(
    arguments: &mut impl Iterator<Item = String>,
    option: &str,
) -> Result<String, String> {
    arguments
        .next()
        .ok_or_else(|| format!("{option} requires a value"))
}

#[cfg(test)]
mod tests {
    use super::{Command, parse_arguments};

    #[test]
    fn parser_uses_safe_local_bootstrap_defaults() {
        let Command::Bootstrap(config) =
            parse_arguments(["bootstrap".to_owned()].into_iter()).unwrap()
        else {
            panic!("bootstrap command parsed as another command");
        };

        assert_eq!(
            config.store_path.to_string_lossy(),
            ".beacon-alpha/beacon.sqlite3"
        );
        assert_eq!(config.initial_workspace_name, "Personal");
    }

    #[test]
    fn parser_rejects_unknown_options() {
        let error = parse_arguments(["bootstrap".to_owned(), "--surprise".to_owned()].into_iter())
            .err()
            .unwrap();

        assert_eq!(error, "unknown option: --surprise");
    }

    #[cfg(unix)]
    #[test]
    fn serve_requires_every_private_runtime_path() {
        let error = parse_arguments(
            [
                "serve".to_owned(),
                "--store".to_owned(),
                "store.db".to_owned(),
            ]
            .into_iter(),
        )
        .err()
        .unwrap();

        assert_eq!(error, "serve requires --socket");
    }
}
