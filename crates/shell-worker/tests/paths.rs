//! What a path operand of an embedded utility names: `.` and `..` in every spelling, nothing at
//! all for an empty one, and the trees `find -prune` protects from `-delete`.
#![allow(missing_docs)]

mod common;

use std::collections::BTreeMap;
use std::path::Path;

use common::{Dir, Out, run};
use serde_json::json;

/// Every entry below `dir` with its contents; `None` for a directory. Empty when `dir` is gone.
fn tree(dir: &Path) -> BTreeMap<String, Option<Vec<u8>>> {
    fn add(dir: &Path, prefix: &str, out: &mut BTreeMap<String, Option<Vec<u8>>>) {
        for entry in std::fs::read_dir(dir).into_iter().flatten() {
            let entry = entry.unwrap();
            let name = format!("{prefix}{}", entry.file_name().display());
            if entry.file_type().unwrap().is_dir() {
                add(&entry.path(), &format!("{name}/"), out);
                out.insert(name, None);
            } else {
                out.insert(name, std::fs::read(entry.path()).ok());
            }
        }
    }
    let mut out = BTreeMap::new();
    add(dir, "", &mut out);
    out
}

/// Runs each script in its own copy of `setup`'s tree and collects what `problem` finds wrong.
fn check_all(
    scripts: &[&str],
    setup: impl Fn(&Dir),
    problem: impl Fn(&str, &Dir, &Out, bool) -> Option<String>,
) {
    let mut problems = Vec::new();
    for script in scripts {
        let dir = Dir::new();
        setup(&dir);
        let before = tree(dir.path());
        let out = dir.sh(script);
        let unchanged = before == tree(dir.path());
        if let Some(problem) = problem(script, &dir, &out, unchanged) {
            problems.push(format!("{script}: {problem}: {out:?}"));
        }
    }
    assert!(problems.is_empty(), "\n{}", problems.join("\n"));
}

/// The command failed with a message and changed nothing.
fn refused(_: &str, _: &Dir, out: &Out, unchanged: bool) -> Option<String> {
    if !unchanged {
        Some("changed the tree".into())
    } else if out.code.is_none_or(|code| code == 0) {
        Some("did not fail".into())
    } else if out.stderr.is_empty() {
        Some("said nothing".into())
    } else if out.stderr.contains("command not found") {
        Some("is not a command here".into())
    } else if out.stderr.contains(r"\\.\") || out.stderr.contains("/dev/fd") {
        Some("names an internal path".into())
    } else {
        None
    }
}

fn nested(dir: &Dir) {
    dir.write("w/file", "keep");
    dir.write("w/sub/inner", "keep");
    dir.write("w/sub/deep/leaf", "keep");
}

// AUD-0003

/// The directories below stay inside the test's own: `w` is the working directory of each script,
/// so `..` is the fresh directory itself.
#[test]
fn rm_refuses_dot_and_dot_dot_however_spelled() {
    let temp = std::env::temp_dir();
    // Drive-relative operands count from the shell's working directory only on its own drive.
    let drive = temp.to_str().unwrap().get(..2).unwrap();
    let relative = ["", ".", "./", "sub/.", r"sub\.."].map(|rest| format!("{drive}{rest}"));
    let mut operands = vec![
        ".",
        "..",
        "./",
        "../",
        ".//",
        "..///",
        "./.",
        "././",
        "./..",
        "sub/.",
        "sub/./",
        "sub/..",
        "sub/../",
        "sub/..//",
        "./sub/..",
        "sub//..",
        "sub/deep/../..",
        "sub/deep/../../",
    ];
    if cfg!(windows) {
        operands.extend([
            r".\",
            r"..\",
            r".\\",
            r"..\\\",
            r".\.",
            r"sub\.",
            r"sub\.\",
            r"sub\..",
            r"sub\..\",
            r"sub/..\",
            r"sub\../",
            r"sub\/..",
            r".\/",
            r"./\",
            r"sub/deep\..\..",
        ]);
        if drive.ends_with(':') {
            operands.extend(relative.iter().map(String::as_str));
        }
    }
    let scripts: Vec<String> = operands
        .iter()
        .flat_map(|operand| {
            ["-rf", "-r", "-d", "-rfv"].map(|flags| format!("cd w && rm {flags} '{operand}'"))
        })
        .collect();
    let scripts: Vec<&str> = scripts.iter().map(String::as_str).collect();
    check_all(&scripts, nested, |script, dir, out, unchanged| {
        refused(script, dir, out, unchanged).or_else(|| {
            (out.code != Some(1) || !out.stderr.contains("refusing to remove"))
                .then(|| "is not the refusal".into())
        })
    });
}

