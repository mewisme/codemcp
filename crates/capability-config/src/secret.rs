//! Detection of secrets written in clear text.

/// Whether an environment, field or query parameter name says it holds a secret.
pub(crate) fn secret_name(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    ["KEY", "TOKEN", "SECRET", "PASSWORD", "CREDENTIAL", "AUTH"]
        .iter()
        .any(|w| upper.contains(w))
}

/// Whether a text carries a value in the format of a well-known credential.
pub(crate) fn secret_value(text: &str) -> bool {
    const PREFIXES: [(&str, usize); 11] = [
        ("sk-", 20),
        ("ghp_", 20),
        ("gho_", 20),
        ("ghu_", 20),
        ("ghs_", 20),
        ("github_pat_", 20),
        ("glpat-", 20),
        ("xoxb-", 20),
        ("xoxp-", 20),
        ("AKIA", 20),
        ("AIza", 30),
    ];
    text.split(|c: char| c.is_whitespace() || matches!(c, '=' | ':' | '"' | '\'' | '/'))
        .any(|word| {
            PREFIXES
                .iter()
                .any(|(p, len)| word.len() >= *len && word.starts_with(p))
        })
}
