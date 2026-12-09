//! What a browser tool may navigate to.

use crate::error::BrowserError;

/// Accepts only plain `http(s)` URLs without embedded credentials. Everything else (`file:`, `chrome:`, `devtools:`,
/// `javascript:`, `data:`, `view-source:` ...) can read local files or run code in privileged pages and is refused.
pub fn check_url(url: &str) -> Result<(), BrowserError> {
    let bad = |m: &str| Err(BrowserError::InvalidRequest(m.to_owned()));
    if url.is_empty() || url.len() > 2048 || url.chars().any(char::is_control) {
        return bad("url must be 1-2048 characters without control characters");
    }
    let lower = url.to_ascii_lowercase();
    let rest = if let Some(r) = lower.strip_prefix("https://") {
        r
    } else if let Some(r) = lower.strip_prefix("http://") {
        r
    } else {
        return bad("only http and https URLs are allowed");
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() {
        return bad("url has no host");
    }
    if authority.contains('@') {
        return bad("urls with embedded credentials are refused");
    }
    Ok(())
}

/// `scheme://host[:port]` of a plain http(s) URL, lower-cased, or `None`.
pub fn origin_of(url: &str) -> Option<String> {
    let lower = url.to_ascii_lowercase();
    let (scheme, rest) = lower
        .strip_prefix("https://")
        .map(|r| ("https", r))
        .or_else(|| lower.strip_prefix("http://").map(|r| ("http", r)))?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    Some(format!("{scheme}://{authority}"))
}

/// Whether `url` stays inside one of the allowed origins (exact scheme, host and port; `about:blank` is the
/// neutral start page and is always fine).
pub fn within_origins(url: &str, allowed: &[String]) -> bool {
    if url == "about:blank" {
        return true;
    }
    origin_of(url).is_some_and(|o| allowed.iter().any(|a| a.eq_ignore_ascii_case(&o)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origins_are_compared_exactly() {
        let allowed = vec!["https://chatgpt.com".to_owned()];
        for ok in [
            "https://chatgpt.com/",
            "https://ChatGPT.com/c/1?x=1#y",
            "about:blank",
        ] {
            assert!(within_origins(ok, &allowed), "{ok}");
        }
        for bad in [
            "https://chatgpt.com.evil.test/",
            "https://evil.test/https://chatgpt.com",
            "http://chatgpt.com/",
            "https://chatgpt.com:8443/",
            "https://user@chatgpt.com/",
            "https://auth.chatgpt.com/",
            "chrome://settings",
            "",
        ] {
            assert!(!within_origins(bad, &allowed), "{bad}");
        }
    }

    #[test]
    fn only_plain_http_urls_pass() {
        for ok in [
            "http://localhost:3000/x?y=1",
            "https://example.com",
            "HTTPS://Example.com/a#b",
        ] {
            assert!(check_url(ok).is_ok(), "{ok}");
        }
        for bad in [
            "",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "chrome://settings",
            "devtools://x",
            "data:text/html,hi",
            "view-source:https://a.b",
            "https://user:pw@example.com/",
            "http://",
            "https:///path",
            "ftp://a.b",
            "http://a.b/\n",
            "about:blank",
        ] {
            assert!(check_url(bad).is_err(), "{bad:?}");
        }
        assert!(check_url(&format!("https://a.b/{}", "x".repeat(3000))).is_err());
    }
}
