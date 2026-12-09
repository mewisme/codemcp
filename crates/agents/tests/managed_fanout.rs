//! Fan-out advice: modes, write conflicts, batching and capacity.
#![allow(missing_docs)]

use codemcp_agents::managed::{FanoutMode, Limits, TaskSketch, advise};

fn task(id: &str, reads: &[&str], writes: &[&str]) -> TaskSketch {
    TaskSketch {
        id: id.into(),
        title: format!("task {id}"),
        reads: reads.iter().map(|s| s.to_string()).collect(),
        writes: writes.iter().map(|s| s.to_string()).collect(),
    }
}

fn limits(max_total: usize) -> Limits {
    Limits {
        max_total,
        max_children_per_parent: max_total,
        ..Limits::default()
    }
}

fn ids(batches: &[Vec<String>]) -> Vec<Vec<&str>> {
    batches
        .iter()
        .map(|b| b.iter().map(String::as_str).collect())
        .collect()
}

#[test]
fn modes_parse_and_serialize() {
    for (text, mode) in [
        ("off", FanoutMode::Off),
        ("AUTO", FanoutMode::Auto),
        (" Conservative ", FanoutMode::Conservative),
        ("aggressive", FanoutMode::Aggressive),
    ] {
        assert_eq!(FanoutMode::parse(text), Some(mode));
        assert_eq!(FanoutMode::parse(mode.as_str()), Some(mode));
        assert_eq!(
            serde_json::to_string(&mode).unwrap(),
            format!("\"{}\"", mode.as_str())
        );
    }
    assert_eq!(FanoutMode::parse("sometimes"), None);
    assert_eq!(
        FanoutMode::parse_runtime("off"),
        None,
        "off is never a default"
    );
    assert_eq!(FanoutMode::parse_runtime("auto"), Some(FanoutMode::Auto));
}

#[test]
fn nothing_is_advised_when_off_unavailable_or_too_small() {
    let tasks = [task("a", &[], &[]), task("b", &[], &[])];
    assert!(!advise(FanoutMode::Off, &tasks, &limits(4), true).should_split);
    assert!(!advise(FanoutMode::Auto, &tasks, &limits(4), false).should_split);
    assert!(!advise(FanoutMode::Auto, &tasks[..1], &limits(4), true).should_split);
    assert!(!advise(FanoutMode::Auto, &tasks, &limits(1), true).should_split);
    let no_children = Limits {
        max_depth: 0,
        ..limits(4)
    };
    assert!(!advise(FanoutMode::Aggressive, &tasks, &no_children, true).should_split);
    let off = advise(FanoutMode::Off, &tasks, &limits(4), true);
    assert_eq!((off.max_children, off.batches.len()), (0, 0));
    assert!(!off.reasons.is_empty());
}

#[test]
fn reads_run_in_parallel_and_overlapping_writes_are_serialized() {
    let tasks = [
        task("a", &["src"], &["src/lib.rs"]),
        task("b", &["src"], &["src"]),
        task("c", &["docs"], &["docs/a.md"]),
    ];
    let advice = advise(FanoutMode::Auto, &tasks, &limits(4), true);
    assert!(advice.should_split);
    assert_eq!(ids(&advice.batches), vec![vec!["a", "c"], vec!["b"]]);
    assert_eq!(advice.conflicts.len(), 1);
    assert_eq!(
        (
            advice.conflicts[0].a.as_str(),
            advice.conflicts[0].b.as_str()
        ),
        ("a", "b")
    );
    assert_eq!(advice.conflicts[0].paths, vec!["src".to_string()]);
    assert_eq!(advice.max_children, 2);

    let all_read: Vec<_> = ["a", "b", "c"]
        .iter()
        .map(|i| task(i, &["src"], &[]))
        .collect();
    let advice = advise(FanoutMode::Auto, &all_read, &limits(4), true);
    assert_eq!(ids(&advice.batches), vec![vec!["a", "b", "c"]]);
    assert!(advice.conflicts.is_empty());
}

#[test]
fn overlap_is_by_whole_path_segments() {
    let tasks = [task("a", &[], &["src/a"]), task("b", &[], &["src/ab"])];
    let advice = advise(FanoutMode::Auto, &tasks, &limits(4), true);
    assert!(
        advice.conflicts.is_empty(),
        "src/a is not a prefix of src/ab"
    );
    assert!(advice.should_split);
    let tasks = [
        task("a", &[], &["./src\\x/"]),
        task("b", &[], &["src/x/y.rs"]),
    ];
    let advice = advise(FanoutMode::Auto, &tasks, &limits(4), true);
    assert_eq!(advice.conflicts.len(), 1);
    assert!(
        !advice.should_split,
        "everything conflicts: run one after another"
    );
    assert_eq!(ids(&advice.batches), vec![vec!["a"], vec!["b"]]);
    let root = [task("a", &[], &["."]), task("b", &[], &["anything/at/all"])];
    assert_eq!(
        advise(FanoutMode::Auto, &root, &limits(4), true)
            .conflicts
            .len(),
        1
    );
}

#[test]
fn modes_bound_the_number_of_children() {
    let six: Vec<_> = (0..6)
        .map(|i| task(&format!("t{i}"), &["src"], &[]))
        .collect();
    let conservative = advise(FanoutMode::Conservative, &six, &limits(8), true);
    assert!(conservative.batches.iter().all(|b| b.len() <= 2));
    assert_eq!(conservative.max_children, 2);
    let auto = advise(FanoutMode::Auto, &six, &limits(8), true);
    assert_eq!(
        ids(&auto.batches).iter().map(Vec::len).collect::<Vec<_>>(),
        vec![4, 2]
    );
    let aggressive = advise(FanoutMode::Aggressive, &six, &limits(8), true);
    assert_eq!(aggressive.max_children, 6);
    // capacity always wins
    let small = advise(FanoutMode::Aggressive, &six, &limits(3), true);
    assert_eq!(small.max_children, 3);
    // the per-parent limit is a capacity too
    let few = Limits {
        max_children_per_parent: 2,
        ..limits(8)
    };
    assert_eq!(
        advise(FanoutMode::Aggressive, &six, &few, true).max_children,
        2
    );
}

#[test]
fn conservative_leaves_writers_out() {
    let tasks = [
        task("review-a", &["src"], &[]),
        task("edit", &["src"], &["src/x.rs"]),
        task("review-b", &["docs"], &[]),
    ];
    let advice = advise(FanoutMode::Conservative, &tasks, &limits(4), true);
    assert_eq!(ids(&advice.batches), vec![vec!["review-a", "review-b"]]);
    assert!(advice.reasons.iter().any(|r| r.contains("conservative")));
    let one_reader = [task("r", &[], &[]), task("w", &[], &["a"])];
    assert!(!advise(FanoutMode::Conservative, &one_reader, &limits(4), true).should_split);
}
