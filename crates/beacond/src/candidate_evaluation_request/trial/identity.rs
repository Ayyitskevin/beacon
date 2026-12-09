//! Fail-closed main-file attestation for the disposable trial's pinned SQLite/VFS.
use std::io;

use rusqlite::Connection;

use super::FileIdentity;

#[cfg(target_os = "linux")]
pub(super) use linux::{require_build, verify_main_file};

#[cfg(not(target_os = "linux"))]
pub(super) fn require_build() -> io::Result<()> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "SQLite main-file identity is supported only by the trial Linux build",
    ))
}

#[cfg(not(target_os = "linux"))]
pub(super) fn verify_main_file(_: &Connection, _: FileIdentity) -> io::Result<()> {
    require_build()
}

#[cfg(target_os = "linux")]
mod linux {
    use std::ffi::CStr;
    use std::mem::MaybeUninit;
    use std::os::fd::RawFd;
    use std::ptr::{self, NonNull};
    use std::slice;

    use rusqlite::ffi;
    use serde::Deserialize;

    use super::{Connection, FileIdentity, io};

    // libsqlite3-sys 0.38.2's bundled SQLite. FILESTAT is public, but its diagnostic
    // JSON is implementation-specific. Requalify its meaning if this pin changes.
    const SQLITE_VERSION: i32 = 3_053_002;
    const SQLITE_SOURCE: &CStr =
        c"2026-06-03 19:12:13 d6e03d8c777cfa2d35e3b60d8ec3e0187f3e9f99d8e2ee9cac695fd6fcdf1a24";

    fn unavailable() -> io::Error {
        io::Error::new(
            io::ErrorKind::Unsupported,
            "SQLite main-file identity requires the pinned Linux unix VFS and FILESTAT build",
        )
    }

    fn verify_sqlite_source() -> io::Result<()> {
        // SAFETY: SQLite returns a NUL-terminated static source id for the linked library.
        let source = unsafe { CStr::from_ptr(ffi::sqlite3_sourceid()) };
        if rusqlite::version_number() != SQLITE_VERSION || source != SQLITE_SOURCE {
            return Err(unavailable());
        }
        Ok(())
    }

    pub(in super::super) fn require_build() -> io::Result<()> {
        verify_sqlite_source()?;
        // This built-in and FILESTAT are enabled by the same condition in the pinned
        // amalgamation. Prepare only, before creating any on-disk fixture state.
        let probe = Connection::open_in_memory().map_err(|_| unavailable())?;
        probe
            .prepare("SELECT sqlite_filestat('main')")
            .map_err(|_| unavailable())?;
        Ok(())
    }

    struct SqliteString(NonNull<ffi::sqlite3_str>);

    impl Drop for SqliteString {
        fn drop(&mut self) {
            // SAFETY: This guard owns the builder returned by sqlite3_str_new.
            unsafe { ffi::sqlite3_str_free(self.0.as_ptr()) };
        }
    }

    #[derive(Deserialize)]
    struct UnixFileStat<'a> {
        h: RawFd,
        vfs: &'a str,
    }

    pub(in super::super) fn verify_main_file(
        connection: &Connection,
        expected: FileIdentity,
    ) -> io::Result<()> {
        verify_sqlite_source()?;
        // SAFETY: The live rusqlite borrow excludes a concurrent caller or close. These
        // public APIs inspect its main file and append to the owned SQLite string builder.
        // No VFS, SQLite file object, nor descriptor is mutated, stored or closed here.
        let stat = unsafe {
            let db = connection.handle();
            let mut active_vfs: *mut ffi::sqlite3_vfs = ptr::null_mut();
            let rc = ffi::sqlite3_file_control(
                db,
                c"main".as_ptr(),
                ffi::SQLITE_FCNTL_VFS_POINTER,
                (&mut active_vfs as *mut *mut ffi::sqlite3_vfs).cast(),
            );
            if rc != ffi::SQLITE_OK
                || active_vfs.is_null()
                || active_vfs != ffi::sqlite3_vfs_find(c"unix".as_ptr())
            {
                return Err(unavailable());
            }

            let output =
                SqliteString(NonNull::new(ffi::sqlite3_str_new(db)).ok_or_else(unavailable)?);
            let output_ptr = output.0.as_ptr();
            let rc = ffi::sqlite3_file_control(
                db,
                c"main".as_ptr(),
                ffi::SQLITE_FCNTL_FILESTAT,
                output_ptr.cast(),
            );
            let len = ffi::sqlite3_str_length(output_ptr);
            let bytes = ffi::sqlite3_str_value(output_ptr);
            if rc != ffi::SQLITE_OK
                || ffi::sqlite3_str_errcode(output_ptr) != ffi::SQLITE_OK
                || !(1..=65_536).contains(&len)
                || bytes.is_null()
            {
                return Err(unavailable());
            }
            let evidence: UnixFileStat<'_> =
                serde_json::from_slice(slice::from_raw_parts(bytes.cast(), len as usize))
                    .map_err(|_| unavailable())?;
            if evidence.vfs != "unix" || evidence.h < 0 {
                return Err(unavailable());
            }

            // SQLite still owns h for this main file. No duplicate descriptor is opened or
            // closed, which could disturb the unix VFS's process-associated locks.
            let mut stat = MaybeUninit::<libc::stat>::uninit();
            if libc::fstat(evidence.h, stat.as_mut_ptr()) != 0 {
                return Err(unavailable());
            }
            stat.assume_init()
        };
        if stat.st_mode & libc::S_IFMT != libc::S_IFREG
            || stat.st_mode & 0o077 != 0
            || stat.st_nlink != 1
            || u128::from(stat.st_dev) != u128::from(expected.device)
            || u128::from(stat.st_ino) != u128::from(expected.inode)
        {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "SQLite main file does not match the held trial inode",
            ));
        }
        Ok(())
    }
}
