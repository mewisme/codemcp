//! What a browser tool may navigate to.

use crate::manager::BrowserError;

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

#[cfg(test)]
mod tests {
    use super::*;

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
