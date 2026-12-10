//! The unified text is checked by the tool that consumes it: `git apply` must turn the old file into the new one.
use codemcp_diff::unified_diff;
use std::path::PathBuf;
use std::process::Command;

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
}

fn text(rng: &mut Rng, lines: u64, eol: &str, final_newline: bool) -> String {
    let words = [
        "alpha",
        "beta",
        "gamma",
        "delta",
        "",
        "  indented",
        "ünïcode ✓",
        "𝄞 clef",
        "x",
    ];
    let mut out = String::new();
    for i in 0..lines {
        out.push_str(words[rng.below(words.len() as u64) as usize]);
        if i + 1 < lines || final_newline {
            out.push_str(eol);
        }
    }
    out
}

fn mutate(rng: &mut Rng, old: &str, eol: &str) -> String {
    let mut lines: Vec<String> = old.split_inclusive('\n').map(str::to_owned).collect();
    for _ in 0..=rng.below(4) {
        let at = if lines.is_empty() {
            0
        } else {
            rng.below(lines.len() as u64 + 1) as usize
        };
        match rng.below(3) {
            0 if at < lines.len() => {
                lines.remove(at);
            }
            1 if at < lines.len() => lines[at] = format!("changed {}{eol}", rng.below(100)),
            _ => lines.insert(
                at.min(lines.len()),
                format!("added {}{eol}", rng.below(100)),
            ),
        }
    }
    lines.concat()
}

fn tmp(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("codemcp-diff-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

#[test]
fn git_applies_every_generated_diff_to_the_old_text_and_gets_the_new_text() {
    let dir = tmp("apply");
    let mut rng = Rng(0x9E37_79B9_7F4A_7C15);
    let mut checked = 0;
    for case in 0..250 {
        let eol = if case % 5 == 0 { "\r\n" } else { "\n" };
        let lines = rng.below(25);
        let old = text(&mut rng, lines, eol, case % 7 != 0);
        let new = mutate(&mut rng, &old, eol);
        let patch = unified_diff("p.txt", &old, &new, 3);
        if old == new {
            assert!(patch.is_empty());
            continue;
        }
        std::fs::write(dir.join("p.txt"), &old).unwrap();
        std::fs::write(dir.join("p.patch"), &patch).unwrap();
        let out = Command::new("git")
            .args([
                "-c",
                "core.autocrlf=false",
                "apply",
                "--whitespace=nowarn",
                "p.patch",
            ])
            .current_dir(&dir)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "case {case}: git refused the patch: {}\n{patch}",
            String::from_utf8_lossy(&out.stderr)
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("p.txt")).unwrap(),
            new,
            "case {case}\n{patch}"
        );
        checked += 1;
    }
    assert!(checked > 150, "only {checked} cases changed anything");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn small_cases_have_the_exact_git_shape() {
    assert_eq!(
        unified_diff("f.txt", "a\nb\nc\n", "a\nB\nc\n", 3),
        "--- a/f.txt\n+++ b/f.txt\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n"
    );
    assert_eq!(
        unified_diff("f.txt", "", "new\n", 3),
        "--- a/f.txt\n+++ b/f.txt\n@@ -0,0 +1 @@\n+new\n"
    );
    assert_eq!(
        unified_diff("f.txt", "old\n", "", 3),
        "--- a/f.txt\n+++ b/f.txt\n@@ -1 +0,0 @@\n-old\n"
    );
    assert_eq!(
        unified_diff("f.txt", "a\nb", "a\nb\n", 3),
        "--- a/f.txt\n+++ b/f.txt\n@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+b\n"
    );
    assert_eq!(unified_diff("f.txt", "same\n", "same\n", 3), "");
}
