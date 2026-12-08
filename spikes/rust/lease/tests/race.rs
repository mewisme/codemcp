use lease::*;
use rand::{Rng, RngExt};
use std::process::{Command, Stdio};
use std::sync::{Arc, Barrier};

fn tmp(name: &str) -> std::path::PathBuf {
    let d = std::env::temp_dir().join(format!("codemcp-spike-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

/// 120 rounds x 16 racing threads (separate connections): exactly one winner per round.
#[test]
fn threaded_activation_race_has_single_winner() {
    let dir = tmp("threads");
    let db = dir.join("c.db");
    Coordinator::open(&db).unwrap();
    for round in 0..120 {
        let barrier = Arc::new(Barrier::new(16));
        let handles: Vec<_> = (0..16)
            .map(|i| {
                let (db, b) = (db.clone(), barrier.clone());
                std::thread::spawn(move || {
                    let mut c = Coordinator::open(&db).unwrap();
                    b.wait();
                    c.activate(&format!("w{round}-{i}"), "ws").unwrap()
                })
            })
            .collect();
        let results: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
        let winners: Vec<_> = results.iter().filter_map(|r| r.as_ref().ok()).collect();
        assert_eq!(winners.len(), 1, "round {round}: expected exactly one winner");
        assert_eq!(*winners[0], round + 1);
        let mut c = Coordinator::open(&db).unwrap();
        let cur = c.current().unwrap();
        c.deactivate(cur.window_id.as_deref().unwrap(), cur.generation).unwrap().unwrap();
    }
    assert_eq!(Coordinator::open(&db).unwrap().audit().unwrap().unwrap(), 120);
}

/// Randomised chaos: activate / deactivate / transfer(safe|unsafe) / holder-lost / reconcile, from many
/// threads with stale tokens mixed in. Audit must hold, `blocked` must never self-heal.
#[test]
fn randomized_chaos_preserves_invariants() {
    let dir = tmp("chaos");
    let db = dir.join("c.db");
    Coordinator::open(&db).unwrap();
    let handles: Vec<_> = (0..8)
        .map(|t| {
            let db = db.clone();
            std::thread::spawn(move || {
                let mut rng = rand::rng();
                let mut c = Coordinator::open(&db).unwrap();
                let me = format!("win-{t}");
                let mut my_gen: i64 = 0;
                for _ in 0..150 {
                    match rng.random_range(0..7) {
                        0 | 1 => {
                            if let Ok(g) = c.activate(&me, "ws").unwrap() {
                                my_gen = g;
                            }
                        }
                        2 => {
                            let _ = c.deactivate(&me, my_gen).unwrap();
                        }
                        3 => {
                            if c.begin_transfer(&me, my_gen).unwrap().is_ok() {
                                let safe = rng.random_bool(0.7);
                                let _ = c.settle_transfer(&me, my_gen, safe, ("other", "ws2")).unwrap();
                            }
                        }
                        4 => {
                            // stale-token attack: must never succeed unless it happens to match exactly
                            let _ = c.deactivate(&me, my_gen - 1).unwrap();
                        }
                        5 => {
                            let cur = c.current().unwrap();
                            if rng.random_bool(0.3) {
                                let _ = c.mark_holder_lost(cur.generation).unwrap();
                            }
                        }
                        _ => {
                            let _ = c.reconcile().unwrap();
                        }
                    }
                }
            })
        })
        .collect();
    for h in handles {
        h.join().unwrap();
    }
    let n = Coordinator::open(&db).unwrap().audit().unwrap().expect("audit invariants hold");
    assert!(n > 20, "chaos should have produced many grants, got {n}");
}

#[test]
fn blocked_is_never_auto_released_and_stale_token_is_fenced() {
    let dir = tmp("blocked");
    let mut c = Coordinator::open(&dir.join("c.db")).unwrap();
    let g1 = c.activate("a", "wsA").unwrap().unwrap();
    c.begin_transfer("a", g1).unwrap().unwrap();
    // unknown in-flight effects: blocked, not silent takeover
    assert_eq!(c.settle_transfer("a", g1, false, ("b", "wsB")).unwrap(), Err(Denied::Blocked));
    assert_eq!(c.activate("b", "wsB").unwrap(), Err(Denied::Blocked));
    assert_eq!(c.deactivate("a", g1).unwrap(), Err(Denied::Stale));
    assert!(c.reconcile().unwrap());
    let g2 = c.activate("b", "wsB").unwrap().unwrap();
    assert_eq!(g2, g1 + 1);
    // old window's stale token cannot touch the new lease
    assert_eq!(c.deactivate("a", g1).unwrap(), Err(Denied::Stale));
    assert_eq!(c.begin_transfer("a", g1).unwrap(), Err(Denied::Stale));
}

fn cli(args: &[&str]) -> std::process::Child {
    Command::new(env!("CARGO_BIN_EXE_lease-cli")).args(args).stdout(Stdio::piped()).spawn().unwrap()
}

/// 24 OS processes racing to activate: exactly one GRANTED.
#[test]
fn multiprocess_activation_race_has_single_winner() {
    let dir = tmp("procs");
    let db = dir.join("c.db");
    Coordinator::open(&db).unwrap();
    let kids: Vec<_> = (0..24).map(|i| cli(&["activate", db.to_str().unwrap(), &format!("p{i}")])).collect();
    let outs: Vec<String> = kids
        .into_iter()
        .map(|k| String::from_utf8(k.wait_with_output().unwrap().stdout).unwrap())
        .collect();
    let granted = outs.iter().filter(|o| o.starts_with("GRANTED")).count();
    assert_eq!(granted, 1, "outputs: {outs:?}");
    assert_eq!(outs.iter().filter(|o| o.starts_with("HELD")).count(), 23);
    assert_eq!(Coordinator::open(&db).unwrap().audit().unwrap().unwrap(), 1);
}

/// Dual gateway owner: second process gets BUSY; after the first is killed the OS frees the lock.
#[test]
fn owner_lock_is_exclusive_and_released_on_kill() {
    let dir = tmp("lock");
    let lock = dir.join("owner.lock");
    let l = lock.to_str().unwrap();
    let mut first = Command::new(env!("CARGO_BIN_EXE_lease-cli"))
        .args(["lock", "x", l, "60000"])
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut line = String::new();
    use std::io::BufRead;
    std::io::BufReader::new(first.stdout.as_mut().unwrap()).read_line(&mut line).unwrap();
    assert_eq!(line.trim(), "LOCKED");
    let second = cli(&["lock", "x", l, "0"]).wait_with_output().unwrap();
    assert_eq!(String::from_utf8_lossy(&second.stdout).trim(), "BUSY");
    first.kill().unwrap(); // hard kill, no cleanup runs
    first.wait().unwrap();
    let third = cli(&["lock", "x", l, "0"]).wait_with_output().unwrap();
    assert_eq!(String::from_utf8_lossy(&third.stdout).trim(), "LOCKED");
}

#[test]
fn corrupt_database_is_reported_not_silently_recreated() {
    let dir = tmp("corrupt");
    let db = dir.join("c.db");
    std::fs::write(&db, b"this is not a sqlite database at all, just garbage bytes!!").unwrap();
    assert!(Coordinator::open(&db).is_err());
}
