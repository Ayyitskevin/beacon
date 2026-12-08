use std::process::Command;

fn beacond() -> Command {
    Command::new(env!("CARGO_BIN_EXE_beacond"))
}

#[test]
fn help_is_successful_and_printed_without_template_artifacts() {
    let output = beacond().arg("--help").output().unwrap();

    assert!(output.status.success());
    assert!(output.stderr.is_empty());
    let stdout = String::from_utf8(output.stdout).unwrap();
    assert!(stdout.starts_with("Usage:\n"));
    assert!(stdout.contains("beacond bootstrap"));
    assert_eq!(stdout.contains("beacond serve"), cfg!(unix));
    assert_eq!(
        stdout.contains("Linux Project lookup"),
        cfg!(target_os = "linux")
    );
    assert_eq!(
        stdout.contains("beacond projects list"),
        cfg!(target_os = "linux")
    );
    assert_eq!(
        stdout.contains("beacond projects show PROJECT_UUID"),
        cfg!(target_os = "linux")
    );
    assert!(!stdout.contains('$'));
}

#[test]
fn command_errors_are_clear_and_do_not_contain_template_artifacts() {
    let output = beacond().arg("unknown").output().unwrap();

    assert_eq!(output.status.code(), Some(2));
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert!(stderr.starts_with("beacond: unknown command: unknown\n"));
    assert!(stderr.contains("Usage:\n"));
    assert!(!stderr.contains('$'));
}

#[cfg(target_os = "linux")]
#[test]
fn project_commands_reject_missing_invalid_and_extra_arguments() {
    for (args, reason) in [
        (vec!["show"], "requires a value"),
        (vec!["show", "whoops"], "expected a Project UUID"),
        (vec!["list", "--store"], "unexpected argument to projects"),
        (vec!["create"], "projects requires list or show"),
    ] {
        let output = beacond().arg("projects").args(args).output().unwrap();
        assert_eq!(output.status.code(), Some(2));
        assert!(output.stdout.is_empty());
        assert!(String::from_utf8(output.stderr).unwrap().contains(reason));
    }
}

#[cfg(target_os = "linux")]
mod project_lookup {
    use super::beacond;
    use std::fs;
    use std::io::Write;
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
    use std::path::PathBuf;

    struct TempHome(PathBuf);

    impl TempHome {
        fn new() -> Self {
            let root = std::env::temp_dir().join(uuid::Uuid::new_v4().simple().to_string());
            fs::DirBuilder::new().mode(0o700).create(&root).unwrap();
            Self(root)
        }

        fn refusal(&self, args: &[&str]) -> String {
            let output = beacond()
                .current_dir(&self.0)
                .env("HOME", &self.0)
                .env("XDG_DATA_HOME", &self.0)
                .arg("projects")
                .args(args)
                .output()
                .unwrap();
            assert_eq!(output.status.code(), Some(2));
            assert!(output.stdout.is_empty());
            String::from_utf8(output.stderr).unwrap()
        }
    }

    impl Drop for TempHome {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    #[test]
    fn first_run_explains_the_missing_credential_and_leaves_the_home_empty() {
        let home = TempHome::new();
        for args in [
            &["list"][..],
            &["show", "00000000-0000-0000-0000-000000000001"],
        ] {
            let stderr = home.refusal(args);
            let reason = stderr.lines().next().unwrap();
            assert!(reason.contains("client.token"), "{reason}");
            assert!(reason.contains("missing"), "{reason}");
            assert!(reason.contains("Open the Beacon desktop"), "{reason}");
            assert!(reason.contains("XDG_DATA_HOME"), "{reason}");
            assert_eq!(fs::read_dir(&home.0).unwrap().count(), 0);
        }
    }

    #[test]
    fn malformed_credential_and_unavailable_supervisor_give_different_guidance() {
        let home = TempHome::new();
        let runtime = home.0.join("dev.beacon.phase0/runtime");
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&runtime)
            .unwrap();
        let token = runtime.join("client.token");
        let marker = "invalid-fixture-value";
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&token)
            .unwrap()
            .write_all(marker.as_bytes())
            .unwrap();
        let stderr = home.refusal(&["list"]);
        let reason = stderr.lines().next().unwrap();
        assert!(reason.contains("token is invalid"), "{reason}");
        assert!(!reason.contains("missing"));
        assert!(!stderr.contains(marker));
        assert!(fs::read(&token).unwrap() == marker.as_bytes());

        fs::remove_file(&token).unwrap();
        beacond::initialize_local_auth_token(&token).unwrap();
        let stderr = home.refusal(&["show", "00000000-0000-0000-0000-000000000001"]);
        let reason = stderr.lines().next().unwrap();
        assert!(reason.contains("socket"), "{reason}");
        assert!(reason.contains("not found"), "{reason}");
        assert!(reason.contains("Open the Beacon desktop"), "{reason}");
        assert_eq!(fs::read_dir(&runtime).unwrap().count(), 1);
    }
}
