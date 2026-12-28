//! Definition directories: precedence, templates, workflow graphs, profiles and bundles.

use std::collections::BTreeMap;

use codemcp_capability_config::{
    DiagnosticCode as Code, MAX_RENDERED_BYTES, Resolution, Scope, Selectable,
    ServerState as State, SourceFile, Template, TemplateError, Unread, canonical_json,
    render_arguments, render_prompt, resolve, resolve_in, sha256_digest,
};
use serde_json::{Value, json};

fn file(scope: Scope, path: &str, content: &str) -> SourceFile {
    let root = matches!(scope, Scope::Project | Scope::ProjectLocal).then_some(0);
    SourceFile {
        scope,
        root,
        path: path.into(),
        content: content.into(),
        digest: sha256_digest(content.as_bytes()),
    }
}

fn global(path: &str, content: &str) -> SourceFile {
    file(Scope::Global, path, content)
}

fn project(path: &str, content: &str) -> SourceFile {
    file(Scope::Project, &format!(".agents/{path}"), content)
}

fn has(r: &Resolution, code: Code) -> bool {
    r.diagnostics.iter().any(|d| d.code == code)
}

fn profile(include: &str) -> String {
    format!(r#"{{"schemaVersion":1,"description":"p","include":[{include}]}}"#)
}

fn settings(name: &str) -> String {
    format!(r#"{{"schemaVersion":1,"settings":{{"defaultProfile":"{name}"}}}}"#)
}

fn workflow(steps: Value) -> String {
    json!({
        "schemaVersion": 1,
        "description": "w",
        "inputSchema": {"type": "object", "properties": {"q": {"type": "string"}}},
        "steps": steps,
    })
    .to_string()
}

fn step(id: &str, depends_on: &[&str], arguments: Value) -> Value {
    json!({"id": id, "tool": "read", "dependsOn": depends_on, "arguments": arguments})
}

fn workflow_state(steps: Value) -> (State, Resolution) {
    let r = resolve(&[global("workflows/w.json", &workflow(steps))], 0);
    (r.workflows[0].state, r)
}

#[test]
fn rules_concatenate_by_scope_order_and_name_with_attribution() {
    let r = resolve(
        &[
            project("rules/early.md", "---\norder: -5\n---\nproject first"),
            global("rules/zed.md", "zed"),
            global(
                "rules/abc.md",
                "\u{feff}---\r\norder: 1\r\nglobs: [\"*.rs\", '*.ts']\r\n---\r\nabc",
            ),
        ],
        1,
    );
    let got: Vec<_> = r
        .rules
        .iter()
        .map(|x| (x.name.as_str(), x.value.as_ref().unwrap().body.as_str()))
        .collect();
    assert_eq!(
        got,
        [("abc", "abc"), ("zed", "zed"), ("early", "project first")]
    );
    assert_eq!(r.rules[0].value.as_ref().unwrap().globs, ["*.rs", "*.ts"]);
    assert_eq!(r.rules[2].source.path, ".agents/rules/early.md");
    assert!(r.diagnostics.is_empty(), "{:?}", r.diagnostics);
}

#[test]
fn a_higher_scope_replaces_by_name_and_a_bad_one_does_not_revive() {
    let low = global("rules/a.md", "global");
    let r = resolve(&[low.clone(), project("rules/a.md", "project")], 1);
    assert_eq!(r.rules.len(), 1);
    assert_eq!(r.rules[0].value.as_ref().unwrap().body, "project");
    assert_eq!(r.rules[0].shadowed[0].scope, Scope::Global);
    assert_eq!(r.rules[0].root, Some(0));

    for bad in [
        "---\nunknown: 1\n---\nx",
        "---\norder: 1\n",
        "---\ndescription: |\n  x\n---\nx",
        "---\norder: 1\norder: 2\n---\nx",
        "",
    ] {
        let r = resolve(&[low.clone(), project("rules/a.md", bad)], 1);
        assert_eq!(r.rules[0].state, State::Invalid, "{bad:?}");
    }
    let r = resolve(&[low.clone(), project("rules/A.md", "x")], 1);
    assert_eq!((r.rules.len(), r.rules[0].state), (1, State::Invalid));
    let off = project("rules/a.md", "---\nenabled: false\n---\nx");
    assert_eq!(resolve(&[low, off], 1).rules[0].state, State::Disabled);
}

#[test]
fn an_unread_definition_still_replaces_the_ones_below_it() {
    let files = [
        global("profiles/x.json", &profile(r#""*""#)),
        global("profiles/other.json", &profile(r#""*""#)),
        global("rules/x.md", "global"),
    ];
    let folders = ["a".to_owned()];
    let unread = |scope, path: &str| {
        let root = (scope != Scope::Global).then_some(0);
        let path = path.to_owned();
        resolve_in(&files, &[Unread { scope, root, path }], &folders)
    };
    let states = |r: &Resolution| -> Vec<(String, State)> {
        let all = r.profiles.iter().map(|p| (p.name.clone(), p.state));
        all.chain(r.rules.iter().map(|p| (p.name.clone(), p.state)))
            .collect()
    };
    let is = |x, other, rule| {
        [
            ("other".to_owned(), other),
            ("x".to_owned(), x),
            ("x".to_owned(), rule),
        ]
    };
    let (ok, bad) = (State::Effective, State::Invalid);
    assert_eq!(states(&resolve(&files, 1)), is(ok, ok, ok));

    // One file claims its own name only.
    let r = unread(Scope::ProjectLocal, ".cm/profiles/X.json");
    assert_eq!(states(&r), is(bad, ok, ok));
    assert!(!r.allows(Some("x"), Selectable::Tool, "read"));
    assert_eq!(r.profiles[1].shadowed[0].scope, Scope::Global);
    assert_ne!(r.revision, resolve(&files, 1).revision);

    // A directory that is not known completely may hold any name.
    let r = unread(Scope::Project, ".agents/profiles");
    assert_eq!(states(&r), is(bad, bad, ok));
    assert!(has(&r, Code::UnreadableOverride));
    let r = unread(Scope::Project, ".agents");
    assert_eq!(states(&r), is(bad, bad, bad));
    // It hides nothing of its own scope, and a directory of the lowest scope has nothing below it.
    let r = unread(Scope::Global, "profiles");
    assert_eq!(states(&r), is(ok, ok, ok));

    // A definition above the unread directory is known.
    let mut above = files.to_vec();
    above.push(file(
        Scope::ProjectLocal,
        ".cm/profiles/x.json",
        &profile(r#""read""#),
    ));
    let directory = Unread {
        scope: Scope::Project,
        root: Some(0),
        path: ".agents/profiles".into(),
    };
    let r = resolve_in(&above, &[directory], &folders);
    assert!(r.allows(Some("x"), Selectable::Tool, "read"));
    assert!(!r.allows(Some("other"), Selectable::Tool, "read"));
}

#[test]
fn a_default_profile_an_unread_directory_may_replace_allows_nothing() {
    let files = [
        global("profiles/x.json", &profile(r#""*""#)),
        file(Scope::ProjectLocal, ".cm/capabilities.json", &settings("x")),
    ];
    let folders = ["a".to_owned()];
    assert!(resolve(&files, 1).allows(None, Selectable::Tool, "read"));
    for path in [".agents/profiles", ".agents/profiles/x.json"] {
        let unread = Unread {
            scope: Scope::Project,
            root: Some(0),
            path: path.into(),
        };
        let r = resolve_in(&files, &[unread], &folders);
        assert!(!r.allows(None, Selectable::Tool, "read"), "{path}");
    }
}

#[test]
fn directory_and_file_limits_and_names_are_enforced() {
    let mut files: Vec<_> = (0..65)
        .map(|i| global(&format!("rules/r{i:02}.md"), "x"))
        .collect();
    files.push(global("rules/_x.md", "x"));
    files.push(project("rules/big.md", &"x".repeat(64 * 1024 + 1)));
    files.push(file(Scope::Project, "rules/loose.md", "x"));
    let r = resolve(&files, 1);
    let invalid: Vec<_> = r
        .rules
        .iter()
        .filter(|x| x.state == State::Invalid)
        .map(|x| x.name.as_str())
        .collect();
    assert_eq!(invalid, ["r64", "big"]);
    assert_eq!(r.rules.len(), 66);
    for code in [
        Code::TooManyEntries,
        Code::FileTooLarge,
        Code::InvalidId,
        Code::MisplacedFile,
    ] {
        assert!(has(&r, code), "{code:?}");
    }
}

#[test]
fn prompt_arguments_are_substituted_exactly_once() {
    let text = "---\ndescription: d\narguments:\n  - who\n  - note?\n---\nHi {{who}}{{note}}; {{ who }} {{{who}}} {{";
    let r = resolve(&[global("prompts/p.md", text)], 0);
    let prompt = r.prompts[0].value.clone().unwrap();
    let args = |pairs: &[(&str, &str)]| -> BTreeMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| ((*k).into(), (*v).into()))
            .collect()
    };
    assert_eq!(
        render_prompt(&prompt, &args(&[("who", "{{note}}")])).unwrap(),
        "Hi {{note}}; {{ who }} {{{note}}} {{"
    );
    assert_eq!(
        render_prompt(&prompt, &args(&[])),
        Err(TemplateError::MissingArgument("who".into()))
    );
    assert_eq!(
        render_prompt(&prompt, &args(&[("who", "a"), ("extra", "b")])),
        Err(TemplateError::UnknownArgument("extra".into()))
    );
    let huge = "x".repeat(MAX_RENDERED_BYTES);
    assert_eq!(
        render_prompt(&prompt, &args(&[("who", &huge)])),
        Err(TemplateError::TooLarge)
    );
    let undeclared = "---\ndescription: d\n---\n{{who}}";
    let r = resolve(&[global("prompts/p.md", undeclared)], 0);
    assert_eq!(r.prompts[0].state, State::Invalid);
}

#[test]
fn argument_templates_insert_typed_values_without_re_expansion() {
    let template = Template(json!({
        "a": {"$arg": "a"}, "gone": {"$arg": "none"}, "text": "{{a}} $arg",
        "list": [{"$step": "s", "pointer": "/x/0"}],
    }));
    let args = json!({"a": {"$arg": "b"}, "b": "secret"});
    let steps = BTreeMap::from([("s".to_owned(), json!({"x": [7]}))]);
    let out = render_arguments(&template, args.as_object().unwrap(), &steps).unwrap();
    assert_eq!(
        Value::Object(out),
        json!({"a": {"$arg": "b"}, "text": "{{a}} $arg", "list": [7]})
    );
    assert_eq!(
        render_arguments(&template, args.as_object().unwrap(), &BTreeMap::new()),
        Err(TemplateError::MissingStepValue("s".into()))
    );
    let amplified = Template(json!({"x": vec![json!({"$arg": "a"}); 100]}));
    let big = json!({"a": "x".repeat(100_000)});
    assert_eq!(
        render_arguments(&amplified, big.as_object().unwrap(), &BTreeMap::new()),
        Err(TemplateError::TooLarge)
    );
}

#[test]
fn custom_tools_call_only_existing_tools() {
    let tool = |target: &str, arguments: Value, schema: Value| {
        let text = json!({"schemaVersion":1,"description":"t","inputSchema":schema,
            "tool":target,"arguments":arguments})
        .to_string();
        resolve(&[global("tools/t.json", &text)], 0).tools[0].state
    };
    let schema = json!({"type":"object","properties":{"q":{"type":"string"}}});
    let ok = json!({"path": {"$arg": "q"}});
    assert_eq!(tool("read", ok.clone(), schema.clone()), State::Effective);
    for target in ["custom__t", "Custom__t", "workflow__w", "a b", ""] {
        assert_eq!(
            tool(target, ok.clone(), schema.clone()),
            State::Invalid,
            "{target}"
        );
    }
    for arguments in [
        json!({"$arg": "q"}),
        json!({"a": {"$arg": "missing"}}),
        json!({"a": {"$arg": "q", "else": 1}}),
        json!({"a": {"$step": "s"}}),
        json!([]),
    ] {
        assert_eq!(tool("read", arguments, schema.clone()), State::Invalid);
    }
    for schema in [
        json!({"type": "string"}),
        json!({"type":"object","properties":{"q":{"$ref":"https://h.example/s"}}}),
    ] {
        assert_eq!(tool("read", ok.clone(), schema), State::Invalid);
    }
}

#[test]
fn workflow_graphs_are_bounded_acyclic_and_read_only_dependencies() {
    let (state, r) = workflow_state(json!([
        step(
            "c",
            &["b"],
            json!({"x": {"$step": "a", "pointer": "/text"}})
        ),
        step("a", &[], json!({"x": {"$arg": "q"}})),
        step("b", &["a"], json!({})),
    ]));
    assert_eq!(state, State::Effective, "{:?}", r.diagnostics);
    assert_eq!(r.workflows[0].value.as_ref().unwrap().max_concurrency, 1);

    for steps in [
        json!([step("a", &["a"], json!({}))]),
        json!([step("a", &["b"], json!({})), step("b", &["a"], json!({}))]),
    ] {
        let (state, r) = workflow_state(steps);
        assert!(state == State::Invalid && has(&r, Code::DependencyCycle));
    }
    for steps in [
        json!([step("a", &["ghost"], json!({}))]),
        json!([
            step("a", &[], json!({})),
            step("b", &[], json!({"x": {"$step": "a"}})),
        ]),
        json!([step("a", &[], json!({"x": {"$step": "a"}}))]),
    ] {
        let (state, r) = workflow_state(steps);
        assert!(state == State::Invalid && has(&r, Code::MissingReference));
    }
    let many: Vec<_> = (0..33)
        .map(|i| step(&format!("s{i}"), &[], json!({})))
        .collect();
    let chain: Vec<_> = (0..32)
        .map(|i| {
            let previous = format!("s{}", i + 1);
            let deps: &[&str] = if i < 31 { &[previous.as_str()] } else { &[] };
            step(&format!("s{i}"), deps, json!({}))
        })
        .collect();
    assert_eq!(workflow_state(json!(chain)).0, State::Effective);
    assert_eq!(workflow_state(json!(many)).0, State::Invalid);
    assert_eq!(workflow_state(json!([])).0, State::Invalid);
    let twice = json!([step("a", &[], json!({})), step("a", &[], json!({}))]);
    assert_eq!(workflow_state(twice).0, State::Invalid);
    for target in ["workflow__w", "custom__t", "subagent_start", "execute"] {
        let steps = json!([{"id": "a", "tool": target, "arguments": {}}]);
        assert_eq!(workflow_state(steps).0, State::Invalid, "{target}");
    }
}

#[test]
fn profiles_only_narrow_and_a_project_cannot_widen_the_global_default() {
    let narrow = profile(r#""read","mcp__gh_*""#);
    let base = [
        global("profiles/safe.json", &narrow),
        global("capabilities.json", &settings("safe")),
    ];
    let r = resolve(&base, 0);
    assert!(r.allows(None, Selectable::Tool, "mcp__gh_issues"));
    assert!(!r.allows(None, Selectable::Tool, "write"));
    assert!(r.allows(None, Selectable::Skill, "anything"));

    // Redefining the name, or naming another profile, keeps the global restriction.
    let mut files = base.to_vec();
    files.push(project("profiles/safe.json", &profile(r#""*""#)));
    files.push(project("profiles/all.json", &profile(r#""*""#)));
    files.push(project("capabilities.json", &settings("all")));
    let r = resolve(&files, 1);
    assert!(!r.allows(None, Selectable::Tool, "write"));
    assert!(!r.allows(Some("all"), Selectable::Tool, "write"));
    assert!(r.allows(Some("all"), Selectable::Tool, "read"));
    assert!(!r.allows(Some("ghost"), Selectable::Tool, "read"));

    let dangling = global("capabilities.json", &settings("ghost"));
    let r = resolve(&[dangling], 0);
    assert!(!r.allows(None, Selectable::Tool, "read") && has(&r, Code::MissingReference));
}

#[test]
fn profile_exclusions_and_missing_references() {
    let text = r#"{"schemaVersion":1,"description":"p","include":["*","custom__ghost"],
        "exclude":["write*"],"rules":["ghost"],"skills":[]}"#;
    let agent = r#"{"schemaVersion":1,"description":"a","prompt":"do","scopes":["read"],
        "profile":"nope","rules":["nada"]}"#;
    let r = resolve(
        &[
            global("profiles/p.json", text),
            global("agents/a.json", agent),
        ],
        0,
    );
    assert!(!r.allows(Some("p"), Selectable::Tool, "write_file"));
    assert!(!r.allows(Some("p"), Selectable::Skill, "any"));
    let missing: Vec<_> = r
        .diagnostics
        .iter()
        .filter(|d| d.code == Code::MissingReference)
        .collect();
    assert_eq!(missing.len(), 4, "{missing:?}");
    let middle = profile(r#""a*b""#);
    let r = resolve(&[global("profiles/p.json", &middle)], 0);
    assert_eq!(r.profiles[0].state, State::Invalid);
}

#[test]
fn bundles_carry_only_valid_declarative_files_and_match_their_digest() {
    let bundle = |files: Value, extra: Value| {
        let mut b = json!({"schemaVersion":1,"description":"b","version":"1.0.0",
            "license":"MIT","files":files});
        b.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        b
    };
    let check = |b: &Value| {
        let r = resolve(&[global("bundles/b.json", &b.to_string())], 0);
        assert!(
            r.rules.is_empty() && r.servers.is_empty(),
            "nothing is activated"
        );
        r.bundles[0].state
    };
    let rule = json!([{"path": "rules/a.md", "content": "x"}]);
    let mut good = bundle(rule.clone(), json!({}));
    assert_eq!(check(&good), State::Effective);
    good["digest"] = json!(sha256_digest(canonical_json(&good).as_bytes()));
    assert_eq!(check(&good), State::Effective);
    good["description"] = json!("tampered");
    assert_eq!(check(&good), State::Invalid);

    for path in [
        "../rules/a.md",
        "rules/../a.md",
        "rules/a.sh",
        "mcp.json",
        "bundles/b.json",
        "hooks/a.json",
        "/rules/a.md",
    ] {
        let b = bundle(json!([{"path": path, "content": "x"}]), json!({}));
        assert_eq!(check(&b), State::Invalid, "{path}");
    }
    let twice = json!([rule[0], rule[0]]);
    assert_eq!(check(&bundle(twice, json!({}))), State::Invalid);
    let broken = json!([{"path": "tools/t.json", "content": "{}"}]);
    assert_eq!(check(&bundle(broken, json!({}))), State::Invalid);
    let hooks = bundle(rule.clone(), json!({"hooks": {"postInstall": "sh x"}}));
    assert_eq!(check(&hooks), State::Invalid);
    let leaky = json!({"servers": {"s": {"transport":"stdio","command":"x","env":{"TOKEN":"v"}}}});
    assert_eq!(check(&bundle(rule, leaky)), State::Invalid);
}
