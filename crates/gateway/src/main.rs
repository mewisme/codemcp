//! `codemcp-gateway` entry point.

use std::io::{BufReader, stdin, stdout};

fn main() {
    if std::env::args().nth(1).as_deref() == Some("--version") {
        println!("{}", codemcp_gateway::VERSION);
        return;
    }
    let result = codemcp_gateway::serve(BufReader::new(stdin().lock()), stdout().lock());
    if result.is_err() {
        std::process::exit(1);
    }
}
