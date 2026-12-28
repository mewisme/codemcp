// The gateway's summary lines repeat what the page already shows (the exact command, its directory, root, shell and timeout).
// This sorts them into localized facts and warnings, leaving on the page every line that says something else. Nothing is lost:
// the caller keeps all lines behind an expandable section. A line is taken off the page only when it is recognised AND agrees with
// the verified subject; an unknown or differing line stays as it is. Free of `vscode`.
import type { ApprovalRequest } from "./approvals.js";
import { visible } from "./escape.js";
import { t } from "../i18n.js";
import type { FactView } from "./decision-model.js";

export interface PageWarning {
  text: string;
  detail?: string;
}

export interface Reconciled {
  /** Lines that stay visible on the page, in the gateway's order. */
  rest: string[];
  /** Localized facts replacing the recognised lines; `directory` and `shell` replace the plan's facts of those names. */
  directory?: string;
  shell?: string;
  facts: FactView[];
  warnings: PageWarning[];
  /** The workspace root index the gateway named. */
  root?: number;
}

/** What the gateway calls the shells it may start (see `shell_label` in governance.rs). */
const SHELL_EMBEDDED = "embedded bash engine (bundled; not a sandbox)";
const SHELL_PLATFORM = "platform shell";
const SHELL_AUTO = `${SHELL_EMBEDDED}; only if the host has none: PowerShell 7, Windows PowerShell, cmd.exe (Windows) or /bin/sh`;
const DIR_SESSION = "(the session's current directory; the workspace root when this call starts the session)";
const DIR_ROOT = "(workspace root)";
const EXECUTE_WARNING = "ARBITRARY CODE, NOT A SANDBOX: it runs with your user's rights and can read and write your files, start programs and use the network. Review the code below; the whole cell is in the preview.";
const COMMAND_TOOLS: ReadonlySet<string> = new Set(["run_command", "process_start", "test_run", "experiment_prepare"]);

const same = (shown: string, exact: string): boolean => shown === exact || shown === visible(exact);

const timeoutText = (ms: number): string => (ms % 1000 === 0 ? t("common.value_s", { value: ms / 1000 }) : t("ui.approval_detail.value_ms", { value: ms }));

/**
 * `shellName` is the host's name of the platform shell (undefined when it did not report one). Returns the lines unchanged when
 * the request carries no complete exact subject, because then nothing on the page repeats them.
 */