#[test]
fn rm_goes_on_after_a_refused_operand() {
    let dir = Dir::new();
    nested(&dir);
    let out = dir.sh("cd w && rm -rf ./ file ../");
    assert_eq!(out.code, Some(1), "{out:?}");
    assert!(!dir.exists("w/file"));
    assert!(dir.exists("w/sub/deep/leaf"));
}

#[test]
fn rm_still_removes_directories_with_a_trailing_separator() {
    let mut operands = vec![
        "sub/",
        "sub///",
        "./sub/",
        "sub/../sub/",
        ".d/",
        "..d/",
        "d..d//",
    ];
    if cfg!(windows) {
        operands.extend([r"sub\", r"sub/\", r".\sub\\", r"sub\deep/..\..\sub/"]);
    }
    for operand in operands {
        for flags in ["-r", "-rf"] {
            let dir = Dir::new();
            nested(&dir);
            for name in [".d", "..d", "d..d"] {
                dir.write(&format!("w/{name}/x"), "x");
            }
            let before = tree(dir.path()).len();
            let out = dir.sh(&format!("cd w && rm {flags} '{operand}'"));
            assert_eq!((out.code, out.stderr.as_str()), (Some(0), ""), "{operand}");
            assert!(tree(dir.path()).len() < before, "{operand}");
            assert!(dir.exists("w/file"), "{operand}");
        }
    }
}

#[cfg(unix)]
#[test]
fn a_backslash_is_an_ordinary_character_on_unix() {
    let dir = Dir::new();
    for name in [r".\", r"a\.", r"a\.."] {
        dir.write(&format!("w/{name}/x"), "x");
        let out = dir.sh(&format!("cd w && rm -r '{name}'"));
        assert_eq!((out.code, out.stderr.as_str()), (Some(0), ""), "{name}");
        assert!(!dir.exists(&format!("w/{name}")), "{name}");
    }
}

// AUD-0004

fn logs(dir: &Dir) {
    dir.write("keep/a.log", "a");
    dir.write("src/b.log", "b");
    dir.write("src/c.txt", "c");
}

#[test]
fn find_refuses_delete_with_prune_unless_depth_is_given() {
    check_all(
        &[
            "find . -path ./keep -prune -o -name '*.log' -delete",
            "find . -name '*.log' -delete -o -path ./keep -prune",
            r"find . \( -path ./keep -prune \) -o \( -name '*.log' -delete \)",
            r"find . \( \( -path ./keep -prune -o -true \) -name '*.log' \) -delete",
            r"find . ! \( -path ./keep -prune \) -name '*.log' -delete",
            "find . -not -prune -o -delete",
            "find . -path ./keep -prune , -name '*.log' -delete",
            "find . -name '*.log' -delete , -path ./keep -prune",
            "find . -false -prune -o -name '*.log' -delete",
            "find -L . -path ./keep -prune -o -name '*.log' -delete",
            "find -E . -path ./keep -prune -o -regex '.*(log)' -delete",
            "find . -E -path ./keep -prune -o -regex '.*(log)' -delete",
            "find keep src -maxdepth 1 -path keep -prune -o -name '*.log' -delete",
            "printf 'src' | find -files0-from - -name x -prune -o -name '*.log' -delete",
        ],
        logs,
        |script, dir, out, unchanged| {
            refused(script, dir, out, unchanged).or_else(|| {
                (out.code != Some(1) || !out.stdout.is_empty() || !out.stderr.contains("-depth"))
                    .then(|| "is not the refusal".into())
            })
        },
    );
}

#[test]
fn find_with_depth_runs_delete_and_prune() {
    for depth in ["-depth", "-d"] {
        for script in [
            format!("find . {depth} -path ./keep -prune -o -name '*.log' -delete"),
            format!("find . -path ./keep -prune -o -name '*.log' -delete -o {depth}"),
            format!(r"find . \( {depth} \) -path ./keep -prune -o -name '*.log' -delete"),
        ] {
            let dir = Dir::new();
            logs(&dir);
            let out = dir.sh(&script);
            assert_eq!((out.code, out.stderr.as_str()), (Some(0), ""), "{script}");
            // `-prune` does nothing under `-depth`.
            assert!(
                !dir.exists("keep/a.log") && !dir.exists("src/b.log"),
                "{script}"
            );
            assert!(dir.exists("src/c.txt"), "{script}");
        }
    }
}

#[test]
fn find_delete_alone_and_prune_alone_are_unchanged() {
    let dir = Dir::new();
    logs(&dir);
    let out = dir.sh("find . -path ./keep -prune -o -name '*.log' -print");
    assert_eq!(
        (out.stdout.as_str(), out.code),
        ("./src/b.log\n", Some(0)),
        "{out:?}"
    );
    // Words that are arguments of another primary are neither action.
    let out = dir.sh("find . -name -prune -o -name '*.log' -delete");
    assert_eq!((out.code, out.stderr.as_str()), (Some(0), ""));
    assert!(!dir.exists("keep/a.log") && !dir.exists("src/b.log") && dir.exists("src/c.txt"));
    let out = dir.sh("find src -delete");
    assert_eq!((out.code, out.stderr.as_str()), (Some(0), ""));
    assert!(!dir.exists("src") && dir.exists("keep"));
    let out = dir.sh("find . -delete -prune -help");
    assert_eq!((out.code, out.stderr.as_str()), (Some(0), ""));
    assert!(dir.exists("keep"));
}

// AUD-0005

fn files(dir: &Dir) {
    dir.write("a.txt", "a\nb\n");
    dir.write("b.txt", "b\n");
    dir.write("sub/c.txt", "c\n");
}

/// Sources, destinations and path options of every utility compiled in. `date`, `sleep`, `tr` and
/// the others missing here take no path, or none but the ones listed.
#[test]
fn an_empty_operand_names_nothing() {
    let scripts = [
        r#"chmod 644 """#,
        r#"chmod -R 644 """#,
        r#"chmod --reference= a.txt"#,
        r#"chmod --reference=a.txt """#,
        r#"awk -f "" a.txt"#,
        r#"awk 'BEGIN { print "x" > "" }'"#,
        r#"awk 'BEGIN { print "x" >> "" }'"#,
        r#"cat """#,
        r#"cat a.txt """#,
        r#"cmp "" a.txt"#,
        r#"cmp a.txt """#,
        r#"comm "" a.txt"#,
        r#"comm a.txt """#,
        r#"cp "" new"#,
        r#"cp -r "" new"#,
        r#"cp -r "" sub"#,
        r#"cp -f "" b.txt"#,
        r#"cp --remove-destination "" b.txt"#,
        r#"cp -b "" b.txt"#,
        r#"cp -s "" new"#,
        r#"cp -sf "" b.txt"#,
        r#"cp -l "" new"#,
        r#"cp -lf "" b.txt"#,
        r#"cp -a "" new"#,
        r#"cp -u "" b.txt"#,
        r#"cp a.txt """#,
        r#"cp -r sub """#,
        r#"cp -a sub """#,
        r#"cp -b a.txt """#,
        r#"cp -f a.txt """#,
        r#"cp -l a.txt """#,
        r#"cp -s "$PWD/a.txt" """#,
        r#"cp -T a.txt """#,
        r#"cp -rT sub """#,
        r#"cp a.txt b.txt """#,
        r#"cp -t "" a.txt"#,
        r#"cp --target-directory= a.txt"#,
        r#"cp -r -t "" sub"#,
        r#"cp --parents a.txt """#,
        r#"cp -r --parents sub """#,
        r#"cp -r --parents "" sub"#,
        r#"cut -c1 """#,
        r#"date -r """#,
        r#"date -f """#,
        r#"env -C "" true"#,
        r#"env --chdir= true"#,
        r#"env --env0-from= true"#,
        r#"fd . """#,
        r#"fd . sub """#,
        r#"fd --search-path """#,
        r#"fd --base-directory """#,
        r#"fd --base-directory "" . sub"#,
        r#"fd --base-directory sub . """#,
        r#"fd --ignore-file "" ."#,
        r#"find """#,
        r#"find "" -type f -delete"#,
        r#"find "" -delete"#,
        r#"find "" -exec rm -f {} ';'"#,
        r#"unset D; find "$D" -name '*.txt' -delete"#,
        r#"find sub "" -name nothing"#,
        r#"find -files0-from """#,
        r#"find . -maxdepth 0 -newer """#,
        r#"find . -maxdepth 0 -anewer """#,
        r#"find . -maxdepth 0 -newermm """#,
        r#"find . -maxdepth 0 -samefile """#,
        r#"find . -maxdepth 0 -fprint """#,
        r#"find . -maxdepth 0 -fprint0 """#,
        r#"find . -maxdepth 0 -fprintf "" x"#,
        r#"find . -maxdepth 0 -fls """#,
        r#"fold """#,
        r#"grep a """#,
        r#"grep -r a """#,
        r#"grep -f "" a.txt"#,
        r#"grep -r --exclude-from= a ."#,
        r#"head """#,
        r#"head -n1 a.txt """#,
        r#"jq . """#,
        r#"jq -f "" a.txt"#,
        r#"jq -n --slurpfile x "" ."#,
        r#"jq -n --rawfile x "" ."#,
        r#"jq -L "" -n 'include "m"; 1'"#,
        r#"ln "" new"#,
        r#"ln -f "" b.txt"#,
        r#"ln -L -f "" b.txt"#,
        r#"ln -s "" new"#,
        r#"ln -sf "" b.txt"#,
        r#"ln -sr "" new"#,
        r#"ln -srf "" b.txt"#,
        r#"ln -b "" b.txt"#,
        r#"ln -sb "" b.txt"#,
        r#"ln """#,
        r#"ln -s """#,
        r#"ln -sf """#,
        r#"ln "" sub"#,
        r#"ln -s "" sub"#,
        r#"ln a.txt """#,
        r#"ln -s a.txt """#,
        r#"ln -sf a.txt """#,
        r#"ln -sr a.txt """#,
        r#"ln -sT a.txt """#,
        r#"ln -t "" a.txt"#,
        r#"ln -s -t "" a.txt"#,
        r#"ln -s --target-directory= a.txt"#,
        r#"ln a.txt b.txt """#,
        r#"ls """#,
        r#"ls -l """#,
        r#"ls -d """#,
        r#"ls -R """#,
        r#"ls -la --color=always """#,
        r#"ls a.txt """#,
        r#"mkdir """#,
        r#"mkdir -p """#,
        r#"mkdir -m 700 """#,
        r#"mktemp """#,
        r#"mktemp -d """#,
        r#"mktemp -p sub """#,
        r#"mv "" new"#,
        r#"mv -f "" b.txt"#,
        r#"mv -b "" b.txt"#,
        r#"mv "" sub"#,
        r#"mv a.txt """#,
        r#"mv -f a.txt """#,
        r#"mv -b a.txt """#,
        r#"mv -T a.txt """#,
        r#"mv -u a.txt """#,
        r#"mv --strip-trailing-slashes a.txt """#,
        r#"mv sub """#,
        r#"mv -T sub """#,
        r#"mv -t "" a.txt"#,
        r#"mv --target-directory= a.txt"#,
        r#"mv a.txt b.txt """#,
        r#"nl """#,
        r#"paste """#,
        r#"paste a.txt """#,
        r#"rg a """#,
        r#"rg --files """#,
        r#"rg -f "" a.txt"#,
        r#"rg --ignore-file "" a ."#,
        r#"rm """#,
        r#"rm -r """#,
        r#"rm -d """#,
        r#"sed p """#,
        r#"sed -f "" a.txt"#,
        r#"sed -i s/a/x/ """#,
        r#"sed -n 'w ' a.txt"#,
        r#"sort """#,
        r#"sort a.txt """#,
        r#"sort -o "" a.txt"#,
        r#"sort --output= a.txt"#,
        r#"sort -m a.txt """#,
        r#"sort --files0-from="#,
        r#"sort -c """#,
        r#"sort -R --random-source= a.txt"#,
        r#"stat """#,
        r#"stat -c %n """#,
        r#"stat -f """#,
        r#"stat a.txt """#,
        r#"tac """#,
        r#"tail """#,
        r#"tail -n1 a.txt """#,
        r#"tail -c1 """#,
        r#"echo x | tee """#,
        r#"echo x | tee -a """#,
        r#"touch """#,
        r#"touch -h """#,
        r#"touch -r a.txt """#,
        r#"touch -d @0 """#,
        r#"touch -r "" a.txt"#,
        r#"touch --reference= new"#,
        r#"uniq """#,
        r#"uniq a.txt """#,
        r#"wc """#,
        r#"wc a.txt """#,
        r#"wc --files0-from="#,
        r#"xargs -a "" echo"#,
        r#"xargs -0 -a "" echo"#,
        // Names read from a list are operands too.
        r"printf 'a.txt\0\0' | wc --files0-from=-",
        r"printf 'a.txt\0\0' | sort --files0-from=-",
        r"printf 'sub\0\0' | find -files0-from - -name nothing",
        // The shell's own uses.
        r#"echo x > """#,
        r#"echo x >> """#,
        r#"cat < """#,
        r#". """#,
    ];
    check_all(&scripts, files, refused);
}

/// Win32 drops the dots and spaces a path ends in, so these spellings would reach the directory
/// before the last name, which none of them may stand for.
#[cfg(windows)]
#[test]
fn a_name_of_dots_and_spaces_names_nothing_on_windows() {
    let operands = [
        " ",
        "  ",
        ". ",
        ".. ",
        "...",
        " .",
        "./ ",
        "../ ",
        "sub/ ",
        "sub/. ",
        "sub/..  ",
        "sub/...",
        r"sub\ ",
        r"sub\.. ",
        "sub/.. /file",
        "$PWD/ ",
        "$PWD/sub/.. ",
    ];
    let scripts: Vec<String> = operands
        .iter()
        .flat_map(|name| {
            [
                format!(r#"cd w && find "{name}" -type f -delete"#),
                format!(r#"cd w && find "{name}" -delete"#),
                format!(r#"cd w && find "{name}" -type f -exec rm -f {{}} ';'"#),
                format!(r#"cd w && find "{name}" -type f -exec rm -f {{}} +"#),
                format!(r#"cd w && rm "{name}""#),
                format!(r#"cd w && rm -r "{name}""#),
                format!(r#"cd w && rm -d "{name}""#),
                format!(r#"cd w && rm -rf "{name}"; echo done >&2; false"#),
                format!(r#"cd w && mv "{name}" ../moved"#),
                format!(r#"cd w && mv file "{name}""#),
                format!(r#"cd w && mv -f sub/inner "{name}""#),
                format!(r#"cd w && mv -t "{name}" sub/inner"#),
                format!(r#"cd w && cp -r "{name}" ../copy"#),
                format!(r#"cd w && cp -r sub/deep "{name}""#),
                format!(r#"cd w && cp -rT sub "{name}""#),
                format!(r#"cd w && cp -t "{name}" sub/inner"#),
                format!(r#"cd w && ln -f sub/inner "{name}""#),
                format!(r#"cd w && chmod -R a-w "{name}""#),
                format!(r#"cd w && touch "{name}""#),
                format!(r#"cd w && mkdir "{name}""#),
                format!(r#"cd w && echo x | tee "{name}""#),
                format!(r#"cd w && sort -o "{name}" sub/inner"#),
            ]
        })
        .collect();
    let scripts: Vec<&str> = scripts.iter().map(String::as_str).collect();
    check_all(&scripts, nested, |script, dir, out, unchanged| {
        let file = dir.path().join("w/file");
        if file
            .metadata()
            .is_ok_and(|file| file.permissions().readonly())
        {
            return Some("changed permissions".into());
        }
        refused(script, dir, out, unchanged)
    });
    // An empty directory is what `rm -d` could have removed through such a name.
    let dir = Dir::new();
    std::fs::create_dir(dir.path().join("empty")).unwrap();
    let out = dir.sh(r#"rm -d "empty/ " "empty/..." "empty/. ""#);
    assert_eq!(out.code, Some(1), "{out:?}");
    assert!(dir.exists("empty"));
}

/// A separator keeps the name literal: such a directory can exist, and only it is acted on.
#[cfg(windows)]
#[test]
fn a_literal_name_of_spaces_is_not_its_parent_on_windows() {
    for script in [
        r#"find " /" -delete"#,
        r#"find " /" -type f -exec rm -f {} ';'"#,
        r#"find . -name " " -exec rm -rf {} ';'"#,
        r#"rm -rf " /""#,
        r#"rm -r " //""#,
        r#"rm -d " /""#,
        r#"mv " /" ../moved"#,
        r#"mv --strip-trailing-slashes " /" ../moved"#,
        r#"cp -r " /" ../copy"#,
        r#"cp -rT sub/deep " /""#,
        r#"chmod -R a-w " /""#,
        r#"mv -t " /" sub/deep/leaf"#,
        "rm -rf sub",
    ] {
        let dir = Dir::new();
        nested(&dir);
        for name in ["w/ /", "w/sub/deep/ /"] {
            std::fs::create_dir(dir.path().join(name)).unwrap();
            std::fs::write(dir.path().join(format!("{name}x")), "x").unwrap();
        }
        let out = dir.sh(&format!("cd w && {script}"));
        let file = dir.path().join("w/file");
        assert_eq!(std::fs::read(&file).unwrap(), b"keep", "{script}: {out:?}");
        assert!(
            !file.metadata().unwrap().permissions().readonly(),
            "{script}: {out:?}"
        );
        assert!(
            script == "rm -rf sub" || dir.exists("w/sub/inner"),
            "{script}: {out:?}"
        );
    }
}

/// `ln` found the missing source only after it had removed or renamed the destination.
#[test]
fn ln_keeps_the_destination_when_the_source_is_missing() {
    check_all(
        &[
            "ln -f missing b.txt",
            "ln -b missing b.txt",
            "ln -f missing sub/c.txt",
        ],
        files,
        refused,
    );
}

#[test]
fn an_empty_operand_that_gnu_accepts_still_works() {
    check_all(
        &[
            r#"rm -f """#,
            r#"rm -rf """#,
            r#"touch -c """#,
            r#"awk 1 "" < /dev/null"#,
            r#"[ "$(awk 'BEGIN { print (getline line < "") }')" = -1 ]"#,
            r#"[ "$(basename "")" = "" ]"#,
            r#"[ "$(dirname "")" = . ]"#,
            r#"[ "$(sort -T "" a.txt)" = "$(cat a.txt)" ]"#,
            r#"[ "$(grep -c "" a.txt)" = 2 ]"#,
            r#"[ "$(rg -c "" a.txt)" = 2 ]"#,
            r#"[ "$(fd "" sub)" ]"#,
            r#"[ ! -e "" ] && [ ! -d "" ] && [ ! -f "" ] && ! test -r """#,
            r#"[ "$(jq -L "" -n 1)" = 1 ]"#,
        ],
        files,
        |_, _, out, unchanged| {
            if !unchanged {
                Some("changed the tree".into())
            } else if out.code != Some(0) || !out.stderr.is_empty() {
                Some("failed".into())
            } else {
                None
            }
        },
    );
}

#[test]
fn an_empty_backup_suffix_is_the_default_one() {
    for script in [
        "cp --suffix= -b a.txt b.txt",
        "mv --suffix= -b a.txt b.txt",
        "ln --suffix= -bf a.txt b.txt",
    ] {
        let dir = Dir::new();
        files(&dir);
        let out = dir.sh(script);
        assert_eq!((out.code, out.stderr.as_str()), (Some(0), ""), "{script}");
        assert_eq!(dir.read("b.txt~"), b"b\n", "{script}");
    }
}

#[test]
fn mktemp_with_an_empty_directory_uses_the_temporary_one() {
    let dir = Dir::new();
    files(&dir);
    let env = json!({ "TMPDIR": dir.path().join("sub").to_str() });
    let count = || std::fs::read_dir(dir.path().join("sub")).unwrap().count();
    for (made, script) in [
        r#"mktemp -p """#,
        "mktemp --tmpdir=",
        r#"mktemp -d -p "" xXXX"#,
    ]
    .iter()
    .enumerate()
    {
        let out = run(dir.path(), script, env.clone(), 20_000);
        assert_eq!((out.code, out.stderr.as_str()), (Some(0), ""), "{script}");
        assert_eq!(count(), made + 2, "{script}");
    }
    let out = dir.sh(r#"p=$(TMPDIR= mktemp -u -t a.XXXX) && [ "$(dirname "$p")" != . ]"#);
    assert_eq!((out.code, out.stderr.as_str()), (Some(0), ""));
    // A template without a directory part still means the working directory.
    let out = dir.sh("mktemp here.XXXX");
    assert_eq!((out.code, out.stderr.as_str()), (Some(0), ""));
    assert!(
        out.stdout.starts_with("here.") && dir.exists(out.stdout.trim()),
        "{out:?}"
    );
}

#[test]
fn cd_to_an_empty_name_stays_where_it_is() {
    let dir = Dir::new();
    files(&dir);
    let out = dir.sh(r#"cd sub; cd ""; ls"#);
    assert_eq!(out.stdout, "c.txt\n", "{out:?}");
}

/// The working directory reached without an operand, or as the parent of a bare name.
#[test]
fn the_working_directory_is_still_found_without_an_operand() {
    let dir = Dir::new();
    files(&dir);
    for (script, want) in [
        ("ls", "a.txt\nb.txt\nsub\n"),
        ("find -name b.txt", "./b.txt\n"),
        ("fd b.txt", "b.txt\n"),
        ("rg -l b --sort path", "a.txt\nb.txt\n"),
        ("grep -rh c", "c\n"),
        (
            "cd sub && cp ../a.txt . && ls && rm a.txt",
            "a.txt\nc.txt\n",
        ),
        (
            "mkdir d && mkdir -p e/f && rm -r d e; ls",
            "a.txt\nb.txt\nsub\n",
        ),
        ("sed -i s/b/B/ b.txt && cat b.txt", "B\n"),
        ("cp --parents sub/c.txt sub && cat sub/sub/c.txt", "c\n"),
        (
            "cp a.txt new && mv new new2 && ln new2 new3 && rm new2 new3; ls",
            "a.txt\nb.txt\nsub\n",
        ),
    ] {
        let out = dir.sh(script);
        let stdout = out.stdout.replace("\r\n", "\n").replace('\\', "/");
        assert_eq!(
            (stdout.as_str(), out.code),
            (want, Some(0)),
            "{script}: {out:?}"
        );
    }
}

/// An empty `PATH` entry is the working directory, unlike an empty operand.
#[test]
fn which_searches_the_working_directory_for_an_empty_path_entry() {
    let dir = Dir::new();
    dir.write("tool.exe", "x");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let path = dir.path().join("tool.exe");
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let sep = if cfg!(windows) { ";" } else { ":" };
    let env = json!({ "PATH": format!("{sep}{}", dir.path().join("none").display()) });
    let out = run(dir.path(), "which tool.exe", env.clone(), 20_000);
    assert_eq!(out.code, Some(0), "{out:?}");
    assert_eq!(Path::new(out.stdout.trim()), dir.path().join("tool.exe"));
    let out = run(dir.path(), r#"which """#, env, 20_000);
    assert_eq!(out.code, Some(1), "{out:?}");
}

/// `ln -sr` of a bare link name resolved its parent, the empty path.
#[test]
fn a_relative_link_with_a_bare_name_is_still_relative() {
    let dir = Dir::new();
    files(&dir);
    let out = dir.sh("cd sub && ln -sr ../a.txt link");
    if out.stderr.contains("os error 1314") || out.stderr.contains("privilege") {
        return; // Windows without the right to create symbolic links.
    }
    assert_eq!((out.code, out.stderr.as_str()), (Some(0), ""));
    let text = std::fs::read_link(dir.path().join("sub/link")).unwrap();
    assert_eq!(text, Path::new("..").join("a.txt"));
}
