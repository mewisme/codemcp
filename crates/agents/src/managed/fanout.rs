//! Advisory fan-out planning: should work be split across managed children, and in what batches.
//!
//! Advice only: nothing here spawns an agent, widens a scope or suggests a grandchild.
//!
//! Intent taken from the Go reference (`internal/integrations/fanout`): the four modes
//! `off|auto|conservative|aggressive` with `off` selectable but never a runtime default, and
//! case/space-insensitive parsing. The Go package only decided whether to show instructions; the
//! batching and write-conflict rules below are new.

use super::policy::Limits;
use serde::{Deserialize, Serialize};

/// How eagerly work is split.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FanoutMode {
    /// Never advise a split.
    Off,
    /// Up to min(capacity, 4) children with disjoint writes.
    Auto,
    /// At most 2 children, read/review tasks only.
    Conservative,
    /// Up to the full capacity.
    Aggressive,
}

impl FanoutMode {
    /// Stable lowercase name.
    pub fn as_str(self) -> &'static str {
        match self {
            FanoutMode::Off => "off",
            FanoutMode::Auto => "auto",
            FanoutMode::Conservative => "conservative",
            FanoutMode::Aggressive => "aggressive",
        }
    }

    /// Parse any mode, `off` included.
    pub fn parse(text: &str) -> Option<FanoutMode> {
        match text.trim().to_ascii_lowercase().as_str() {
            "off" => Some(FanoutMode::Off),
            "auto" => Some(FanoutMode::Auto),
            "conservative" => Some(FanoutMode::Conservative),
            "aggressive" => Some(FanoutMode::Aggressive),
            _ => None,
        }
    }

    /// Parse a mode that may be a default: `off` is not one.
    pub fn parse_runtime(text: &str) -> Option<FanoutMode> {
        FanoutMode::parse(text).filter(|m| *m != FanoutMode::Off)
    }
}

/// A candidate unit of work.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaskSketch {
    /// Caller's id.
    pub id: String,
    /// Short title.
    pub title: String,
    /// Paths the task reads.
    pub reads: Vec<String>,
    /// Paths the task writes.
    pub writes: Vec<String>,
}

/// Two tasks that write overlapping paths.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Conflict {
    /// First task id.
    pub a: String,
    /// Second task id.
    pub b: String,
    /// The overlapping paths (the enclosing one of each overlap).
    pub paths: Vec<String>,
}

/// The advice.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Advice {
    /// Splitting helps: some batch runs two or more tasks in parallel.
    pub should_split: bool,
    /// Children to run at once.
    pub max_children: usize,
    /// Task ids in order; every batch can run in parallel, batches run one after another.
    pub batches: Vec<Vec<String>>,
    /// Write conflicts that forced tasks into different batches.
    pub conflicts: Vec<Conflict>,
    /// Why, in plain words.
    pub reasons: Vec<String>,
}

fn segments(path: &str) -> Vec<String> {
    path.replace('\\', "/")
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .map(str::to_string)
        .collect()
}

/// Two paths overlap when one is a prefix of the other on whole segments.
fn overlap(a: &[String], b: &[String]) -> bool {
    let n = a.len().min(b.len());
    a[..n] == b[..n]
}

fn find_conflicts(tasks: &[&TaskSketch]) -> Vec<Conflict> {
    let mut out = Vec::new();
    for (i, a) in tasks.iter().enumerate() {
        for b in &tasks[i + 1..] {
            let mut paths: Vec<String> = Vec::new();
            for wa in &a.writes {
                for wb in &b.writes {
                    let (sa, sb) = (segments(wa), segments(wb));
                    if overlap(&sa, &sb) {
                        let enclosing = if sa.len() <= sb.len() { &sa } else { &sb };
                        let text = if enclosing.is_empty() {
                            ".".to_string()
                        } else {
                            enclosing.join("/")
                        };
                        if !paths.contains(&text) {
                            paths.push(text);
                        }
                    }
                }
            }
            if !paths.is_empty() {
                out.push(Conflict {
                    a: a.id.clone(),
                    b: b.id.clone(),
                    paths,
                });
            }
        }
    }
    out
}

/// Plan a split. Pure: the same inputs give the same advice.
pub fn advise(
    mode: FanoutMode,
    tasks: &[TaskSketch],
    capacity: &Limits,
    backend_available: bool,
) -> Advice {
    let mut advice = Advice::default();
    if mode == FanoutMode::Off {
        advice.reasons.push("fanout is off".into());
        return advice;
    }
    if !backend_available {
        advice
            .reasons
            .push("no managed backend is available".into());
        return advice;
    }
    if capacity.max_depth < 1 {
        advice.reasons.push("children are not allowed".into());
        return advice;
    }
    let cap = capacity.max_total.min(capacity.max_children_per_parent);
    let limit = match mode {
        FanoutMode::Conservative => cap.min(2),
        FanoutMode::Auto => cap.min(4),
        _ => cap,
    };
    if limit < 2 {
        advice
            .reasons
            .push("capacity allows fewer than two children".into());
        return advice;
    }
    let eligible: Vec<&TaskSketch> = tasks
        .iter()
        .filter(|t| mode != FanoutMode::Conservative || t.writes.is_empty())
        .collect();
    if mode == FanoutMode::Conservative && eligible.len() < tasks.len() {
        advice
            .reasons
            .push("tasks that write are not fanned out in conservative mode".into());
    }
    if eligible.len() < 2 {
        advice
            .reasons
            .push("fewer than two independent tasks".into());
        return advice;
    }
    advice.conflicts = find_conflicts(&eligible);
    let conflicts_with = |a: &str, b: &str| {
        advice
            .conflicts
            .iter()
            .any(|c| (c.a == a && c.b == b) || (c.a == b && c.b == a))
    };
    let mut batches: Vec<Vec<String>> = Vec::new();
    for t in &eligible {
        let slot = batches.iter_mut().find(|batch| {
            batch.len() < limit && batch.iter().all(|other| !conflicts_with(&t.id, other))
        });
        match slot {
            Some(batch) => batch.push(t.id.clone()),
            None => batches.push(vec![t.id.clone()]),
        }
    }
    advice.max_children = batches.iter().map(Vec::len).max().unwrap_or(0);
    advice.should_split = advice.max_children >= 2;
    if !advice.conflicts.is_empty() {
        advice
            .reasons
            .push("tasks writing overlapping paths run in different batches".into());
    }
    if advice.should_split {
        advice.reasons.push(format!(
            "{} task(s) in {} batch(es), up to {} in parallel",
            eligible.len(),
            batches.len(),
            advice.max_children
        ));
    } else {
        advice
            .reasons
            .push("every task conflicts with another; run them one after another".into());
    }
    advice.batches = batches;
    advice
}