export function reconcileSummary(req: ApprovalRequest, shellName: string | undefined, proposalId: string | undefined): Reconciled {
  const out: Reconciled = { rest: [], facts: [], warnings: [] };
  const src = req.preview;
  const text = src?.complete === true ? src.text : undefined;
  if (src?.root !== undefined) out.root = src.root;

  let session: { name: string; restarted: boolean } | undefined;
  let directorySeen = false;
  let background = false;
  const command = COMMAND_TOOLS.has(req.tool) && text !== undefined;
  const code = req.tool === "execute" && text !== undefined;

  for (const line of req.summary) {
    const timeout = /^Timeout: (\d+) ms$/.exec(line);
    const root = /^Workspace root index: (\d+)$/.exec(line);
    if ((command || code) && root !== null && (out.root === undefined || out.root === Number(root[1]))) {
      out.root = Number(root[1]);
      continue;
    }
    if ((command || code) && timeout !== null) {
      out.facts.push({ label: t("ui.approval_detail.timeout"), value: timeoutText(Number(timeout[1])) });
      continue;
    }
    if (command) {
      const run = /^(Command|Command \(runs in the background\)|Test command): ([\s\S]*)$/.exec(line);
      if (run !== null && same(run[2] ?? "", text)) {
        if (run[1] === "Command (runs in the background)") background = true;
        continue;
      }
      const dir = /^Directory: ([\s\S]*)$/.exec(line)?.[1];
      if (dir !== undefined) {
        const inSession = src?.inSession === true && !src.cwd;
        if (inSession ? dir === DIR_SESSION : src?.cwd === "" ? dir === DIR_ROOT : src?.cwd !== undefined && same(dir, src.cwd)) {
          directorySeen = true;
          continue;
        }
      }
      const shell = /^Shell: (.*)$/.exec(line)?.[1];
      if (shell === SHELL_EMBEDDED) { out.shell = t("ui.approval_preview.embedded_bash_engine_bundled_not_a"); continue; }
      if (shell === SHELL_AUTO) { out.shell = t("ui.approval_detail.embedded_bash_engine_with_fallback"); continue; }
      if (shell === SHELL_PLATFORM) { out.shell = shellName === undefined ? t("ui.approval_detail.platform_shell") : t("ui.approval_detail.platform_shell_named", { name: shellName }); continue; }
      const s = /^Session: ([\s\S]*) \((state persists between calls|restarted; state then persists between calls)\)$/.exec(line);
      if (s !== null) { session = { name: s[1] ?? "", restarted: s[2] !== "state persists between calls" }; continue; }
    }
    if (code) {
      const run = /^Run (.+) code on the \S+ runtime in (a throw-away kernel \(nothing is kept\)|session ([\s\S]*?)(, restarted with fresh globals first| \(globals persist between cells\)))$/.exec(line);
      if (run !== null) {
        const name = run[3];
        out.facts.push({ label: t("ui.approval_detail.kernel"), value: name === undefined ? t("ui.approval_detail.throw_away_kernel") : run[4] === " (globals persist between cells)" ? t("ui.approval_detail.kernel_session_persists", { name }) : t("ui.approval_detail.kernel_session_restarted", { name }) });
        continue;
      }
      if (line === EXECUTE_WARNING) { out.warnings.push({ text: t("ui.approval_detail.arbitrary_code_not_a_sandbox") }); continue; }
      const bg = /^BACKGROUND: after (\d+) ms the call returns and this code KEEPS RUNNING in the background \(visible and stoppable in Operations\) until it ends or its timeout passes\. It cannot call CodeMCP tools once it is in the background\.$/.exec(line);
      if (bg !== null) { out.warnings.push({ text: t("ui.approval_detail.keeps_running_in_background"), detail: t("ui.approval_detail.keeps_running_in_background_detail", { time: timeoutText(Number(bg[1])) }) }); continue; }
      const cell = /^Code \(\d+ bytes, sha256 [0-9a-f]+…\):\n([\s\S]*)$/.exec(line)?.[1];
      if (cell !== undefined) {
        const cut = / ⟦the remaining \d+ characters are in the full preview⟧$/.exec(cell);
        if (cut === null ? same(cell, text) : same(cell.slice(0, 200), text.slice(0, 200))) continue;
      }
    }
    if (proposalId !== undefined && req.tool === "edit_apply") {
      if (line === `Apply the previewed edit proposal ${proposalId}`) continue;
      if (line === "The files and changes are in the proposal; review them in the CodeMCP view before allowing.") continue;
      if (line === "The proposal is refused if any file changed since it was previewed.") {
        out.warnings.push({ text: t("ui.approval_detail.refused_if_a_file_changes"), detail: t("ui.approval_detail.allow_once_applies_only_to_this_edit") });
        continue;
      }
    }
    if (req.tool === "write_file" && text !== undefined && line.startsWith("Content: ") && same(line.slice(9, 59), text.slice(0, 50))) continue;
    out.rest.push(line);
  }

  if (command) {
    const inSession = src?.inSession === true && !src.cwd;
    if (directorySeen && inSession && session !== undefined) out.directory = t("ui.approval_detail.current_directory_of_session", { name: session.name });
    if (background) out.facts.push({ label: t("ui.approval_detail.runs"), value: t("ui.approval_detail.in_the_background") });
    const note = session === undefined ? undefined
      : session.restarted ? t("ui.approval_detail.session_restarted", { name: session.name })
        : inSession ? t("ui.approval_detail.session_keeps_state_starts_at_root", { name: session.name })
          : t("ui.approval_detail.session_keeps_state", { name: session.name });
    out.warnings.push({ text: t("ui.approval_detail.runs_with_your_permissions"), ...(note !== undefined ? { detail: note } : {}) });
  }
  return out;
}

/** The gateway's words for what "Allow for this session" covers (`grant_label`), localized; one not known here stays as sent. */
export function grantScope(label: string): string {
  switch (label) {
    case "Allow this exact command for the session": return t("ui.approval_detail.grant_exact_command");
    case "Allow this exact code for the session": return t("ui.approval_detail.grant_exact_code");
    case "Allow stepping and continuing this debug session": return t("ui.approval_detail.grant_debug_control");
    case "Allow breakpoint changes for the session": return t("ui.approval_detail.grant_breakpoints");
    case "Allow deleting this path and everything in it for the session": return t("ui.approval_detail.grant_delete_tree");
    case "Allow changes to this path for the session": return t("ui.approval_detail.grant_path_changes");
    case "Allow this rename for the session": return t("ui.approval_detail.grant_rename");
    case "Allow such notes for every project for the session": return t("ui.approval_detail.grant_notes_user");
    case "Allow such notes for this conversation for the session": return t("ui.approval_detail.grant_notes_conversation");
    case "Allow such notes for this workspace for the session": return t("ui.approval_detail.grant_notes_workspace");
    case "Allow changes to this memory for the session": return t("ui.approval_detail.grant_memory");
    case "Allow clicks in this browser session": return t("ui.approval_detail.grant_clicks");
    case "Allow this site for the session": return t("ui.approval_detail.grant_site");
    case "Allow page interaction in this browser session": return t("ui.approval_detail.grant_interaction");
    case "Allow page control in this browser session": return t("ui.approval_detail.grant_page_control");
    case "Allow for this session": return t("ui.approval_detail.grant_session");
    default: return label;
  }
}
