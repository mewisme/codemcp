//! What the declarative output filters keep: every built-in definition, and the tools whose output has a shape of its own.
#![allow(missing_docs)]

use std::{fs, path::Path};

use codemcp_shell_engine::minimizer::{
    MinimizerConfig, MinimizerOptions, MinimizerOutput, apply,
    detect::detect,
    engine,
    pipeline::{CompiledPipeline, PipelineRegistry, parse_file},
};

fn condense(command: &str, output: &str, exit: i32) -> MinimizerOutput {
    let config = MinimizerConfig::from_options(&MinimizerOptions {
        enabled: Some(true),
        ..Default::default()
    });
    apply(command, output, exit, &config)
}

/// Every built-in definition, in the order the engine tries them.
fn definitions() -> Vec<CompiledPipeline> {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../shell-engine/src/minimizer/defs");
    let mut all = Vec::new();
    for entry in fs::read_dir(dir).expect("definitions") {
        let path = entry.expect("entry").path();
        let text = fs::read_to_string(&path).expect("definition");
        all.extend(parse_file(&text, &path.to_string_lossy()).expect("valid").0);
    }
    all.sort_by(|a, b| a.name.cmp(&b.name));
    all
}

fn definition(name: &str) -> CompiledPipeline {
    definitions()
        .into_iter()
        .find(|d| d.name == name)
        .unwrap_or_else(|| panic!("no definition {name}"))
}

fn filler(n: usize, line: &str) -> String {
    (0..n).map(|i| format!("{line} {i}\n")).collect()
}

/// The line of `text` that contains `needle`.
#[track_caller]
fn position(text: &str, needle: &str) -> usize {
    text.lines()
        .position(|line| line.contains(needle))
        .unwrap_or_else(|| panic!("{needle:?} is missing from:\n{text}"))
}

#[test]
fn the_examples_in_the_definitions_hold() {
    let outcomes = engine::verify_builtin_filters();
    assert!(outcomes.len() > 100);
    for t in outcomes {
        assert!(
            t.passed,
            "{} / {}: {:?} is not {:?}",
            t.filter_name, t.test_name, t.actual, t.expected
        );
    }
}

