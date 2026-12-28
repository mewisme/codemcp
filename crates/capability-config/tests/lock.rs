//! Lockfile determinism, drift detection and leak rejection.

use codemcp_capability_config::{
    LockEntry, LockPackage, LockStatus, Lockfile, Scope, SourceFile, resolve, sha256_digest,
};

fn server(command: &str) -> codemcp_capability_config::ResolvedServer {
    launching(command, "@scope/pkg@4.0.0")
}

fn launching(command: &str, arg: &str) -> codemcp_capability_config::ResolvedServer {
    running(command, &[arg])
}

fn running(command: &str, args: &[&str]) -> codemcp_capability_config::ResolvedServer {
    let content = serde_json::json!({"schemaVersion": 1, "servers": {
        "a": {"transport": "stdio", "command": command, "args": args}}})
    .to_string();
    let file = SourceFile {
        scope: Scope::Global,
        root: None,
        path: "mcp.json".into(),
        digest: sha256_digest(content.as_bytes()),
        content,
    };
    resolve(&[file], 0).servers.remove(0)
}

fn package() -> LockPackage {
    LockPackage {
        integrity: Some("sha512-AAAA+/==".into()),
        name: "@scope/pkg".into(),
        registry: "npm".into(),
        version: "4.0.0".into(),
    }
}

fn lock() -> Lockfile {
    let mut lock = Lockfile::default();
    lock.entries.insert(
        Lockfile::server_key("a"),
        LockEntry {
            definition_digest: server("x").digest,
            files: None,
            package: Some(package()),
            source: Scope::Global,
            tools: Some([("t".to_owned(), sha256_digest(b"t"))].into()),
        },
    );
    lock
}

#[test]
fn serialization_round_trips_with_sorted_keys() {
    let text = lock().serialize().unwrap();
    let parsed = Lockfile::parse(&text).unwrap();
    assert_eq!(parsed, lock());
    assert_eq!(parsed.serialize().unwrap(), text);
    let order = [
        "entries",
        "definitionDigest",
        "package",
        "source",
        "tools",
        "protocol",
    ];
    let positions: Vec<usize> = order.iter().map(|k| text.find(k).unwrap()).collect();
    assert!(positions.is_sorted(), "{text}");
    assert!(text.ends_with("}\n"));
}

#[test]
fn drift_blocks_and_absence_does_not() {
    let lock = lock();
    assert_eq!(lock.verify(&server("x")), LockStatus::Locked);
    assert_eq!(lock.verify(&server("y")), LockStatus::Mismatch);
    assert_eq!(
        Lockfile::default().verify(&server("x")),
        LockStatus::Unlocked
    );
    assert_eq!(
        lock.verify_tool("a", "t", &sha256_digest(b"t")),
        LockStatus::Locked
    );
    assert_eq!(
        lock.verify_tool("a", "t", &sha256_digest(b"u")),
        LockStatus::Mismatch
    );
    assert_eq!(
        lock.verify_tool("a", "new", "sha256:0"),
        LockStatus::Unlocked
    );
}

#[test]
fn a_locked_package_must_be_launched_at_exactly_that_version() {
    for arg in [
        "@scope/pkg",
        "@scope/pkg@latest",
        "@scope/pkg@4.0.01",
        "@scope/pkg@^4.0.0",
        "--package=@scope/pkg@4.0.0",
        "scope/pkg@4.0.0",
    ] {
        let server = launching("x", arg);
        let mut lock = lock();
        // The digest matches, so only the package pin can block.
        lock.entries.values_mut().next().unwrap().definition_digest = server.digest.clone();
        assert_eq!(lock.verify(&server), LockStatus::Mismatch, "{arg}");
    }
}

