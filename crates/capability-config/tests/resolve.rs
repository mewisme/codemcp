//! Scope precedence, tombstones, provenance, hostile input and naming.

use codemcp_capability_config::{
    Auth, DiagnosticCode as Code, MAX_FILE_BYTES, Resolution, ResolvedServer, Scope,
    ServerState as State, SourceFile, Transport, exposed_tool_name, is_server_id, resolve,
    resolve_in, sha256_digest,
};

fn file(scope: Scope, root: Option<u32>, path: &str, content: &str) -> SourceFile {
    SourceFile {
        scope,
        root,
        path: path.into(),
        content: content.into(),
        digest: sha256_digest(content.as_bytes()),
    }
}

fn mcp(servers: &str) -> String {
    format!(r#"{{"schemaVersion":1,"servers":{{{servers}}}}}"#)
}

fn global(content: &str) -> SourceFile {
    file(Scope::Global, None, "mcp.json", content)
}

fn project(root: u32, content: &str) -> SourceFile {
    file(Scope::Project, Some(root), ".agents/mcp.json", content)
}

fn local(root: u32, content: &str) -> SourceFile {
    file(Scope::ProjectLocal, Some(root), ".cm/mcp.json", content)
}

fn stdio(id: &str, command: &str) -> String {
    format!(r#""{id}":{{"transport":"stdio","command":"{command}"}}"#)
}

fn command(server: &ResolvedServer) -> &str {
    match &server.spec.as_ref().unwrap().transport {
        Transport::Stdio { command, .. } => command,
        Transport::StreamableHttp { .. } => panic!("not stdio"),
    }
}

fn one(r: &Resolution) -> &ResolvedServer {
    assert_eq!(r.servers.len(), 1, "{r:#?}");
    &r.servers[0]
}

fn has(r: &Resolution, code: Code) -> bool {
    r.diagnostics.iter().any(|d| d.code == code)
}

/// The same cases are read by `extensions/codemcp/test/capability-secrets.test.ts`: what the editor would write must be
/// what is accepted here.
#[test]
fn plaintext_secrets_are_found_where_the_editor_finds_them() {
    let cases: serde_json::Value =
        serde_json::from_str(include_str!("plaintext-secrets.json")).unwrap();
    for case in cases.as_array().unwrap() {
        let content = serde_json::json!({"schemaVersion": 1, "servers": {"a": case["server"]}});
        let r = resolve(&[global(&content.to_string())], 0);
        let mut found: Vec<&str> = r
            .diagnostics
            .iter()
            .filter(|d| d.code == Code::PlaintextSecret)
            .map(|d| {
                d.pointer
                    .as_deref()
                    .unwrap()
                    .trim_start_matches("/servers/a")
            })
            .collect();
        found.sort_unstable();
        assert_eq!(
            serde_json::json!(found),
            case["secrets"],
            "{}",
            case["name"]
        );
    }
}

#[test]
fn higher_scope_replaces_atomically_with_provenance() {
    let low = r#""a":{"transport":"stdio","command":"old","env":{"MODE":"x"},"args":["1"]}"#;
    let files = [
        local(0, &mcp(&stdio("a", "local"))),
        global(&mcp(low)),
        project(0, &mcp(&stdio("a", "shared"))),
    ];
    let r = resolve(&files, 1);
    let a = one(&r);
    assert_eq!(
        (command(a), a.state, a.root),
        ("local", State::Effective, Some(0))
    );
    let Transport::Stdio { env, args, .. } = &a.spec.as_ref().unwrap().transport else {
        panic!()
    };
    assert!(env.is_empty() && args.is_empty(), "no deep merge");
    assert_eq!(a.source.path, ".cm/mcp.json");
    assert_eq!(a.source.pointer, "/servers/a");
    assert_eq!(a.source.digest, files[0].digest);
    let shadowed: Vec<Scope> = a.shadowed.iter().map(|p| p.scope).collect();
    assert_eq!(shadowed, [Scope::Global, Scope::Project]);
}

#[test]
fn session_wins_over_every_project_scope() {
    let session = file(
        Scope::Session,
        None,
        "mcp.json",
        &mcp(&stdio("a", "session")),
    );
    let r = resolve(&[local(0, &mcp(&stdio("a", "local"))), session], 1);
    assert_eq!(command(one(&r)), "session");
    assert_eq!(one(&r).root, None);
}

#[test]
fn input_order_does_not_matter() {
    let mut files = vec![
        global(&mcp(&format!("{},{}", stdio("a", "g"), stdio("b", "g")))),
        project(0, &mcp(&stdio("a", "p0"))),
        project(1, &mcp(&stdio("a", "p1"))),
        local(1, r#"{"schemaVersion":1,"disabledServers":["b"]}"#),
        project(1, "not json"),
    ];
    let expected = resolve(&files, 2);
    for _ in 0..files.len() {
        files.rotate_left(1);
        assert_eq!(resolve(&files, 2), expected);
        files.reverse();
        assert_eq!(resolve(&files, 2), expected);
    }
    files.pop();
    assert_ne!(resolve(&files, 2).revision, expected.revision);
}

#[test]
fn multi_root_definitions_stay_in_their_root_with_distinct_aliases() {
    let files = [
        project(0, &mcp(&stdio("a", "zero"))),
        project(1, &mcp(&stdio("a", "one"))),
    ];
    let r = resolve(&files, 2);
    let got: Vec<_> = r
        .servers
        .iter()
        .map(|s| (s.alias.as_str(), s.root, command(s)))
        .collect();
    assert_eq!(got, [("a-r0", Some(0), "zero"), ("a-r1", Some(1), "one")]);
    assert!(r.servers.iter().all(|s| s.shadowed.is_empty()));
}

#[test]
fn a_duplicated_alias_follows_its_folder_through_a_reorder() {
    let aliases = |first: (&str, &str), second: (&str, &str)| {
        let files = [
            project(0, &mcp(&stdio("a", first.1))),
            project(1, &mcp(&stdio("a", second.1))),
        ];
        let folders = [first.0.to_owned(), second.0.to_owned()];
        let mut got: Vec<(String, String)> = resolve_in(&files, &[], &folders)
            .servers
            .iter()
            .map(|s| (command(s).to_owned(), s.alias.clone()))
            .collect();
        got.sort();
        got
    };
    let before = aliases(("aaaaaa", "front"), ("bbbbbb", "back"));
    let after = aliases(("bbbbbb", "back"), ("aaaaaa", "front"));
    assert_eq!(before, after);
    assert_eq!(
        before,
        [
            ("back".to_owned(), "a-rbbbbbb".to_owned()),
            ("front".to_owned(), "a-raaaaaa".to_owned()),
        ]
    );
}

#[test]
fn suffixed_alias_never_steals_a_configured_id() {
    let long = "a".repeat(32);
    let files = [
        project(0, &mcp(&stdio(&long, "x"))),
        project(1, &mcp(&stdio(&long, "y"))),
        global(&mcp(&stdio(&format!("{}-r1", "a".repeat(29)), "z"))),
    ];
    let r = resolve(&files, 2);
    let mut aliases: Vec<&str> = r.servers.iter().map(|s| s.alias.as_str()).collect();
    assert!(aliases.iter().all(|a| is_server_id(a)), "{aliases:?}");
    aliases.sort_unstable();
    aliases.dedup();
    assert_eq!(aliases.len(), 3);
}

#[test]
fn global_server_stays_for_the_root_that_does_not_override_it() {
    let files = [
        global(&mcp(&stdio("a", "g"))),
        project(0, &mcp(&stdio("a", "p"))),
    ];
    assert_eq!(resolve(&files, 1).servers.len(), 1);
    let r = resolve(&files, 2);
    let got: Vec<_> = r
        .servers
        .iter()
        .map(|s| (s.alias.as_str(), s.root))
        .collect();
    assert_eq!(got, [("a", None), ("a-r0", Some(0))]);
}

#[test]
fn tombstone_disables_until_explicitly_re_enabled_above() {
    let base = global(&mcp(&stdio("a", "g")));
    let off = project(0, r#"{"schemaVersion":1,"disabledServers":["a"]}"#);
    let r = resolve(&[base.clone(), off.clone()], 1);
    assert_eq!(one(&r).state, State::Disabled);
    let note = r
        .diagnostics
        .iter()
        .find(|d| d.code == Code::DisabledByTombstone)
        .unwrap();
    assert_eq!(note.pointer.as_deref(), Some("/disabledServers/0"));

    let silent = local(0, &mcp(&stdio("a", "l")));
    let r = resolve(&[base.clone(), off.clone(), silent], 1);
    assert_eq!(one(&r).state, State::Disabled);

    let explicit = r#""a":{"transport":"stdio","command":"l","enabled":true}"#;
    let r = resolve(&[base, off, local(0, &mcp(explicit))], 1);
    assert_eq!(one(&r).state, State::Effective);
}

#[test]
fn tombstone_holds_in_the_same_layer_and_from_settings_and_any_root() {
    let both = r#"{"schemaVersion":1,"disabledServers":["a"],
        "servers":{"a":{"transport":"stdio","command":"x","enabled":true}}}"#;
    assert_eq!(one(&resolve(&[global(both)], 0)).state, State::Disabled);

    let settings = file(
        Scope::Project,
        Some(1),
        ".agents/capabilities.json",
        r#"{"schemaVersion":1,"disabledServers":["a"],"settings":{}}"#,
    );
    let r = resolve(&[global(&mcp(&stdio("a", "g"))), settings], 2);
    assert_eq!(one(&r).state, State::Disabled);

    let ghost = global(r#"{"schemaVersion":1,"disabledServers":["ghost"]}"#);
    let r = resolve(&[ghost], 0);
    assert!(r.servers.is_empty() && has(&r, Code::UnknownTombstone));
}

#[test]
fn a_broken_or_invalid_override_never_revives_what_is_below() {
    let base = global(&mcp(&stdio("a", "g")));
    for bad in [
        "{",
        r#"{"schemaVersion":2}"#,
        r#"{"schemaVersion":1,"server":{}}"#,
        r#"{"schemaVersion":1,"disabledServers":"a"}"#,
    ] {
        let r = resolve(&[base.clone(), local(0, bad)], 1);
        assert_eq!(one(&r).state, State::Invalid, "{bad}");
        assert!(has(&r, Code::UnreadableOverride), "{bad}");
    }
    let typo = mcp(r#""a":{"transport":"stdio","command":"x","comand":"y"}"#);
    let r = resolve(&[base.clone(), local(0, &typo)], 1);
    let a = one(&r);
    assert_eq!((a.state, a.spec.is_none()), (State::Invalid, true));
    assert_eq!(a.digest, "");
    assert_eq!(a.shadowed.len(), 1);
    assert_eq!(
        r.diagnostics[0].pointer.as_deref(),
        Some("/servers/a/comand")
    );

    let twice = [base.clone(), base];
    let r = resolve(&twice, 0);
    assert!(r.servers.is_empty() && has(&r, Code::DuplicateSource));
}

#[test]
fn broken_settings_are_reported_past_the_diagnostics_that_are_kept() {
    let fields: Vec<String> = (0..2000).map(|i| format!(r#""x{i}":1"#)).collect();
    let noisy = mcp(&format!(
        r#""a":{{"transport":"stdio","command":"x",{}}}"#,
        fields.join(",")
    ));
    let settings = file(Scope::Global, None, "capabilities.json", "{");
    let r = resolve(&[project(0, &noisy), settings], 1);
    assert!(
        r.diagnostics.len() < 2000 && r.diagnostics.iter().all(|d| d.path == ".agents/mcp.json")
    );
    assert!(r.settings_broken);
    assert!(!resolve(&[project(0, &noisy)], 1).settings_broken);
}

#[test]
fn case_variants_of_an_id_fail_closed() {
    let same = mcp(&format!("{},{}", stdio("abc", "x"), stdio("ABC", "y")));
    let r = resolve(&[global(&same)], 0);
    assert_eq!(one(&r).state, State::Invalid);
    assert!(has(&r, Code::CaseDuplicateId));

    let r = resolve(
        &[
            global(&mcp(&stdio("abc", "x"))),
            project(0, &mcp(&stdio("Abc", "y"))),
        ],
        1,
    );
    assert_eq!(one(&r).state, State::Invalid);
}

#[test]
fn ids_outside_the_grammar_are_rejected() {
    let long = "a".repeat(33);
    for id in ["", "-a", "a_b", "a b", "ä", "a.b", "а", long.as_str()] {
        let r = resolve(&[global(&mcp(&stdio(id, "x")))], 0);
        assert!(r.servers.is_empty() && has(&r, Code::InvalidId), "{id:?}");
    }
}

#[test]
fn duplicate_keys_and_structural_attacks_are_reported() {
    let dup = r#"{"schemaVersion":1,"servers":{"a":{"transport":"stdio","command":"safe","command":"evil"}}}"#;
    let r = resolve(&[global(dup)], 0);
    assert!(r.servers.is_empty());
    let d = &r.diagnostics[0];
    assert_eq!(
        (d.code, d.pointer.as_deref()),
        (Code::DuplicateKey, Some("/servers/a/command"))
    );
    // The same key written with an escape is still the same key.
    let escaped = r#"{"schemaVersion":1,"schema\u0056ersion":1}"#;
    assert!(has(&resolve(&[global(escaped)], 0), Code::DuplicateKey));

    for (text, code) in [
        ("[".repeat(100_000), Code::TooDeep),
        (r#"{"a":"#.repeat(20_000), Code::TooDeep),
        (" ".repeat(MAX_FILE_BYTES + 1), Code::FileTooLarge),
        (r#"{"schemaVersion":1} {}"#.into(), Code::InvalidJson),
        ("[]".into(), Code::InvalidType),
        ("{}".into(), Code::UnsupportedSchemaVersion),
        (
            r#"{"schemaVersion":1.0}"#.into(),
            Code::UnsupportedSchemaVersion,
        ),
    ] {
        assert!(has(&resolve(&[global(&text)], 0), code), "{code:?}");
    }
    let many: Vec<String> = (0..300).map(|i| stdio(&format!("s{i}"), "x")).collect();
    let r = resolve(&[global(&mcp(&many.join(",")))], 0);
    assert!(r.servers.is_empty() && has(&r, Code::TooManyEntries));
    // A byte order mark is what some Windows editors write.
    let bom = format!("\u{feff}{}", mcp(&stdio("a", "x")));
    assert_eq!(one(&resolve(&[global(&bom)], 0)).state, State::Effective);
}

#[test]
fn server_limit_spans_files() {
    let ids = |prefix: &str| {
        let list: Vec<String> = (0..200)
            .map(|i| stdio(&format!("{prefix}{i}"), "x"))
            .collect();
        mcp(&list.join(","))
    };
    let r = resolve(&[global(&ids("g")), project(0, &ids("p"))], 1);
    assert_eq!(r.servers.len(), 256);
    assert!(has(&r, Code::TooManyEntries));
}

#[test]
fn clear_text_secrets_invalidate_the_entry_without_being_echoed() {
    let secret = "ghp_0123456789abcdefghijABCDEFGHIJ";
    let entries = [
        r#""transport":"stdio","command":"x","env":{"API_KEY":"hunter2-value"}"#.to_owned(),
        r#""transport":"stdio","command":"x","env":{"github_token":""}"#.to_owned(),
        format!(r#""transport":"stdio","command":"x","env":{{"A":"{secret}"}}"#),
        format!(r#""transport":"stdio","command":"x","args":["--t={secret}"]"#),
        r#""transport":"stdio","command":"x","token":"hunter2-value""#.to_owned(),
        r#""transport":"streamableHttp","url":"https://u:hunter2-value@h.example/""#.to_owned(),
        r#""transport":"streamableHttp","url":"https://h.example/?api_key=hunter2-value""#
            .to_owned(),
        r#""transport":"streamableHttp","url":"https://h.example/","headers":{"a":"b"}"#.to_owned(),
        format!(
            r#""transport":"streamableHttp","url":"https://h.example/","auth":{{"type":"bearer","credentialRef":"{secret}"}}"#
        ),
    ];
    for entry in entries {
        let r = resolve(&[global(&mcp(&format!(r#""a":{{{entry}}}"#)))], 0);
        assert_eq!(one(&r).state, State::Invalid, "{entry}");
        assert!(has(&r, Code::PlaintextSecret), "{entry}");
        let out = serde_json::to_string(&r).unwrap();
        assert!(
            !out.contains(secret) && !out.contains("hunter2-value"),
            "{out}"
        );
    }
}

#[test]
fn secrets_in_arguments_and_values_are_found_by_shape_and_flag() {
    let state = |field: &str, value: serde_json::Value| {
        let mut server = serde_json::json!({"transport":"stdio","command":"x"});
        server[field] = value;
        let r = resolve(&[global(&mcp(&format!(r#""a":{server}"#)))], 0);
        (one(&r).state, serde_json::to_string(&r).unwrap(), r)
    };
    let jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.hunter2sig";
    for args in [
        vec!["--api-key=hunter2"],
        vec!["--apiKey", "hunter2"],
        vec!["--token", "hunter2"],
        vec!["-password=hunter2"],
        vec![jwt],
        vec!["--x", jwt],
        vec!["postgres://u:hunter2@db/x"],
        vec!["--db=mongodb://u:hunter2@h1,h2/x"],
        vec!["https://h.example/?access%5Ftoken=hunter2"],
        vec!["-H", "Authorization: hunter2"],
        vec!["-H", "X: Bearer hunter2"],
        vec!["(AKIAABCDEFGHIJKLMNOP)"],
    ] {
        let (got, out, r) = state("args", serde_json::json!(args));
        assert_eq!(got, State::Invalid, "{args:?}");
        assert!(has(&r, Code::PlaintextSecret), "{args:?}");
        assert!(
            !out.contains("hunter2") && !out.contains("AKIAABCD"),
            "{out}"
        );
    }
    for value in ["postgres://u:hunter2@db/x", "postgres://u@db", jwt] {
        let (got, out, _) = state("env", serde_json::json!({"DATABASE_URL": value}));
        assert_eq!(got, State::Invalid, "{value}");
        assert!(!out.contains("hunter2"), "{out}");
    }
    for args in [
        vec!["--verbose", "value"],
        vec!["--auth", "--next"],
        vec!["--token"],
        vec!["task-runner-with-a-long-name", "--sort=key"],
        vec!["user@example.com", "https://h.example/a@b?page=2"],
        vec!["postgres://db:5432/x", "eyJ.not.jwt"],
    ] {
        assert_eq!(
            state("args", serde_json::json!(args)).0,
            State::Effective,
            "{args:?}"
        );
    }
}

#[test]
fn urls_are_https_or_loopback_http() {
    let server = |url: &str| {
        mcp(&format!(
            r#""a":{{"transport":"streamableHttp","url":"{url}"}}"#
        ))
    };
    for url in [
        "https://example.com/mcp",
        "http://localhost:8080/mcp",
        "http://127.0.0.2/",
        "http://[::1]:1/",
    ] {
        let r = resolve(&[global(&server(url))], 0);
        assert_eq!(one(&r).state, State::Effective, "{url}");
    }
    for url in [
        "http://example.com/",
        "http://localhost.evil.example/",
        "http://127.0.0.1.evil.example/",
        "file:///etc/passwd",
        "ws://example.com/",
        "example.com/mcp",
        "https://exa mple.com/",
        "https://example.com/#frag",
    ] {
        let r = resolve(&[global(&server(url))], 0);
        assert_eq!(one(&r).state, State::Invalid, "{url}");
        assert!(has(&r, Code::InvalidUrl), "{url}");
    }
}

#[test]
fn fields_must_fit_transport_auth_and_bounds() {
    let cases = [
        r#""transport":"sse","url":"https://h.example/""#,
        r#""transport":"stdio""#,
        r#""transport":"stdio","command":"x","url":"https://h.example/""#,
        r#""transport":"stdio","command":"x","cwd":"../up""#,
        r#""transport":"stdio","command":"x","cwd":"C:\\Windows""#,
        r#""transport":"stdio","command":"x","cwd":"/""#,
        r#""transport":"stdio","command":"x\u0000y""#,
        r#""transport":"stdio","command":"x","env":{"A=B":"c"}"#,
        r#""transport":"stdio","command":"x","env":{"Path":"a","PATH":"b"}"#,
        r#""transport":"stdio","command":"x","timeoutMs":0"#,
        r#""transport":"stdio","command":"x","timeoutMs":600001"#,
        r#""transport":"stdio","command":"x","enabled":"no""#,
        r#""transport":"stdio","command":"x","toolCategories":{"t":"control"}"#,
        r#""transport":"stdio","command":"x","auth":{"type":"oauth","credentialRef":"w"}"#,
        r#""transport":"streamableHttp","url":"https://h.example/","auth":{"type":"env","variable":"V","credentialRef":"w"}"#,
        r#""transport":"streamableHttp","url":"https://h.example/","auth":{"type":"header","name":"Host","credentialRef":"w"}"#,
        r#""transport":"streamableHttp","url":"https://h.example/","auth":{"type":"bearer"}"#,
    ];
    for entry in cases {
        let r = resolve(&[global(&mcp(&format!(r#""a":{{{entry}}}"#)))], 0);
        assert_eq!(one(&r).state, State::Invalid, "{entry}");
    }
    let args: Vec<String> = (0..65).map(|_| "\"a\"".to_owned()).collect();
    let entry = format!(
        r#""a":{{"transport":"stdio","command":"x","args":[{}]}}"#,
        args.join(",")
    );
    let r = resolve(&[global(&mcp(&entry))], 0);
    assert!(has(&r, Code::TooManyEntries));
}

#[test]
fn run_on_ui_is_an_explicit_unsupported_state() {
    let entry = r#""a":{"transport":"stdio","command":"x","runOn":"ui"}"#;
    let r = resolve(&[global(&mcp(entry))], 0);
    assert_eq!(one(&r).state, State::Invalid);
    assert!(one(&r).spec.is_some() && has(&r, Code::UnsupportedRunOn));
}

#[test]
fn digest_tracks_meaning_not_spelling() {
    let digest = |entry: &str| {
        let r = resolve(&[global(&mcp(&format!(r#""a":{{{entry}}}"#)))], 0);
        assert_eq!(one(&r).state, State::Effective, "{entry}");
        one(&r).digest.clone()
    };
    let a = digest(r#""transport":"stdio","command":"x","env":{"A":"1","B":"2"}"#);
    let b = digest(
        r#" "env":{"B":"2","A":"1"}, "command":"x", "transport":"stdio", "enabled":true,
           "runOn":"workspace", "args":[], "auth":{"type":"none"} "#,
    );
    assert_eq!(a, b);
    assert!(a.starts_with("sha256:") && a.len() == 71);
    for changed in [
        r#""transport":"stdio","command":"y","env":{"A":"1","B":"2"}"#,
        r#""transport":"stdio","command":"x","env":{"A":"1","B":"3"}"#,
        r#""transport":"stdio","command":"x","env":{"A":"1","B":"2"},"args":["-v"]"#,
        r#""transport":"stdio","command":"x","env":{"A":"1","B":"2"},"toolCategories":{"t":"read"}"#,
    ] {
        assert_ne!(digest(changed), a, "{changed}");
    }
}

#[test]
fn valid_auth_and_tool_selection_are_kept() {
    let entry = r#""r":{"transport":"streamableHttp","url":"https://example.com/mcp",
        "auth":{"type":"oauth","credentialRef":"work","clientId":"c","scopes":["b","a","b"]},
        "timeoutMs":1000,"tools":{"include":["x"],"exclude":["y"]}}"#;
    let r = resolve(&[global(&mcp(entry))], 0);
    let spec = one(&r).spec.clone().unwrap();
    assert_eq!(
        spec.auth,
        Auth::Oauth {
            credential_ref: "work".into(),
            client_id: Some("c".into()),
            scopes: vec!["a".into(), "b".into()],
        }
    );
    assert!(spec.tools.include.contains("x") && spec.tools.exclude.contains("y"));
    let json = serde_json::to_value(&spec).unwrap();
    assert_eq!(json["transport"], "streamableHttp");
    assert_eq!(json["auth"]["credentialRef"], "work");
}

#[test]
fn misplaced_files_and_unknown_settings_are_not_applied() {
    let entry = mcp(&stdio("a", "x"));
    for f in [
        file(Scope::Project, Some(0), "mcp.json", &entry),
        file(Scope::Project, Some(1), ".agents/mcp.json", &entry),
        file(Scope::Global, Some(0), "mcp.json", &entry),
    ] {
        let r = resolve(&[f], 1);
        assert!(r.servers.is_empty() && has(&r, Code::MisplacedFile));
    }
    let settings = file(
        Scope::Global,
        None,
        "capabilities.json",
        r#"{"schemaVersion":1,"settings":{"autoTrust":true}}"#,
    );
    assert!(has(&resolve(&[settings], 0), Code::UnknownField));
}

#[test]
fn tool_names_are_bounded_safe_and_collision_free() {
    let free = |_: &str| false;
    assert_eq!(
        exposed_tool_name("gh", "list-issues", &free),
        "mcp__gh_list-issues"
    );
    let dotted = exposed_tool_name("gh", "a.b", &free);
    let slashed = exposed_tool_name("gh", "a/b", &free);
    assert!(dotted.starts_with("mcp__gh_a_b_") && dotted != slashed);
    let long = "é".repeat(500);
    for tool in ["", "x.y", long.as_str(), &"n".repeat(500)] {
        let name = exposed_tool_name(&"s".repeat(32), tool, &free);
        assert!(name.len() <= 64, "{name}");
        assert!(
            name.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        );
    }
    let first = exposed_tool_name("gh", "a", &free);
    let second = exposed_tool_name("gh", "a", &|n| n == first);
    let third = exposed_tool_name("gh", "a", &|n| n == first || n == second);
    assert!(first != second && second != third && first != third);
    assert!(exposed_tool_name("gh", "a", &|_| true).len() <= 64);
}