/// For every definition: a command it is for, a line of output, and the line that says why the
/// command failed.
const FAILED_RUNS: &[(&str, &str, &str, &str)] = &[
    (
        "ansible",
        "ansible-playbook site.yml",
        "changed: [web] => (item=package)",
        "fatal: [web02]: UNREACHABLE! => {\"msg\": \"Failed to connect to the host\"}",
    ),
    (
        "apt",
        "apt-get install gone",
        "The following package was kept back: lib",
        "E: Unable to locate package gone",
    ),
    (
        "biome",
        "biome ci src",
        "formatted output row",
        "Some errors were emitted while running checks.",
    ),
    (
        "brew-install",
        "brew install gone",
        "==> Caveats of formula",
        "Error: No available formula with the name \"gone\".",
    ),
    (
        "composer-install",
        "composer install",
        "  - Locking symfony/part",
        "Your requirements could not be resolved to an installable set of packages.",
    ),
    (
        "conda",
        "conda install gone",
        "channel row",
        "PackagesNotFoundError: The following packages are not available from current channels:",
    ),
    (
        "df",
        "df -h",
        "/dev/sda 100G 40G 60G 40% /mnt/disk",
        "df: /mnt/gone: No such file or directory",
    ),
    (
        "du",
        "du -h src",
        "4.0K src/dir",
        "du: cannot read directory 'src/private': Permission denied",
    ),
    (
        "fail2ban",
        "fail2ban-client status sshd",
        "jail row",
        "ERROR   Failed to access socket path: /var/run/fail2ban/fail2ban.sock",
    ),
    (
        "gcc",
        "gcc -c main.c",
        "note: candidate function",
        "main.c:3:10: fatal error: gone.h: No such file or directory",
    ),
    (
        "gcloud",
        "gcloud run deploy web",
        "step of the deployment",
        "ERROR: (gcloud.run.deploy) PERMISSION_DENIED: the caller does not have permission",
    ),
    (
        "hadolint",
        "hadolint Dockerfile",
        "rule row",
        "hadolint: Dockerfile: openBinaryFile: does not exist (No such file or directory)",
    ),
    (
        "helm",
        "helm list",
        "web default deployed chart",
        "Error: Kubernetes cluster unreachable: dial tcp 10.0.0.1:6443: i/o timeout",
    ),
    (
        "iptables",
        "iptables -L -n",
        "ACCEPT tcp rule",
        "iptables v1.8.7 (nf_tables): Could not fetch rule set generation id: Permission denied",
    ),
    (
        "jira",
        "jira issue list",
        "PROJ story",
        "Error: request failed: 401 Unauthorized",
    ),
    (
        "jj",
        "jj log",
        "commit description",
        "Error: Revision `gone` does not exist",
    ),
    (
        "jq",
        "jq .name rows.json",
        "{\"id\": 1}",
        "jq: error (at rows.json:3): Cannot index number with \"name\"",
    ),
    (
        "just",
        "just test",
        "step of the recipe",
        "error: Recipe `test` failed on line 4 with exit code 1",
    ),
    (
        "liquibase",
        "liquibase update",
        "Running changeset",
        "Unexpected error running Liquibase: Table \"users\" already exists",
    ),
    (
        "make",
        "make all",
        "built object",
        "make: *** No rule to make target 'gone.c', needed by 'gone.o'.  Stop.",
    ),
    (
        "markdownlint",
        "markdownlint docs",
        "rule row",
        "Error: Cannot read config file '.markdownlint.json'",
    ),
    (
        "mise",
        "mise install",
        "plugin row",
        "mise ERROR Failed to install node@99",
    ),
    (
        "mix",
        "mix compile",
        "module row",
        "** (Mix) Could not compile dependency :jason",
    ),
    (
        "npx",
        "npx cowsay hello",
        "says moo",
        "npm error could not determine executable to run",
    ),
    (
        "nx",
        "nx run-many -t build",
        "target output",
        "Cannot find configuration for task web:build",
    ),
    (
        "nx-wrapped",
        "npx nx build",
        "target output",
        "Cannot find configuration for task web:build",
    ),
    (
        "ollama",
        "ollama pull gone",
        "pulling layer",
        "Error: pull model manifest: file does not exist",
    ),
    (
        "ollama-run",
        "ollama run gone hello",
        "answer line",
        "Error: pull model manifest: file does not exist",
    ),
    (
        "oxlint",
        "oxlint src",
        "rule row",
        "Failed to parse configuration file .oxlintrc.json",
    ),
    (
        "ping",
        "ping -c 3 host",
        "64 bytes from 10.0.0.1: icmp_seq=1 ttl=64 time=1 ms",
        "ping: sendmsg: Network is unreachable",
    ),
    (
        "pio",
        "pio run",
        "size row",
        "*** [.pio/build/esp32dev/src/main.o] Error 1",
    ),
    (
        "pre_commit",
        "pre-commit run --all-files",
        "hook output",
        "An unexpected error has occurred: CalledProcessError: command: ('git', 'fetch')",
    ),
    (
        "ps",
        "ps aux",
        "root 1 0.0 /usr/sbin/daemon",
        "error: unsupported option (BSD syntax)",
    ),
    (
        "quarto",
        "quarto render",
        "chunk output",
        "ERROR: Quitting from lines 10-12 [setup] (report.qmd)",
    ),
    (
        "rails-migrate",
        "rails db:migrate",
        "-- add_column(:users)",
        "PG::DuplicateColumn: ERROR:  column \"name\" of relation \"users\" already exists",
    ),
    (
        "rails-routes",
        "rails routes",
        "users GET /users(.:format) users#index",
        "NameError: uninitialized constant UsersController",
    ),
    (
        "rsync",
        "rsync -a src/ host:dst/",
        "src/file",
        "rsync error: some files could not be transferred (code 23)",
    ),
    (
        "rustc",
        "rustc main.rs",
        "note: required by a bound",
        "error[E0425]: cannot find value `x` in this scope",
    ),
    (
        "shellcheck",
        "shellcheck build.sh",
        "rule row",
        "build.sh: build.sh: openBinaryFile: does not exist (No such file or directory)",
    ),
    (
        "shopify-theme",
        "shopify theme push",
        "uploaded asset",
        "Error: theme push failed: 422 Unprocessable Entity",
    ),
    (
        "skopeo",
        "skopeo copy docker://a docker://b",
        "Copying blob",
        "FATA[0000] Error parsing image name \"docker://a\": denied",
    ),
    (
        "sops",
        "sops -d secrets.yaml",
        "key: value",
        "Failed to get the data key required to decrypt the SOPS file.",
    ),
    (
        "spring-boot",
        "spring-boot run",
        "INFO application log",
        "APPLICATION FAILED TO START",
    ),
    (
        "ssh",
        "ssh host ./deploy.sh",
        "remote output",
        "ssh: connect to host host port 22: Connection refused",
    ),
    (
        "stat",
        "stat a.txt gone.txt",
        "  File: a.txt",
        "stat: cannot statx 'gone.txt': No such file or directory",
    ),
    (
        "swift-build",
        "swift build",
        "note: candidate",
        "error: no such module 'Vapor'",
    ),
    (
        "systemctl",
        "systemctl restart app",
        "journal row",
        "Job for app.service failed because the control process exited with error code.",
    ),
    (
        "task",
        "task build",
        "step output",
        "task: Failed to run task \"build\": exit status 2",
    ),
    (
        "terraform_init",
        "tofu init",
        "- Installed provider",
        "Error: Failed to query available provider packages",
    ),
    (
        "terraform_plan",
        "terraform plan",
        "      + tag",
        "Error: Reference to undeclared resource: a cycle was not found",
    ),
    (
        "trunk",
        "trunk build",
        "asset row",
        "error: could not compile `web` (bin \"web\") due to 1 previous error",
    ),
    (
        "turbo",
        "turbo run build",
        "web:build: output",
        "ERROR  run failed: command exited (1)",
    ),
    (
        "ty",
        "ty check",
        "info: rule row",
        "error[unresolved-import]: Cannot resolve imported module `gone`",
    ),
    (
        "uv-sync",
        "uv sync",
        "package row",
        "error: Failed to fetch: `https://pypi.org/simple/gone/`",
    ),
    (
        "xcodebuild",
        "xcodebuild build",
        "note: using target",
        "error: Build input file cannot be found: 'App/Gone.swift'",
    ),
    (
        "yadm",
        "yadm pull",
        "remote row",
        "error: cannot pull with rebase: You have unstaged changes.",
    ),
    (
        "yamllint",
        "yamllint config",
        "rule row",
        "yamllint: invalid config: no such rule: \"gone\"",
    ),
];

