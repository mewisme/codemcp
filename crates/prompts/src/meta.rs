//! Front matter of guide and workflow files: a deliberately small YAML subset, parsed with no dependencies so the
//! build script and the library share one implementation. Unknown keys, duplicate keys and anything outside the
//! subset are errors, never ignored.
//!
//! Supported: `key: scalar`, `key: "quoted scalar"` (only `\"` and `\\` escapes), `key: true|false`, a block list of
//! scalars (`  - item`) and, for `arguments`, a block list of mappings (`  - name: x` then four-space `key: value`).

/// One declared workflow argument.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArgMeta {
    pub name: String,
    pub description: String,
    pub required: bool,
}

/// Parsed front matter. Which fields are accepted depends on the kind of file.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Front {
    pub title: Option<String>,
    pub summary: Option<String>,
    pub description: Option<String>,
    pub tools: Vec<String>,
    pub guides: Vec<String>,
    pub template: bool,
    pub arguments: Vec<ArgMeta>,
}

/// Splits a source file into its front matter (between a leading `---` line and the next `---` line) and its body.
pub fn split(src: &str) -> Result<(&str, &str), String> {
    let rest = src
        .strip_prefix("---\n")
        .ok_or_else(|| "the file must start with a --- front matter block".to_owned())?;
    let end = rest
        .find("\n---\n")
        .ok_or_else(|| "the front matter is not closed by a --- line".to_owned())?;
    Ok((&rest[..=end], rest[end + 5..].trim_start_matches('\n')))
}

fn unquote(v: &str) -> Result<String, String> {
    let v = v.trim();
    if let Some(inner) = v.strip_prefix('"') {
        let inner = inner
            .strip_suffix('"')
            .ok_or_else(|| format!("unterminated quoted value {v}"))?;
        let mut out = String::new();
        let mut chars = inner.chars();
        while let Some(c) = chars.next() {
            if c == '\\' {
                match chars.next() {
                    Some(e @ ('"' | '\\')) => out.push(e),
                    _ => return Err(format!("unsupported escape in {v}")),
                }
            } else if c == '"' {
                return Err(format!("unescaped quote in {v}"));
            } else {
                out.push(c);
            }
        }
        Ok(out)
    } else if v.is_empty()
        || v.contains(": ")
        || v.starts_with(['[', '{', '&', '*', '!', '|', '>', '\'', '#'])
    {
        Err(format!(
            "scalar {v:?} must be a plain word list without ': ' or quoted"
        ))
    } else {
        Ok(v.to_owned())
    }
}

fn boolean(v: &str) -> Result<bool, String> {
    match v.trim() {
        "true" => Ok(true),
        "false" => Ok(false),
        other => Err(format!("expected true or false, got {other:?}")),
    }
}

/// Parses front matter; `allowed` lists the keys this kind of file may use.
pub fn parse(front: &str, allowed: &[&str]) -> Result<Front, String> {
    let mut out = Front::default();
    let mut seen: Vec<String> = Vec::new();
    let mut key: Option<String> = None;
    for (n, line) in front.lines().enumerate() {
        let at = |m: String| format!("front matter line {}: {m}", n + 1);
        if line.trim().is_empty() || line.starts_with('#') {
            continue;
        }
        if line.contains('\t') {
            return Err(at("tabs are not allowed".into()));
        }
        if !line.starts_with(' ') {
            let (k, v) = line
                .split_once(':')
                .ok_or_else(|| at("expected key: value".into()))?;
            if !allowed.contains(&k) {
                return Err(at(format!("unknown key {k:?}")));
            }
            if seen.iter().any(|s| s == k) {
                return Err(at(format!("duplicate key {k:?}")));
            }
            seen.push(k.to_owned());
            key = Some(k.to_owned());
            let v = v.strip_prefix(' ').unwrap_or(v);
            if v.is_empty() {
                continue; // a block list follows
            }
            match k {
                "title" => out.title = Some(unquote(v).map_err(&at)?),
                "summary" => out.summary = Some(unquote(v).map_err(&at)?),
                "description" => out.description = Some(unquote(v).map_err(&at)?),
                "template" => out.template = boolean(v).map_err(&at)?,
                "tools" | "guides" | "arguments" => {
                    return Err(at(format!("{k} must be a block list")));
                }
                _ => return Err(at(format!("unhandled key {k:?}"))),
            }
            key = None;
            continue;
        }
        let Some(k) = key.as_deref() else {
            return Err(at("indented line outside a list".into()));
        };
        match k {
            "tools" | "guides" => {
                let item = line
                    .strip_prefix("  - ")
                    .ok_or_else(|| at("list items are written '  - name'".into()))?;
                let item = unquote(item).map_err(&at)?;
                if k == "tools" {
                    out.tools.push(item);
                } else {
                    out.guides.push(item);
                }
            }
            "arguments" => {
                if let Some(first) = line.strip_prefix("  - ") {
                    let (kk, v) = first
                        .split_once(':')
                        .ok_or_else(|| at("expected '  - name: value'".into()))?;
                    if kk != "name" {
                        return Err(at("an argument starts with its name".into()));
                    }
                    out.arguments.push(ArgMeta {
                        name: unquote(v).map_err(&at)?,
                        description: String::new(),
                        required: false,
                    });
                } else if let Some(more) = line.strip_prefix("    ") {
                    let (kk, v) = more
                        .split_once(':')
                        .ok_or_else(|| at("expected 'key: value'".into()))?;
                    let Some(a) = out.arguments.last_mut() else {
                        return Err(at("argument fields follow '  - name:'".into()));
                    };
                    match kk {
                        "description" => a.description = unquote(v).map_err(&at)?,
                        "required" => a.required = boolean(v).map_err(&at)?,
                        _ => return Err(at(format!("unknown argument field {kk:?}"))),
                    }
                } else {
                    return Err(at("bad indentation".into()));
                }
            }
            _ => return Err(at(format!("{k} takes a single value, not a block"))),
        }
    }
    Ok(out)
}
