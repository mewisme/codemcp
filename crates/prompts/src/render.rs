//! The template language of workflows and dynamic guides. Deliberately tiny and total:
//!
//! * `{{ name }}` prints a variable;
//! * `{% if name %}`, `{% if not name %}`, `{% else %}`, `{% endif %}`;
//! * `{% for item in list %}` ... `{% endfor %}` over a list of strings;
//! * `{% raw %}` ... `{% endraw %}` prints its content literally (the only way to write `{{` or `{%`).
//!
//! There are no expressions, filters, includes, function calls or property access: anything else between the
//! delimiters is an error found when the template is parsed (at build time for shipped templates). Text supplied by a
//! client is a [`Var::Data`]: it is printed as one quoted, escaped string and never read as template syntax, because a
//! value is never parsed.

use std::collections::{BTreeMap, BTreeSet};

/// Longest template source, in bytes.
pub const MAX_TEMPLATE_BYTES: usize = 32 * 1024;
/// Longest rendering, in bytes.
pub const MAX_OUTPUT_BYTES: usize = 64 * 1024;
/// Most loop iterations in one rendering.
pub const MAX_ITERATIONS: usize = 512;
const MAX_DEPTH: usize = 8;

/// A value a template can read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Var {
    /// Trusted text printed as is (built by the server from its own facts).
    Text(String),
    /// Untrusted text from a client: printed quoted and escaped.
    Data(String),
    /// A flag for `if`.
    Flag(bool),
    /// A list of trusted strings for `for`.
    List(Vec<String>),
}

/// Variables of one rendering.
pub type Vars = BTreeMap<String, Var>;

/// Why a template did not parse or render. Never collapses into an empty success.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RenderError {
    /// The template is malformed or uses syntax outside the language.
    Invalid(String),
    /// A variable the template reads is not supplied.
    UnknownVariable(String),
    /// A flag or list was printed, or a text was iterated.
    WrongType(String),
    /// The rendering would exceed a limit.
    TooLarge,
}

impl std::fmt::Display for RenderError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Invalid(m) => write!(f, "invalid template: {m}"),
            Self::UnknownVariable(v) => write!(f, "unknown variable {v}"),
            Self::WrongType(v) => write!(f, "variable {v} has the wrong type here"),
            Self::TooLarge => write!(f, "template or output exceeds its size limit"),
        }
    }
}

impl std::error::Error for RenderError {}

#[derive(Debug, Clone)]
enum Node {
    Text(String),
    Var(String),
    If {
        name: String,
        negate: bool,
        then: Vec<Node>,
        otherwise: Vec<Node>,
    },
    For {
        var: String,
        list: String,
        body: Vec<Node>,
    },
}

/// A parsed template.
#[derive(Debug, Clone)]
pub struct Template {
    nodes: Vec<Node>,
}

enum Tok {
    Text(String),
    Print(String),
    Tag(String),
}

fn is_name(s: &str) -> bool {
    let mut c = s.chars();
    c.next().is_some_and(|c| c.is_ascii_alphabetic())
        && c.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn bad<T>(m: impl Into<String>) -> Result<T, RenderError> {
    Err(RenderError::Invalid(m.into()))
}

fn tokenize(src: &str) -> Result<Vec<Tok>, RenderError> {
    let mut toks = Vec::new();
    let mut rest = src;
    let mut raw = false;
    while !rest.is_empty() {
        if raw {
            let end = "{% endraw %}";
            let Some(i) = rest.find(end) else {
                return bad("raw block is not closed");
            };
            if i > 0 {
                toks.push(Tok::Text(rest[..i].to_owned()));
            }
            rest = &rest[i + end.len()..];
            raw = false;
            continue;
        }
        let found = match (rest.find("{{"), rest.find("{%")) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        };
        let Some(i) = found else {
            toks.push(Tok::Text(rest.to_owned()));
            break;
        };
        if i > 0 {
            toks.push(Tok::Text(rest[..i].to_owned()));
        }
        let (close, print) = if rest[i..].starts_with("{{") {
            ("}}", true)
        } else {
            ("%}", false)
        };
        let after = &rest[i + 2..];
        let Some(j) = after.find(close) else {
            return bad(format!("unclosed {}", &rest[i..i + 2]));
        };
        let inner = after[..j].trim();
        if inner.contains('\n') {
            return bad("a tag cannot span lines");
        }
        if print {
            toks.push(Tok::Print(inner.to_owned()));
        } else if inner == "raw" {
            raw = true;
        } else {
            toks.push(Tok::Tag(inner.to_owned()));
        }
        rest = &after[j + 2..];
    }
    Ok(toks)
}