#[test]
fn every_definition_is_chosen_for_its_command() {
    let registry = PipelineRegistry {
        pipelines: definitions(),
        tests: Vec::new(),
    };
    let mut chosen = Vec::new();
    for (name, command, ..) in FAILED_RUNS {
        let identity = detect(command).expect("a command");
        let found = registry
            .find(&identity.program, identity.subcommand.as_deref())
            .map(|d| d.name.as_str());
        assert_eq!(found, Some(*name), "{command}");
        chosen.push(*name);
    }
    for d in &registry.pipelines {
        assert!(
            chosen.contains(&d.name.as_str()),
            "{} has no sample in FAILED_RUNS",
            d.name
        );
    }
}

#[test]
fn a_long_failed_run_keeps_its_cause_in_every_definition() {
    for (name, command, line, cause) in FAILED_RUNS {
        // Above every line cap and above the size some definitions leave whole.
        let noise = |from: usize| -> String {
            (from..from + 200)
                .map(|i| format!("{line} {i:060}\n"))
                .collect()
        };
        let output = format!("{}{cause}\n{}", noise(0), noise(200));
        let r = condense(command, &output, 1);
        assert!(r.text.contains(cause), "{name}: {}", r.text);
        if definition(name).caps_lines(1, output.len()) {
            assert!(r.changed, "{name}: not shortened");
            assert!(r.text.lines().count() <= 170, "{name}: {}", r.text);
        }
    }
}

