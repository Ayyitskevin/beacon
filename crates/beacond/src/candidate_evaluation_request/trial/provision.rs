//! First boot only. Verify a sealed schema-37 fixture before writing the private trial inode.
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, Read, Seek, Write};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::Path;

use rusqlite::{Connection, OpenFlags};

const MAX_SEED_BYTES: u64 = 64 * 1024 * 1024;

pub(super) fn copy_seed_if_configured(
    destination: &mut File,
) -> Result<(), Box<dyn std::error::Error>> {
    match (
        option_env!("BEACON_SYNTHETIC_REVIEW_SEED"),
        option_env!("BEACON_SYNTHETIC_REVIEW_SEED_SHA256"),
    ) {
        (None, None) => Ok(()),
        (Some(path), Some(digest)) => copy_seed(Path::new(path), digest, destination),
        _ => Err(refusal("seed path and SHA-256 must be compiled together").into()),
    }
}

fn copy_seed(
    source: &Path,
    expected_digest: &str,
    destination: &mut File,
) -> Result<(), Box<dyn std::error::Error>> {
    let expected: [u8; 32] = data_encoding::HEXLOWER
        .decode(expected_digest.as_bytes())
        .ok()
        .and_then(|bytes| bytes.try_into().ok())
        .ok_or_else(|| refusal("expected seed digest must be lowercase SHA-256"))?;
    if !source.is_absolute() || source.canonicalize()? != source {
        return Err(refusal("seed path must be absolute and canonical").into());
    }
    require_no_sidecars(source)?;
    let input = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(source)?;
    let input_meta = input.metadata()?;
    let output_meta = destination.metadata()?;
    let parent = source
        .parent()
        .ok_or_else(|| refusal("seed file has no parent"))?;
    let parent_meta = fs::symlink_metadata(parent)?;
    if !private_single_link(&input_meta)
        || !private_single_link(&output_meta)
        || !parent_meta.is_dir()
        || parent_meta.mode() & 0o077 != 0
        || parent_meta.uid() != input_meta.uid()
        || input_meta.uid() != output_meta.uid()
        || identity(&input_meta) == identity(&output_meta)
        || input_meta.len() == 0
        || input_meta.len() > MAX_SEED_BYTES
        || output_meta.len() != 0
    {
        return Err(refusal("seed and fresh trial store must be distinct, private regular files within the seed size limit").into());
    }

    let mut seed = Vec::with_capacity(input_meta.len() as usize);
    (&input).take(MAX_SEED_BYTES + 1).read_to_end(&mut seed)?;
    if seed.len() as u64 != input_meta.len() || crate::proposal::sha256(&seed) != expected {
        return Err(refusal("seed bytes do not match the compiled SHA-256").into());
    }

    verify_v37_without_writes(source)?;
    require_no_sidecars(source)?;
    let after = fs::symlink_metadata(source)?;
    if !private_single_link(&after)
        || identity(&after) != identity(&input_meta)
        || after.uid() != input_meta.uid()
        || after.len() != input_meta.len()
        || (after.ctime(), after.ctime_nsec()) != (input_meta.ctime(), input_meta.ctime_nsec())
    {
        return Err(refusal("seed file changed while being verified").into());
    }

    destination.rewind()?;
    destination.write_all(&seed)?;
    destination.sync_all()?;
    Ok(())
}

fn refusal(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

fn private_single_link(metadata: &Metadata) -> bool {
    metadata.is_file() && metadata.nlink() == 1 && metadata.mode() & 0o077 == 0
}

fn identity(metadata: &Metadata) -> (u64, u64) {
    (metadata.dev(), metadata.ino())
}

fn require_no_sidecars(source: &Path) -> io::Result<()> {
    for suffix in ["-wal", "-shm", "-journal"] {
        let mut filename = source.as_os_str().to_owned();
        filename.push(suffix);
        match fs::symlink_metadata(filename) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
            Ok(_) => return Err(refusal("seed has an uncheckpointed or open SQLite sidecar")),
        }
    }
    Ok(())
}

