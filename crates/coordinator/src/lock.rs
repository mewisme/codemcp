//! OS-level single-owner lock. The kernel releases it when the process dies, however it dies.

use std::fs::{File, OpenOptions, TryLockError};
use std::path::Path;

/// Held for as long as this process is the gateway owner.
#[derive(Debug)]
pub struct OwnerLock {
    _file: File,
}

/// Result of an attempt to become owner.
#[derive(Debug)]
pub enum LockOutcome {
    /// This process is now the owner.
    Acquired(OwnerLock),
    /// Another live process owns the lock.
    Busy,
}

/// Tries to take the exclusive owner lock on `path` without blocking.
pub fn try_owner_lock(path: &Path) -> std::io::Result<LockOutcome> {
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(path)?;
    match file.try_lock() {
        Ok(()) => Ok(LockOutcome::Acquired(OwnerLock { _file: file })),
        Err(TryLockError::WouldBlock) => Ok(LockOutcome::Busy),
        Err(TryLockError::Error(e)) => Err(e),
    }
}
