//! Keyboard keys by name, as the Juggler key events want them.

/// One key: what the page sees in `KeyboardEvent` and the text it types, if any.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Key {
    /// `KeyboardEvent.key`.
    pub key: String,
    /// `KeyboardEvent.code`.
    pub code: String,
    /// Legacy virtual key code.
    pub key_code: u32,
    /// Text the key types (`None` for keys that do not type). The browser commits a text that differs from `key` like an
    /// input method does, without a normal key press, so Enter has none.
    pub text: Option<String>,
}

fn named(key: &str, code: &str, key_code: u32, text: Option<&str>) -> Key {
    Key {
        key: key.to_owned(),
        code: code.to_owned(),
        key_code,
        text: text.map(str::to_owned),
    }
}

/// Resolves a key name (`Enter`, `Escape`, `ArrowDown`, `F5`, `a`, `7` ...). Names are matched case-insensitively;
/// a single printable character is itself. Returns `None` for anything else, so a typo is an error, not a no-op.
pub fn parse_key(name: &str) -> Option<Key> {
    let lower = name.to_ascii_lowercase();
    let k = match lower.as_str() {
        "enter" | "return" => named("Enter", "Enter", 13, None),
        "escape" | "esc" => named("Escape", "Escape", 27, None),
        "tab" => named("Tab", "Tab", 9, None),
        "backspace" => named("Backspace", "Backspace", 8, None),
        "delete" | "del" => named("Delete", "Delete", 46, None),
        "insert" => named("Insert", "Insert", 45, None),
        "arrowup" | "up" => named("ArrowUp", "ArrowUp", 38, None),
        "arrowdown" | "down" => named("ArrowDown", "ArrowDown", 40, None),
        "arrowleft" | "left" => named("ArrowLeft", "ArrowLeft", 37, None),
        "arrowright" | "right" => named("ArrowRight", "ArrowRight", 39, None),
        "home" => named("Home", "Home", 36, None),
        "end" => named("End", "End", 35, None),
        "pageup" => named("PageUp", "PageUp", 33, None),
        "pagedown" => named("PageDown", "PageDown", 34, None),
        "space" | " " => named(" ", "Space", 32, Some(" ")),
        _ => {
            if let Some(n) = lower
                .strip_prefix('f')
                .and_then(|d| d.parse::<u32>().ok())
                .filter(|n| (1..=12).contains(n))
            {
                return Some(named(&format!("F{n}"), &format!("F{n}"), 111 + n, None));
            }
            let mut chars = name.chars();
            let c = chars.next()?;
            if chars.next().is_some() || c.is_control() {
                return None;
            }
            let upper = c.to_ascii_uppercase();
            let (code, key_code) = if c.is_ascii_alphabetic() {
                (format!("Key{upper}"), u32::from(upper))
            } else if c.is_ascii_digit() {
                (format!("Digit{c}"), u32::from(c))
            } else {
                (String::new(), 0)
            };
            Key {
                key: c.to_string(),
                code,
                key_code,
                text: Some(c.to_string()),
            }
        }
    };
    Some(k)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_and_characters_resolve_and_typos_do_not() {
        assert_eq!(parse_key("enter").unwrap().key_code, 13);
        assert_eq!(parse_key("ArrowDown").unwrap().key, "ArrowDown");
        assert_eq!(parse_key("F5").unwrap().key_code, 116);
        let a = parse_key("a").unwrap();
        assert_eq!(
            (a.code.as_str(), a.key_code, a.text.as_deref()),
            ("KeyA", 65, Some("a"))
        );
        assert_eq!(parse_key("7").unwrap().code, "Digit7");
        assert_eq!(parse_key("Space").unwrap().text.as_deref(), Some(" "));
        assert!(parse_key("Entr").is_none());
        assert!(parse_key("F13").is_none());
        assert!(parse_key("").is_none());
        assert!(parse_key("\u{7}").is_none());
    }
}