fn verify_v37_without_writes(source: &Path) -> Result<(), Box<dyn std::error::Error>> {
    use std::fmt::Write;

    // Escape the canonical path's bytes before passing SQLite a URI. Immutable read mode
    // creates no journal or shared-memory file and reads only the already sealed main file.
    let mut uri = String::from("file:");
    for &byte in source.as_os_str().as_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'/' | b'-' | b'_' | b'.' | b'~') {
            uri.push(char::from(byte));
        } else {
            write!(uri, "%{byte:02X}")?;
        }
    }
    uri.push_str("?mode=ro&immutable=1");
    let connection = Connection::open_with_flags(
        uri,
        OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_URI
            | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    if crate::declared_schema_version(&connection)? != crate::SCHEMA_VERSION {
        return Err(refusal("seed must be a closed, checkpointed schema-37 fixture").into());
    }
    crate::verify_schema(&connection, crate::SCHEMA_VERSION)?;
    let invalid_links: bool = connection.query_row(
        "SELECT EXISTS (SELECT 1 FROM pragma_foreign_key_check)",
        [],
        |row| row.get(0),
    )?;
    if invalid_links {
        return Err(refusal("seed contains invalid SQLite foreign keys").into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::DirBuilderExt;
    use std::path::PathBuf;

    use data_encoding::HEXLOWER;
    use uuid::Uuid;

    use super::*;

    struct SeedFixture {
        root: PathBuf,
        source: PathBuf,
        output: File,
        bytes: Vec<u8>,
        sha256: String,
    }

    impl SeedFixture {
        fn new() -> Self {
            let root = std::env::temp_dir()
                .canonicalize()
                .unwrap()
                .join(format!("beacon-trial-seed-{}", Uuid::new_v4()));
            fs::DirBuilder::new().mode(0o700).create(&root).unwrap();
            let source = root.join("candidate fixture ?#.sqlite3");
            crate::Supervisor::bootstrap(crate::StartupConfig {
                store_path: source.clone(),
                initial_workspace_name: "Sealed candidate fixture".to_owned(),
            })
            .unwrap();
            let output = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(root.join("new-trial.sqlite3"))
                .unwrap();
            let bytes = fs::read(&source).unwrap();
            let sha256 = HEXLOWER.encode(&crate::proposal::sha256(&bytes));
            Self {
                root,
                source,
                output,
                bytes,
                sha256,
            }
        }
    }

    impl Drop for SeedFixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn checkpointed_seed_is_copied_exactly_and_never_overwrites_a_trial() {
        let mut fixture = SeedFixture::new();
        copy_seed(&fixture.source, &fixture.sha256, &mut fixture.output).unwrap();
        let copied = fs::read(fixture.root.join("new-trial.sqlite3")).unwrap();
        assert_eq!(copied, fixture.bytes);
        assert_eq!(fs::read(&fixture.source).unwrap(), fixture.bytes);
        require_no_sidecars(&fixture.source).unwrap();
        assert!(copy_seed(&fixture.source, &fixture.sha256, &mut fixture.output).is_err());
        assert_eq!(
            fs::read(fixture.root.join("new-trial.sqlite3")).unwrap(),
            copied
        );
    }

    #[test]
    fn wrong_digest_or_any_live_sidecar_refuses_before_first_write() {
        let mut fixture = SeedFixture::new();
        assert!(copy_seed(&fixture.source, &"0".repeat(64), &mut fixture.output).is_err());
        assert_eq!(fixture.output.metadata().unwrap().len(), 0);
        for suffix in ["-wal", "-shm", "-journal"] {
            let mut filename = fixture.source.clone().into_os_string();
            filename.push(suffix);
            fs::write(&filename, []).unwrap();
            assert!(copy_seed(&fixture.source, &fixture.sha256, &mut fixture.output).is_err());
            assert_eq!(fixture.output.metadata().unwrap().len(), 0);
            fs::remove_file(&filename).unwrap();
        }
        assert_eq!(fs::read(&fixture.source).unwrap(), fixture.bytes);
    }

    #[test]
    fn a_pinned_file_with_a_different_schema_refuses_before_first_write() {
        let mut fixture = SeedFixture::new();
        {
            let source = crate::open_store_connection(&fixture.source).unwrap();
            source
                .execute("UPDATE schema_meta SET version = 38", [])
                .unwrap();
        }
        let source = fs::read(&fixture.source).unwrap();
        let digest = HEXLOWER.encode(&crate::proposal::sha256(&source));
        let error = copy_seed(&fixture.source, &digest, &mut fixture.output).unwrap_err();
        assert_eq!(
            error.to_string(),
            "seed must be a closed, checkpointed schema-37 fixture"
        );
        assert_eq!(fixture.output.metadata().unwrap().len(), 0);
        assert_eq!(fs::read(&fixture.source).unwrap(), source);
    }
}