#[test]
fn a_dropped_ssh_session_says_why_it_ended() {
    let banner = filler(40, "Last login: Mon Nov 13 09:00:00 2023 from host");
    let dropped = "Connection to build-host closed by remote host.\n";
    let r = condense(
        "ssh build-host ./deploy.sh",
        &format!("{banner}{dropped}"),
        255,
    );
    assert!(r.text.contains(dropped), "{}", r.text);

    // Nothing but lines the filter drops: the output comes back as it was.
    let blank = format!("{banner}Connection to build-host closed.\n");
    let r = condense("ssh build-host ./deploy.sh", &blank, 255);
    assert_eq!(r.text, blank);
    assert!(!r.changed);

    let debug = filler(40, "debug1: Offering public key: /home/dev/.ssh/id number");
    for exit in [0, 255] {
        let r = condense("ssh -v build-host true", &format!("{banner}{debug}"), exit);
        assert!(r.text.contains("id number 17\n"), "{exit}: {}", r.text);
    }
}

#[test]
fn a_successful_run_keeps_the_lines_that_were_asked_for() {
    let rows = filler(60, "  × eslint(no-console): Unexpected console statement");
    let r = condense(
        "oxlint src",
        &format!("{rows}Found 60 warnings and 0 errors.\nFinished in 12ms on 9 files.\n"),
        0,
    );
    assert!(r.text.contains("Found 60 warnings"), "{}", r.text);
    assert!(!r.text.contains("Finished in"), "{}", r.text);

    let stat: String = (0..12)
        .map(|i| {
            format!(
                "  File: f{i}\n  Size: 12\nDevice: 801h/2049d\tInode: 77{i}  Links: 1\nAccess: (0644/-rw-r--r--)\nModify: 2026-03-10\n Birth: 2026-03-0{}\n",
                i % 9 + 1
            )
        })
        .collect();
    assert_eq!(condense("stat *", &stat, 0).text, stat);

    let apt = format!(
        "{}Package python is not available, but is referred to by another package.\n",
        filler(60, "Unpacking lib")
    );
    let r = condense("apt-get install python", &apt, 0);
    assert!(r.text.contains("Package python is not"), "{}", r.text);
}

#[test]
fn a_capped_failure_keeps_its_last_line_in_every_definition() {
    let output = format!("{}error: the decisive line\n", filler(200, "ordinary line"));
    let mut checked = 0;
    for d in definitions() {
        if d.max_lines.is_none() || d.skipped_by_exit(1) {
            continue;
        }
        let text = d.apply(&output, 1);
        assert!(
            text.contains("error: the decisive line"),
            "{}: {text}",
            d.name
        );
        assert!(text.contains("ln elided…]"), "{}: {text}", d.name);
        assert!(
            text.contains("ordinary line 0\n") || d.tail_lines.is_some(),
            "{}: {text}",
            d.name
        );
        checked += 1;
    }
    assert!(checked > 40, "{checked}");
}