#[test]
fn a_package_a_runner_names_is_pinned_in_every_spelling() {
    for (runner, line, package) in [
        ("npx", "-y tool@1.2.3 mcp", Some("tool@1.2.3")),
        ("npx", "-p tool@1.2.3 tool-bin", Some("tool@1.2.3")),
        ("npx", "-p=tool@1.2.3 tool-bin", Some("tool@1.2.3")),
        ("npx", "--package=tool@1.2.3 tool-bin", Some("tool@1.2.3")),
        ("npx.cmd", "--package=@a/b@1.2.3 b", Some("@a/b@1.2.3")),
        ("npm", "exec --package=tool@1.2.3 -- x", Some("tool@1.2.3")),
        ("pnpm", "dlx tool@1.2.3", Some("tool@1.2.3")),
        ("yarn", "dlx --package=tool@1.2.3 x", Some("tool@1.2.3")),
        ("bunx", "--package=tool@1.2.3 x", Some("tool@1.2.3")),
        ("uvx", "--from pkg@1.2 cmd", Some("pkg@1.2")),
        ("uvx", "--from=pkg@1.2 cmd", Some("pkg@1.2")),
        ("pipx", "run --spec=pkg@1.2 cmd", Some("pkg@1.2")),
        // Not the package the runner runs, or not an exact one.
        ("npx", "some-server admin@10.0.0.1", None),
        ("npm", "start admin@10.0.0.1", None),
        ("npx", "tool@latest", None),
        ("node", "--package=tool@1.2.3", None),
    ] {
        let args: Vec<&str> = line.split(' ').collect();
        let server = running(runner, &args);
        let found = LockPackage::launched_by(server.spec.as_ref().unwrap());
        let text = found.as_ref().map(|p| format!("{}@{}", p.name, p.version));
        assert_eq!(text.as_deref(), package, "{runner} {line}");
        let mut lock = lock();
        let entry = lock.entries.values_mut().next().unwrap();
        entry.definition_digest = server.digest.clone();
        entry.package = found;
        assert_eq!(lock.verify(&server), LockStatus::Locked, "{runner} {line}");
        if let Some(p) = &mut lock.entries.values_mut().next().unwrap().package {
            p.version.push('0');
            assert_eq!(lock.verify(&server), LockStatus::Mismatch, "{line}");
        }
    }
}

fn bundle_entry(path: &str) -> LockEntry {
    LockEntry {
        definition_digest: String::new(),
        files: Some([(path.to_owned(), sha256_digest(b"f"))].into()),
        package: None,
        source: Scope::Project,
        tools: None,
    }
}

#[test]
fn a_bundle_entry_round_trips_and_never_blocks_a_server() {
    let mut lock = lock();
    lock.entries
        .insert("bundle:a".into(), bundle_entry("rules/x.md"));
    let text = lock.serialize().unwrap();
    assert_eq!(Lockfile::parse(&text).unwrap(), lock);
    assert_eq!(lock.verify(&server("x")), LockStatus::Locked);
    lock.entries.remove("mcpServer:a");
    assert_eq!(lock.verify(&server("x")), LockStatus::Unlocked);
}

#[test]
fn bundle_and_server_entries_keep_their_own_fields() {
    let rejected = |key: &str, entry: LockEntry| {
        let mut bad = Lockfile::default();
        bad.entries.insert(key.into(), entry);
        assert!(bad.serialize().is_err(), "{key}: {:?}", bad.entries);
    };
    for path in [
        "../x.md",
        "rules/../../x.md",
        "/rules/x.md",
        "C:/x.md",
        "rules\\x.md",
        "rules//x.md",
    ] {
        rejected("bundle:a", bundle_entry(path));
    }
    rejected("bundle:A", bundle_entry("rules/x.md"));
    rejected("mcpServer:a", bundle_entry("rules/x.md"));
    rejected(
        "bundle:a",
        LockEntry {
            definition_digest: sha256_digest(b"d"),
            ..bundle_entry("rules/x.md")
        },
    );
    rejected(
        "bundle:a",
        LockEntry {
            files: None,
            ..bundle_entry("rules/x.md")
        },
    );
}

#[test]
fn paths_urls_and_secrets_cannot_be_locked() {
    for name in [
        "/home/me/pkg",
        "C:\\me\\pkg",
        "../pkg",
        "a/b",
        "https://u:p@h/pkg",
        "ghp_0123456789abcdefghijABCDEFGHIJ",
    ] {
        let mut bad = lock();
        bad.entries.values_mut().next().unwrap().package = Some(LockPackage {
            name: name.into(),
            ..package()
        });
        assert!(bad.serialize().is_err(), "{name}");
    }
}

#[test]
fn hostile_lockfiles_are_rejected() {
    let good = lock().serialize().unwrap();
    for bad in [
        good.replace("\"schemaVersion\": 1", "\"schemaVersion\": 2"),
        good.replace("2026-07-28", "2025-01-01"),
        good.replace("\"global\"", "\"session\""),
        good.replace("mcpServer:a", "mcpServer:../a"),
        good.replace("\"protocol\"", "\"extra\": 1, \"protocol\""),
        good.replace("\"protocol\"", "\"protocol\": \"2026-07-28\", \"protocol\""),
        good.replacen("sha256:", "md5:", 1),
        "[".repeat(100_000),
    ] {
        assert!(Lockfile::parse(&bad).is_err(), "{bad}");
    }
}
