//! Plugin files are metadata: they are listed and never become usable.

use codemcp_capability_config::{Scope, ServerState, SourceFile, resolve, sha256_digest};

fn file(path: &str, content: &str) -> SourceFile {
    SourceFile {
        scope: Scope::Global,
        root: None,
        path: path.into(),
        digest: sha256_digest(content.as_bytes()),
        content: content.into(),
    }
}

#[test]
fn a_plugin_is_listed_and_never_effective() {
    let body = r#""schemaVersion":1,"description":"d","version":"1","license":"MIT""#;
    let resolution = resolve(
        &[
            file("plugins/on.json", &format!("{{{body},\"enabled\":true}}")),
            file("plugins/bad.json", &format!("{{{body},\"main\":\"x.js\"}}")),
        ],
        0,
    );
    let states: Vec<_> = resolution
        .plugins
        .iter()
        .map(|p| (p.name.as_str(), p.state))
        .collect();
    assert_eq!(
        states,
        [("bad", ServerState::Invalid), ("on", ServerState::Disabled)]
    );
}