#[test]
fn a_failed_run_is_never_called_ok() {
    // Output each definition's short circuit recognises.
    let recognised = [
        (
            "brew-install",
            "Warning: foo 1.0 is already installed and up-to-date.",
        ),
        ("composer-install", "Nothing to install, update or remove"),
        ("rsync", "total size is 98,765  speedup is 77.31"),
        ("swift-build", "Build complete! (1.23s)"),
        ("ty", "All checks passed!"),
        ("uv-sync", "Audited 42 packages in 0.05ms"),
        ("yadm", "nothing to commit, working tree clean"),
    ];
    for d in definitions() {
        // A blank result says "ok" only for a run that succeeded.
        if d.on_empty.is_some() && !d.skipped_by_exit(1) {
            assert_eq!(d.apply("\n", 1).trim(), "", "{}", d.name);
        }
        if d.match_output.is_empty() {
            continue;
        }
        let (_, line) = recognised
            .iter()
            .find(|(name, _)| *name == d.name)
            .unwrap_or_else(|| panic!("no sample for {}", d.name));
        assert!(!d.apply(line, 0).contains(line), "{}: stale sample", d.name);
        // No word the `unless` patterns look for.
        let failed = format!("{line}\nbar: no such formula\n");
        assert!(
            d.skipped_by_exit(1) || d.apply(&failed, 1).contains("bar: no such formula"),
            "{}",
            d.name
        );
    }
}

#[test]
fn a_package_manager_that_fails_after_a_no_op_shows_the_error() {
    let noise = filler(40, "==> Downloading https://example.com/bottles/part");
    let brew = format!(
        "{noise}Warning: foo 1.0 is already installed and up-to-date.\nError: No available formula with the name \"bar\".\n"
    );
    // The exit status alone does not decide: a zero exit with an error line is not "ok" either.
    for exit in [1, 0] {
        let r = condense("brew install foo bar", &brew, exit);
        assert!(r.text.contains("No available formula"), "{}", r.text);
        assert!(!r.text.starts_with("ok"), "{}", r.text);
    }
    let composer = format!(
        "{}Nothing to install, update or remove\nPHP Fatal: script post-install-cmd failed\n",
        filler(40, "  - Downloading symfony/part")
    );
    for exit in [1, 0] {
        let r = condense("composer install", &composer, exit);
        assert!(r.text.contains("post-install-cmd"), "{}", r.text);
    }
}

#[test]
fn a_failed_rails_migration_keeps_its_cause() {
    let trace = filler(40, "/usr/lib/ruby/gems/activerecord/lib/migration.rb:");
    let duplicate = format!(
        "== 20240115123456 AddName: migrating ====\n-- add_column(:users, :name, :string)\nbin/rails aborted!\nPG::DuplicateColumn: ERROR:  column \"name\" of relation \"users\" already exists\n{trace}"
    );
    let r = condense("rails db:migrate", &duplicate, 1);
    assert!(r.text.contains("PG::DuplicateColumn"), "{}", r.text);
    assert!(r.text.contains("add_column(:users, :name"), "{}", r.text);

    let gem = format!(
        "Could not find pg-1.5.4 in locally installed gems\nRun `bundle install` to install missing gems.\n{trace}"
    );
    for command in ["rails db:migrate", "rake db:rollback"] {
        let r = condense(command, &gem, 7);
        assert!(r.text.contains("Could not find pg-1.5.4"), "{}", r.text);
        assert!(!r.text.contains("no pending migrations"), "{}", r.text);
    }
}

#[test]
fn make_keeps_the_error_of_a_sub_make() {
    let cause = "make[2]: *** No rule to make target 'src/gone.c', needed by 'gone.o'.  Stop.";
    let entering: String = (0..15)
        .map(|i| {
            format!(
                "make[2]: Entering directory '/work/part{i}'\nmake[2]: Nothing to be done for 'all'.\nmake[2]: 'lib{i}.a' is up to date.\nmake[2]: Leaving directory '/work/part{i}'\n"
            )
        })
        .collect();
    let output = format!(
        "{entering}{cause}\nmake[1]: *** [Makefile:83: all] Error 2\nmake: *** [Makefile:91: all] Error 2\n"
    );
    // The definition itself keeps it, without the guard behind it.
    assert_eq!(
        definition("make").apply(&output, 2),
        format!(
            "{cause}\nmake[1]: *** [Makefile:83: all] Error 2\nmake: *** [Makefile:91: all] Error 2\n"
        )
    );
    let r = condense("make", &output, 2);
    assert_eq!(r.text.matches("No rule to make target").count(), 1);
}

