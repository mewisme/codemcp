use sha2::{Digest, Sha256};

use crate::json::hex;

const MAX_NAME: usize = 64;
/// Bound on collision retries, so a `taken` that always answers yes still returns.
const MAX_ATTEMPTS: u32 = 4096;

/// Whether `id` matches `^[a-z0-9][a-z0-9-]{0,31}$`.
pub fn is_server_id(id: &str) -> bool {
    id.len() <= 32
        && !id.starts_with('-')
        && !id.is_empty()
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// Whether `name` matches `^[a-z0-9][a-z0-9-]{0,47}$`, the file stem of a definition.
pub fn is_definition_name(name: &str) -> bool {
    name.len() <= 48
        && !name.starts_with('-')
        && !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// Name under which an upstream tool is exposed: `mcp__<alias>_<tool>`, at most 64 characters of
/// `[A-Za-z0-9_-]`. A changed, too long or taken name ends in six hex digits of the original's hash.
pub fn exposed_tool_name(server_alias: &str, tool: &str, taken: &dyn Fn(&str) -> bool) -> String {
    let clean = |c: char| {
        if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
            c
        } else {
            '_'
        }
    };
    let mut name = String::from("mcp__");
    name.extend(server_alias.chars().take(MAX_NAME).map(clean));
    name.push('_');
    name.extend(tool.chars().take(MAX_NAME).map(clean));
    let unchanged = !tool.is_empty()
        && name.len() <= MAX_NAME
        && tool.chars().all(|c| clean(c) == c)
        && server_alias.chars().all(|c| clean(c) == c);
    if unchanged && !taken(&name) {
        return name;
    }
    name.truncate(MAX_NAME - 7);
    let stem = name.len();
    let mut attempt = 0;
    loop {
        let mut hash = Sha256::new();
        hash.update(tool.as_bytes());
        if attempt > 0 {
            hash.update([0]);
            hash.update(u32::to_be_bytes(attempt));
        }
        name.truncate(stem);
        name.push('_');
        name.push_str(&hex(&hash.finalize()[..3]));
        attempt += 1;
        if attempt == MAX_ATTEMPTS || !taken(&name) {
            return name;
        }
    }
}
