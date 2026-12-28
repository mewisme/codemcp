//! A browser that cannot be started leaves no descriptor behind. Alone in its test binary: it counts the process's
//! descriptors, which other tests would change under it.
#![cfg(unix)]
#![allow(missing_docs)]

use codemcp_camoufox::spawn::{SpawnSpec, spawn};
use std::collections::BTreeMap;
use std::path::Path;

fn open_descriptors() -> usize {
    std::fs::read_dir("/dev/fd").unwrap().count()
}

#[test]
fn starting_a_missing_program_leaks_no_descriptor() {
    let start = || {
        spawn(&SpawnSpec {
            executable: Path::new("/nonexistent/camoufox"),
            args: Vec::new(),
            env: BTreeMap::new(),
        })
    };
    assert!(start().is_err());
    let before = open_descriptors();
    for _ in 0..50 {
        assert!(start().is_err());
    }
    assert_eq!(open_descriptors(), before);
}