#[test]
fn systemctl_status_keeps_the_journal_of_a_unit() {
    let output = format!(
        "× app.service - The application\n     Loaded: loaded (/etc/systemd/system/app.service; enabled)\n     Active: failed (Result: exit-code) since Mon 2024-01-15 10:30:00 UTC\n   Main PID: 1234 (code=exited, status=1/FAILURE)\n\n{}Jan 15 10:30:00 host app[1234]: configuration key db.url is absent\n",
        filler(
            18,
            "Jan 15 10:29:59 host app[1234]: starting the application, step"
        )
    );
    let text = definition("systemctl").apply(&output, 3).into_owned();
    assert!(text.contains("db.url is absent"), "{text}");
    // A run that exits 0 is not covered by the failure guard.
    for exit in [0, 3] {
        let r = condense("systemctl status app -n 20", &output, exit);
        assert!(r.text.contains("db.url is absent"), "{}", r.text);
        assert!(r.text.contains("step 7\n"), "{}", r.text);
    }
}

#[test]
fn a_plan_survives_a_long_refresh() {
    let refresh: String = (0..100)
        .map(|i| {
            format!(
                "data.aws_ami.a{i}: Reading...\ndata.aws_ami.a{i}: Still reading... [10s elapsed]\ndata.aws_ami.a{i}: Read complete after 1s [id=ami-{i}]\nmodule.net[\"zone {i}\"].aws_subnet.main: Refreshing state... [id=subnet-{i}]\n"
            )
        })
        .collect();
    let plan = "Terraform will perform the following actions:\n  # aws_db_instance.main will be destroyed\n  - resource \"aws_db_instance\" \"main\" {\n      - note = \"x: Refreshing state... y\" -> null\n    }\nPlan: 0 to add, 0 to change, 1 to destroy.\n";
    let output = format!("{refresh}{plan}");
    for command in [
        "terraform plan",
        "terraform apply",
        "tofu plan",
        "tofu destroy",
    ] {
        assert_eq!(condense(command, &output, 0).text, plan, "{command}");
    }

    let long = format!(
        "{output}{}Plan: 1 to add, 0 to change, 1 to destroy.\n",
        filler(200, "      + tag")
    );
    let r = condense("terraform plan", &long, 0);
    assert!(r.text.contains("will be destroyed"), "{}", r.text);
    assert!(r.text.contains("Plan: 1 to add"), "{}", r.text);
}

#[test]
fn firewall_rules_stay_under_their_chain() {
    let chain = |name: &str, rules: usize| {
        format!(
            "Chain {name} (1 references)\ntarget     prot opt source               destination\n{}\n",
            (0..rules)
                .map(|i| format!(
                    "ACCEPT     tcp  --  0.0.0.0/0            172.17.0.{i}  /* {name} rule {i} */\n"
                ))
                .collect::<String>()
        )
    };
    let small = format!(
        "{}{}{}",
        chain("OUTPUT", 5),
        chain("DOCKER", 5),
        chain("BR-1a2b", 5)
    );
    let r = condense("iptables -L -n", &small, 0);
    for name in ["DOCKER", "BR-1a2b"] {
        let header = position(&r.text, &format!("Chain {name} "));
        assert_eq!(
            position(&r.text, &format!("{name} rule 0")),
            header + 2,
            "{}",
            r.text
        );
    }

    // The rules after the cut belong to a chain whose header was cut.
    let large = format!(
        "{}{}{}",
        chain("OUTPUT", 45),
        chain("DOCKER", 5),
        chain("DOCKER-USER", 60)
    );
    let r = condense("iptables -L -n", &large, 0);
    let marker = position(&r.text, "ln elided…]");
    assert_eq!(
        position(&r.text, "Chain DOCKER-USER "),
        marker + 1,
        "{}",
        r.text
    );
    assert_eq!(
        position(&r.text, "DOCKER-USER rule 40 "),
        marker + 2,
        "{}",
        r.text
    );
}

