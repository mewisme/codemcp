//! Test double for the `codex` program: speaks the same command line and JSONL events, with behaviour chosen by the
//! prompt (read from stdin). Lets the real backend, process handling and engine run end to end deterministically.
#![allow(missing_docs)]

use std::io::{Read, Write};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("--grandchild") {
        // touches a marker file every 50 ms until killed
        let marker = args.get(1).cloned().unwrap_or_default();
        loop {
            let _ = std::fs::write(
                &marker,
                format!(
                    "{}",
                    std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .unwrap()
                        .as_millis()
                ),
            );
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
    }
    if args.first().map(String::as_str) == Some("--version") {
        println!("codex-cli 0.0.0-fake");
        return;
    }
    let resume = args.get(1).map(String::as_str) == Some("resume");
    let session = if resume {
        args.get(2).cloned().unwrap_or_default()
    } else {
        "fake-thread-1".to_owned()
    };
    let out_file = args
        .iter()
        .position(|a| a == "-o")
        .and_then(|i| args.get(i + 1))
        .cloned();
    let sandbox = args
        .iter()
        .position(|a| a == "--sandbox")
        .and_then(|i| args.get(i + 1))
        .cloned()
        .or_else(|| {
            args.iter()
                .position(|a| a == "-c")
                .and_then(|i| args.get(i + 1))
                .cloned()
        });
    let mut prompt = String::new();
    std::io::stdin().read_to_string(&mut prompt).unwrap();
    let user = prompt.rsplit("\n\n").next().unwrap_or("").trim().to_owned();
    // The backend gives the program a scrubbed environment, so test knobs live next to the output file (the scratch dir).
    let scratch = out_file.as_ref().and_then(|f| {
        std::path::Path::new(f)
            .parent()
            .map(std::path::Path::to_path_buf)
    });
    if let Some(dir) = &scratch {
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join("record.log"))
            .unwrap();
        writeln!(f, "pid={} resume={resume} session={session} sandbox={} cwd={} env_secret={} prompt={user}", std::process::id(), sandbox.unwrap_or_default(), std::env::current_dir().unwrap().display(), std::env::var("SUPER_SECRET_TOKEN").is_ok()).unwrap();
    }
    println!("{{\"type\":\"thread.started\",\"thread_id\":\"{session}\"}}");
    println!("{{\"type\":\"turn.started\"}}");
    std::io::stdout().flush().unwrap();
    if let Some(ms) = user
        .strip_prefix("sleep:")
        .and_then(|s| s.split_whitespace().next())
        .and_then(|s| s.parse::<u64>().ok())
    {
        if user.contains("grandchild") {
            // a child that outlives its parent unless the whole tree is killed
            let me = std::env::current_exe().unwrap();
            let marker = scratch
                .as_ref()
                .map(|d| d.join("grandchild.marker").display().to_string())
                .unwrap_or_default();
            let _ = std::process::Command::new(me)
                .arg("--grandchild")
                .arg(marker)
                .spawn();
        }
        std::thread::sleep(std::time::Duration::from_millis(ms));
    }
    if user.contains("fail") {
        println!("{{\"type\":\"turn.failed\",\"error\":{{\"message\":\"fake failure\"}}}}");
        std::process::exit(1);
    }
    if let Some((f, t)) = user.strip_prefix("write:").and_then(|w| w.split_once('=')) {
        let target = std::env::current_dir().unwrap().join(f);
        std::fs::create_dir_all(target.parent().unwrap()).unwrap();
        std::fs::write(target, t.replace("\\n", "\n")).unwrap();
    }
    let answer = match user.strip_prefix("json:") {
        Some(j) => j.to_owned(),
        None => format!("fake answer to: {user}"),
    };
    println!(
        "{{\"type\":\"item.completed\",\"item\":{{\"id\":\"i0\",\"type\":\"command_execution\",\"command\":\"ls\"}}}}"
    );
    println!(
        "{{\"type\":\"item.completed\",\"item\":{{\"id\":\"i1\",\"type\":\"agent_message\",\"text\":{}}}}}",
        serde_json_string(&answer)
    );
    println!("{{\"type\":\"turn.completed\",\"usage\":{{}}}}");
    if let Some(f) = out_file {
        std::fs::write(f, &answer).unwrap();
    }
}

fn serde_json_string(s: &str) -> String {
    let mut o = String::from("\"");
    for c in s.chars() {
        match c {
            '"' => o.push_str("\\\""),
            '\\' => o.push_str("\\\\"),
            '\n' => o.push_str("\\n"),
            c => o.push(c),
        }
    }
    o.push('"');
    o
}