struct Parser {
    toks: std::vec::IntoIter<Tok>,
}

enum Stop {
    Eof,
    Else,
    CloseIf,
    CloseFor,
}

impl Parser {
    fn block(&mut self, depth: usize) -> Result<(Vec<Node>, Stop), RenderError> {
        if depth > MAX_DEPTH {
            return bad("blocks are nested too deeply");
        }
        let mut nodes = Vec::new();
        while let Some(t) = self.toks.next() {
            match t {
                Tok::Text(s) => nodes.push(Node::Text(s)),
                Tok::Print(n) => {
                    if !is_name(&n) {
                        return bad(format!(
                            "only a plain variable name may be printed, got {n:?}"
                        ));
                    }
                    nodes.push(Node::Var(n));
                }
                Tok::Tag(t) => {
                    let words: Vec<&str> = t.split_whitespace().collect();
                    match words.as_slice() {
                        ["else"] => return Ok((nodes, Stop::Else)),
                        ["endif"] => return Ok((nodes, Stop::CloseIf)),
                        ["endfor"] => return Ok((nodes, Stop::CloseFor)),
                        ["if", name] | ["if", "not", name] if is_name(name) => {
                            let negate = words.len() == 3;
                            let (then, end) = self.block(depth + 1)?;
                            let otherwise = match end {
                                Stop::CloseIf => Vec::new(),
                                Stop::Else => match self.block(depth + 1)? {
                                    (o, Stop::CloseIf) => o,
                                    _ => return bad("if is not closed by endif"),
                                },
                                _ => return bad("if is not closed by endif"),
                            };
                            nodes.push(Node::If {
                                name: (*name).to_owned(),
                                negate,
                                then,
                                otherwise,
                            });
                        }
                        ["for", var, "in", list] if is_name(var) && is_name(list) => {
                            let (body, end) = self.block(depth + 1)?;
                            if !matches!(end, Stop::CloseFor) {
                                return bad("for is not closed by endfor");
                            }
                            nodes.push(Node::For {
                                var: (*var).to_owned(),
                                list: (*list).to_owned(),
                                body,
                            });
                        }
                        _ => return bad(format!("unsupported tag {t:?}")),
                    }
                }
            }
        }
        Ok((nodes, Stop::Eof))
    }
}

impl Template {
    /// Parses a template; every syntax error surfaces here.
    pub fn parse(src: &str) -> Result<Self, RenderError> {
        if src.len() > MAX_TEMPLATE_BYTES {
            return Err(RenderError::TooLarge);
        }
        let toks = tokenize(src)?;
        let mut p = Parser {
            toks: toks.into_iter(),
        };
        match p.block(0)? {
            (nodes, Stop::Eof) => Ok(Self { nodes }),
            _ => bad("unexpected else, endif or endfor"),
        }
    }

    /// Variables the template reads from outside (loop variables excluded).
    pub fn free_variables(&self) -> BTreeSet<String> {
        fn walk(nodes: &[Node], bound: &mut Vec<String>, out: &mut BTreeSet<String>) {
            for n in nodes {
                match n {
                    Node::Text(_) => {}
                    Node::Var(v) => {
                        if !bound.contains(v) {
                            out.insert(v.clone());
                        }
                    }
                    Node::If {
                        name,
                        then,
                        otherwise,
                        ..
                    } => {
                        if !bound.contains(name) {
                            out.insert(name.clone());
                        }
                        walk(then, bound, out);
                        walk(otherwise, bound, out);
                    }
                    Node::For { var, list, body } => {
                        if !bound.contains(list) {
                            out.insert(list.clone());
                        }
                        bound.push(var.clone());
                        walk(body, bound, out);
                        bound.pop();
                    }
                }
            }
        }
        let mut out = BTreeSet::new();
        walk(&self.nodes, &mut Vec::new(), &mut out);
        out
    }

