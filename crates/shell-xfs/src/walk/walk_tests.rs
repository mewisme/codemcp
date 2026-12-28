use std::path::Path;

use tempfile::TempDir;

use super::{Action, Event, Options, Tree, TreeOptions, collect};
use crate::fs::{
	Fs,
	mounts::{Mount, TEST_TABLE},
};

fn tree_of(files: &[&str]) -> TempDir {
	let dir = tempfile::tempdir().unwrap();
	for file in files {
		let path = dir.path().join(file);
		std::fs::create_dir_all(path.parent().unwrap()).unwrap();
		std::fs::write(path, "x\n").unwrap();
	}
	dir
}

async fn collected(root: &Path, opts: &Options) -> Vec<String> {
	collect(&Fs::native(), root, opts, true, |_, _| Action::Continue)
		.await
		.unwrap()
		.iter()
		.map(|entry| entry.path_lossy().into_owned())
		.collect()
}

async fn walked(root: &Path) -> Vec<String> {
	let mut tree = Tree::new(&Fs::native(), root, &TreeOptions::default())
		.await
		.unwrap();
	let mut found = Vec::new();
	while let Some(event) = tree.next().await {
		match event {
			Event::Entry(entry) => found.push(String::from_utf8_lossy(entry.path).into_owned()),
			Event::Error(error) => panic!("{error:?}"),
		}
	}
	found
}

/// `rg`, `fd` and `grep -r` search what [`collect`] and its siblings list, and
/// `find` prints what [`Tree`] visits: a network filesystem mounted below a
/// local root is part of the tree for the real tools, so it is one here.
#[tokio::test(flavor = "multi_thread")]
async fn walks_descend_into_network_mounts_below_a_local_root() {
	let dir = tree_of(&["local/a", "nas/share/b"]);
	let root = std::fs::canonicalize(dir.path()).unwrap();
	let mount = |point: &Path, remote| Mount { point: point.to_path_buf(), remote, ovnfs: None };
	*TEST_TABLE.lock() = Some(vec![mount(&root, false), mount(&root.join("nas"), true)]);
	let found = (collected(&root, &Options::default()).await, walked(&root).await);
	*TEST_TABLE.lock() = None;
	let all = ["local", "local/a", "nas", "nas/share", "nas/share/b"].map(String::from).to_vec();
	assert_eq!(found, (all.clone(), all));
}
