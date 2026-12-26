//! Detection of secrets written in clear text. Mirrors the workspace host's `secrets.ts`.

use url::form_urlencoded;

const NAME_WORDS: [&str; 6] = ["KEY", "TOKEN", "SECRET", "PASSWORD", "CREDENTIAL", "AUTH"];

/// Whether an environment, field or query parameter name says it holds a secret.
pub(crate) fn secret_name(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    NAME_WORDS.iter().any(|w| upper.contains(w))
}

/// Whether a text carries a value in the format of a well-known credential.
pub(crate) fn secret_value(text: &str) -> bool {
    let word = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    let bytes = text.as_bytes();
    (0..bytes.len()).any(|i| (i == 0 || !word(bytes[i - 1])) && token_at(&bytes[i..]))
}

/// How many leading bytes belong to `class`.
fn run(bytes: &[u8], class: fn(u8) -> bool) -> usize {
    bytes.iter().take_while(|b| class(**b)).count()
}

fn token_at(at: &[u8]) -> bool {
    let alnum: fn(u8) -> bool = |b| b.is_ascii_alphanumeric();
    let underscored: fn(u8) -> bool = |b| b.is_ascii_alphanumeric() || b == b'_';
    let dashed: fn(u8) -> bool = |b| b.is_ascii_alphanumeric() || b == b'-';
    let base64url: fn(u8) -> bool = |b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-');
    let upper: fn(u8) -> bool = |b| b.is_ascii_uppercase() || b.is_ascii_digit();
    let (prefix, class, min) = match at {
        [b's', b'k', b'-', ..] => (3, base64url, 16),
        [b'g', b'h', b'p' | b'o' | b'u' | b's' | b'r', b'_', ..] => (4, alnum, 20),
        [
            b'x',
            b'o',
            b'x',
            b'a' | b'b' | b'p' | b'o' | b'r' | b's',
            b'-',
            ..,
        ] => (5, dashed, 10),
        _ if at.starts_with(b"github_pat_") => (11, underscored, 20),
        _ if at.starts_with(b"glpat-") => (6, base64url, 14),
        _ if at.starts_with(b"AKIA") => (4, upper, 16),
        _ if at.starts_with(b"AIza") => (4, base64url, 30),
        _ if at.starts_with(b"eyJ") => return jwt(&at[3..], base64url),
        _ => return false,
    };
    run(&at[prefix..], class) >= min
}

/// The rest of a JSON Web Token after `eyJ`: three dot-separated base64url parts.
fn jwt(mut rest: &[u8], class: fn(u8) -> bool) -> bool {
    for (min, last) in [(8, false), (8, false), (4, true)] {
        let length = run(rest, class);
        if length < min || (!last && rest.get(length) != Some(&b'.')) {
            return false;
        }
        rest = &rest[(length + 1).min(rest.len())..];
    }
    true
}

/// Whether a query parameter name says it holds a secret.
fn secret_parameter(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    secret_name(name)
        || lower.contains("passwd")
        || lower.contains("signature")
        || matches!(lower.as_str(), "sig" | "pwd")
}

/// What is secret about any URL inside `text`: user information or a secret query parameter.
///
/// Works on the text, so it also finds `--db=postgres://u:p@h` and URLs no parser accepts.
pub(crate) fn url_secret(text: &str) -> Option<&'static str> {
    for (at, _) in text.match_indices("://") {
        let rest = &text[at + 3..];
        let end = rest
            .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | '<' | '>'))
            .unwrap_or(rest.len());
        let url = &rest[..end];
        let authority = &url[..url.find(['/', '\\', '?', '#']).unwrap_or(url.len())];
        if authority.rfind('@').is_some_and(|i| i > 0) {
            return Some("URL holds user information");
        }
        let query = url.split('#').next().and_then(|u| u.split_once('?'));
        if let Some((_, query)) = query
            && form_urlencoded::parse(query.as_bytes())
                .any(|(name, value)| secret_parameter(&name) || secret_value(&value))
        {
            return Some("URL query holds a secret");
        }
    }
    None
}

/// Whether an argument spells out an authorization header.
fn secret_header(arg: &str) -> bool {
    let lower = arg.to_ascii_lowercase();
    lower
        .match_indices("authorization")
        .any(|(i, w)| lower[i + w.len()..].trim_start().starts_with(':'))
        || lower.match_indices("bearer").any(|(i, w)| {
            let before = lower[..i].chars().next_back();
            let after = &lower[i + w.len()..];
            before.is_none_or(|c| !c.is_ascii_alphanumeric() && c != '_')
                && after.starts_with(char::is_whitespace)
                && !after.trim_start().is_empty()
        })
}

/// For a flag such as `--api-key` or `--token=x`: whether its value is written inline.
fn secret_flag(arg: &str) -> Option<bool> {
    let (flag, value) = arg.split_once('=').unwrap_or((arg, ""));
    let named = flag.starts_with('-')
        && flag
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        && secret_name(flag);
    named.then_some(!value.is_empty())
}

/// Indices of the arguments that carry a secret, ascending.
pub(crate) fn secret_args(args: &[&str]) -> Vec<usize> {
    let mut found = Vec::new();
    for (i, arg) in args.iter().enumerate() {
        let flag = secret_flag(arg);
        if flag == Some(true)
            || secret_value(arg)
            || secret_header(arg)
            || url_secret(arg).is_some()
        {
            found.push(i);
        } else if flag == Some(false) && args.get(i + 1).is_some_and(|v| !v.starts_with('-')) {
            found.push(i + 1);
        }
    }
    found.dedup();
    found
}
