//! Environment helpers shared with the shell. CodeMCP: the upstream in-process `git` layers and its `vcs` crate are removed; `git`
//! always runs as the external executable. See `docs/development/upstream-sources.md`.

/// Git variables that pin a repository location to the launch checkout.
///
/// Forwarding them into a shell makes `git` ignore the command's working
/// directory and mutate the wrong worktree or index, so the shell rediscovers
/// the repository from `cwd` instead. Mirrors the `env_remove` list in
/// `crates/vcs/src/git/cli.rs`.
pub const GIT_REPO_LOCATION_ENV_VARS: [&str; 6] = [
	"GIT_DIR",
	"GIT_COMMON_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
];

/// Whether `key` is one of [`GIT_REPO_LOCATION_ENV_VARS`]. Windows
/// environment lookups are case-insensitive, so `git_dir` binds there exactly
/// like `GIT_DIR`; POSIX names are case-sensitive.
#[cfg(windows)]
pub fn is_git_repo_location_var(key: &str) -> bool {
	GIT_REPO_LOCATION_ENV_VARS
		.iter()
		.any(|name| key.eq_ignore_ascii_case(name))
}

/// Whether `key` is one of [`GIT_REPO_LOCATION_ENV_VARS`]. Windows
/// environment lookups are case-insensitive, so `git_dir` binds there exactly
/// like `GIT_DIR`; POSIX names are case-sensitive.
#[cfg(not(windows))]
pub fn is_git_repo_location_var(key: &str) -> bool {
	GIT_REPO_LOCATION_ENV_VARS.contains(&key)
}

/// Whether a switch variable's value turns it on: present and not `""`,
/// `"0"` or `"false"` (any case).
pub fn flag_on(value: Option<&str>) -> bool {
	matches!(value, Some(value) if !value.is_empty() && value != "0" && !value.eq_ignore_ascii_case("false"))
}

/// Whether the command environment (the names of its exported variables)
/// points git at another repository or injects config; the in-process
/// `worktree add` reads neither.
pub fn env_redirected<'a>(mut exported: impl Iterator<Item = &'a str>) -> bool {
	exported.any(|name| {
		is_git_repo_location_var(name)
			|| name
				.get(..10)
				.is_some_and(|prefix| prefix.eq_ignore_ascii_case("GIT_CONFIG"))
	})
}


/// The in-process git layers are not part of this build: nothing is ever layered over the `git` binary.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct GitLayers;

impl GitLayers {
	/// Always off.
	pub fn from_env<'a>(_var: impl Fn(&str) -> Option<&'a str>) -> Self {
		Self
	}

	/// Whether any layer is on: never.
	pub const fn any(self) -> bool {
		false
	}
}
