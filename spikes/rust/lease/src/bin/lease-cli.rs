//! Tiny process-level driver used by the multi-process race test.
use lease::{Coordinator, Denied};
use std::path::PathBuf;

fn main() {
    let a: Vec<String> = std::env::args().collect();
    let db = PathBuf::from(&a[2]);
    let mut c = Coordinator::open(&db).expect("open");
    match a[1].as_str() {
        "activate" => match c.activate(&a[3], "ws-test").expect("sql") {
            Ok(g) => println!("GRANTED {g}"),
            Err(Denied::Held(_)) => println!("HELD"),
            Err(Denied::Blocked) => println!("BLOCKED"),
            Err(Denied::Stale) => println!("STALE"),
        },
        "lock" => {
            let hold_ms: u64 = a[4].parse().unwrap_or(0);
            match lease::try_owner_lock(&PathBuf::from(&a[3])).expect("lock io") {
                lease::LockOutcome::Acquired(_l) => {
                    println!("LOCKED");
                    use std::io::Write;
                    std::io::stdout().flush().ok();
                    std::thread::sleep(std::time::Duration::from_millis(hold_ms));
                }
                lease::LockOutcome::Busy => println!("BUSY"),
            }
        }
        _ => std::process::exit(2),
    }
}