#[test]
fn ansible_values_stay_with_their_host_and_task() {
    let mut output = String::from("PLAY [all] *****\n\nTASK [Gathering Facts] *****\n");
    for i in 0..30 {
        output.push_str(&format!("ok: [web{i}]\nskipping: [db{i}]\n"));
    }
    output.push_str("\nTASK [show version] *****\n");
    for i in 0..4 {
        output.push_str(&format!(
            "ok: [web{i}] => {{\n    \"msg\": \"version 1.{i}\"\n}}\n"
        ));
    }
    let text = definition("ansible").apply(&output, 0).into_owned();
    for i in 0..4 {
        let host = position(&text, &format!("ok: [web{i}] =>"));
        assert_eq!(
            position(&text, &format!("version 1.{i}")),
            host + 1,
            "{text}"
        );
    }
    assert!(!text.contains("web17"), "{text}");

    // A cut keeps the task its last hosts belong to.
    let mut long = String::new();
    for task in ["install packages", "start service"] {
        long.push_str(&format!("TASK [{task}] *****\n"));
        long.push_str(&filler(70, &format!("changed: [host] for {task}")));
    }
    long.push_str("fatal: [web9]: FAILED! => {\"msg\": \"port in use\"}\n");
    let r = condense("ansible-playbook site.yml", &long, 2);
    assert!(
        position(&r.text, "TASK [start service]") < position(&r.text, "fatal: [web9]"),
        "{}",
        r.text
    );

    // A failure while gathering facts is not one of the task before it.
    let facts = format!(
        "TASK [deploy] *****\n{}TASK [Gathering Facts] *****\nfatal: [web1]: UNREACHABLE! => {{}}\n",
        filler(
            40,
            "ok: [some-host-with-a-long-name-number]\nchanged: [web]"
        )
    );
    let r = condense("ansible-playbook site.yml", &facts, 4);
    assert_eq!(
        position(&r.text, "fatal: [web1]"),
        position(&r.text, "TASK [Gathering Facts]") + 1,
        "{}",
        r.text
    );
}

#[test]
fn helm_names_the_repository_that_failed() {
    let output = format!(
        "Hang tight while we grab the latest from your chart repositories...\n{}...Unable to get an update from the \"internal\" chart repository (https://charts.example.com):\n\tfailed to fetch https://charts.example.com/index.yaml : 403 Forbidden\nUpdate Complete. Happy Helming!\n",
        filler(
            40,
            "...Successfully got an update from the \"public\" chart repository"
        )
    );
    let text = definition("helm").apply(&output, 0).into_owned();
    assert_eq!(
        position(&text, "403 Forbidden"),
        position(&text, "\"internal\"") + 1
    );
    let r = condense("helm repo update", &output, 0);
    assert!(r.text.contains("\"internal\""), "{}", r.text);
}

#[test]
fn a_failed_rustc_keeps_notes_and_labels() {
    let objects = (0..60)
        .map(|i| format!("\"/work/target/main.{i}.rcgu.o\" "))
        .collect::<String>();
    let link = format!(
        "error: linking with `cc` failed: exit status: 1\n  |\n  = note:  \"cc\" \"-m64\" {objects}\n  = note: /usr/bin/ld: main.o: in function `main':\n          main.rs:(.text+0x5): undefined reference to `missing_symbol'\n          collect2: error: ld returned 1 exit status\n\nerror: aborting due to 1 previous error\n"
    );
    let r = condense("rustc main.rs", &link, 1);
    assert!(
        r.text.contains("undefined reference to `missing_symbol'"),
        "{}",
        r.text
    );
    assert!(r.text.contains("in function `main'"), "{}", r.text);

    let types = format!(
        "{}error[E0308]: mismatched types\n --> src/main.rs:2:18\n  |\n2 |     let x: u32 = \"a\";\n  |            ---   ^^^ expected `u32`, found `&str`\n  |            |\n  |            expected due to this\n",
        filler(40, "warning: unused variable: `value`")
    );
    let r = condense("rustc main.rs", &types, 1);
    assert!(
        r.text.contains("expected `u32`, found `&str`"),
        "{}",
        r.text
    );
}