    /// Renders with the given variables. Deterministic and side-effect free.
    pub fn render(&self, vars: &Vars) -> Result<String, RenderError> {
        let mut out = String::new();
        let mut iterations = 0usize;
        let mut loops: Vec<(String, String)> = Vec::new();
        run(&self.nodes, vars, &mut loops, &mut out, &mut iterations)?;
        Ok(out)
    }
}

fn truthy(v: &Var) -> bool {
    match v {
        Var::Text(s) | Var::Data(s) => !s.is_empty(),
        Var::Flag(b) => *b,
        Var::List(l) => !l.is_empty(),
    }
}

fn push(out: &mut String, s: &str) -> Result<(), RenderError> {
    if out.len() + s.len() > MAX_OUTPUT_BYTES {
        return Err(RenderError::TooLarge);
    }
    out.push_str(s);
    Ok(())
}

fn run(
    nodes: &[Node],
    vars: &Vars,
    loops: &mut Vec<(String, String)>,
    out: &mut String,
    iterations: &mut usize,
) -> Result<(), RenderError> {
    for n in nodes {
        match n {
            Node::Text(s) => push(out, s)?,
            Node::Var(name) => {
                if let Some((_, v)) = loops.iter().rev().find(|(k, _)| k == name) {
                    push(out, v)?;
                    continue;
                }
                match vars.get(name) {
                    None => return Err(RenderError::UnknownVariable(name.clone())),
                    Some(Var::Text(s)) => push(out, s)?,
                    Some(Var::Data(s)) => push(out, &quote_data(s))?,
                    Some(_) => return Err(RenderError::WrongType(name.clone())),
                }
            }
            Node::If {
                name,
                negate,
                then,
                otherwise,
            } => {
                let value = if let Some((_, v)) = loops.iter().rev().find(|(k, _)| k == name) {
                    !v.is_empty()
                } else {
                    truthy(
                        vars.get(name)
                            .ok_or_else(|| RenderError::UnknownVariable(name.clone()))?,
                    )
                };
                if value != *negate {
                    run(then, vars, loops, out, iterations)?;
                } else {
                    run(otherwise, vars, loops, out, iterations)?;
                }
            }
            Node::For { var, list, body } => {
                let Some(Var::List(items)) = vars.get(list) else {
                    return Err(if vars.contains_key(list) {
                        RenderError::WrongType(list.clone())
                    } else {
                        RenderError::UnknownVariable(list.clone())
                    });
                };
                for item in items {
                    *iterations += 1;
                    if *iterations > MAX_ITERATIONS {
                        return Err(RenderError::TooLarge);
                    }
                    loops.push((var.clone(), item.clone()));
                    let r = run(body, vars, loops, out, iterations);
                    loops.pop();
                    r?;
                }
            }
        }
    }
    Ok(())
}

/// Prints untrusted text as one quoted string: quotes, backslashes, control and invisible formatting characters
/// (including ANSI escapes and bidirectional overrides) and the characters Markdown or template syntax could use
/// (`<`, `>`, backtick, braces) are escaped, so the value stays inside its quotes on one line and carries no markup.
pub fn quote_data(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20
                || (0x7f..=0x9f).contains(&(c as u32))
                || matches!(c as u32, 0x61c | 0x180e | 0x200b..=0x200f | 0x2028 | 0x2029 | 0x202a..=0x202e | 0x2060..=0x2064 | 0x2066..=0x2069 | 0xfeff)
                || matches!(c, '<' | '>' | '`' | '{' | '}') =>
            {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}
