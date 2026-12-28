import * as vscode from "vscode";
import { ProtocolError, sanitizeDiagnostic } from "@codemcp/protocol";
import { confirmPick } from "./flow-vscode.js";
import { MAX_MEMORY_FILE_BYTES, exportMemory, importMemory } from "./memory-transfer.js";
import { diffText } from "./plans-review.js";
import { t } from "../i18n.js";

export interface ManageDeps {
  /** Calls the workspace host (bound to this window). */
  call(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** Workspace identity of this window's folders, if known. */
  identity(): string | undefined;
  /** The open folders of a multi-root window that have memory of their own. */
  projects(): readonly { identity: string; name: string }[];
}

type Mem = { id: string; scope: string; kind: string; text: string; source: string; principal: string; confidence: number; verified: boolean; createdAtUnixMs: number; revision: number; project?: string; store?: string };

/** How many memories of each store are loaded at a time. */
const MEMORY_PAGE = 100;

/** The store refused because the entry is no longer at the revision the person was shown. */
const isStale = (e: unknown): boolean => e instanceof ProtocolError && e.code === "Conflict";

const problem = (e: unknown): string => sanitizeDiagnostic(e instanceof Error ? e.message : t("common.request_failed"));

async function guarded(what: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    void vscode.window.showErrorMessage(t("common.codemcp_could_not", { what, detail: problem(e) }));
  }
}

/** Memory, skills and context views: everything is read from or sent to the workspace host; nothing is stored here. */
export function registerManagement(context: vscode.ExtensionContext, d: ManageDeps): void {
  const attached = (): string => {
    const identity = d.identity();
    if (!identity) throw new Error(t("ui.manage.this_window_is_not_attached_to"));
    return identity;
  };

  /** The store a new or imported memory goes to: asked only when folders have their own; `null` when the person cancels. */
  const chooseStore = async (): Promise<string | undefined | null> => {
    const projects = d.projects();
    if (projects.length === 0) return undefined;
    const pick = await vscode.window.showQuickPick([{ label: t("common.workspace"), store: undefined as string | undefined }, ...projects.map((p) => ({ label: p.name, store: p.identity as string | undefined }))], { title: t("ui.manage.which_memory") });
    return pick ? pick.store : null;
  };

  type Item = vscode.QuickPickItem & { action: "add" | "export" | "import" | "adopt" | "older" | "mem"; m?: Mem };
  const manage = async (): Promise<void> => {
    // One workspace for the whole dialog: a folder change meanwhile must not redirect what the person chose.
    const identity = attached();
    const mem = (method: string, args: Record<string, unknown> = {}, project?: string): Promise<Record<string, unknown>> =>
      d.call("memory.call", { identity, method, args, ...(project === undefined ? {} : { project }) });
    const page = (older?: unknown): Promise<Record<string, unknown>> => d.call("memory.call", { identity, method: "list", args: { limit: MEMORY_PAGE }, ...(older === undefined ? {} : { older }) });
    const list: Mem[] = [];
    const choose = (older: boolean): Thenable<Item | undefined> => vscode.window.showQuickPick<Item>([
      { label: t("ui.manage.add_add_a_memory"), action: "add" },
      { label: t("ui.manage.export_export_memory_to_a_file"), action: "export" },
      { label: t("ui.manage.cloud_download_import_memory_from_a"), action: "import" },
      { label: t("ui.manage.history_adopt_memory_from_another_workspace"), action: "adopt" },
      { label: "", kind: vscode.QuickPickItemKind.Separator, action: "mem" },
      ...list.map((m): Item => ({ label: `${m.verified ? "$(verified)" : "$(question)"} ${m.text.replace(/\s+/g, " ").slice(0, 80)}`, description: `${m.project === undefined ? "" : `${m.project} · `}${m.scope} · ${m.kind}`, detail: `${m.verified ? t("ui.manage.verified_by_you") : t("ui.manage.unverified_claim_from_confidence", { source: m.source, principal: m.principal, confidence: m.confidence })} · ${new Date(m.createdAtUnixMs).toLocaleString()}`, action: "mem", m })),
      // Typing searches only what is loaded, so this entry stays visible.
      ...(older ? [{ label: t("ui.manage.show_older_memories"), detail: t("ui.manage.only_the_newest_memories_are_listed", { count: list.length }), alwaysShow: true, action: "older" } satisfies Item] : []),
    ], { title: t("ui.manage.codemcp_memory_private_to_this_workspace"), placeHolder: list.length ? t("ui.manage.select_a_memory_to_edit_verify") : t("ui.manage.no_memories_yet") });
    let pick: Item | undefined;
    let older: unknown;
    do {
      const next = await page(older);
      list.push(...(next["memories"] as Mem[]));
      older = next["older"];
      pick = await choose(older !== undefined);
    } while (pick?.action === "older");
    if (!pick) return;
    const store = pick.m ? pick.m.store : await chooseStore();
    if (store === null) return;
    if (pick.action === "add") {
      const text = await vscode.window.showInputBox({ title: t("ui.manage.add_a_memory"), prompt: t("ui.manage.credentials_and_secrets_are_refused"), ignoreFocusOut: true });
      if (text) await mem("save", { text, kind: "fact", confidence: 1 }, store);
    } else if (pick.action === "export") {
      const doc = await exportMemory((method, args) => mem(method, args, store));
      const uri = await vscode.window.showSaveDialog({ title: t("ui.manage.export_codemcp_memory"), filters: { JSON: ["json"] }, saveLabel: t("common.export") });
      if (uri) await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(JSON.stringify(doc, null, 2)));
    } else if (pick.action === "import") {
      const picked = await vscode.window.showOpenDialog({ title: t("ui.manage.import_codemcp_memory"), canSelectMany: false, filters: { JSON: ["json"] }, openLabel: t("ui.manage.import") });
      const file = picked?.[0];
      if (!file) return;
      const bytes = await vscode.workspace.fs.readFile(file);
      if (bytes.byteLength > MAX_MEMORY_FILE_BYTES) throw new Error(t("ui.manage.the_file_is_too_large_to"));
      const doc = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
      const ok = await confirmPick(t("ui.manage.import_memories_into_this_workspace"), t("ui.manage.entries_are_re_checked_credentials_are"), t("ui.manage.import"));
      if (ok) {
        const r = await importMemory((method, args) => mem(method, args, store), doc);
        void vscode.window.showInformationMessage(t("ui.manage.codemcp_imported_memories_skipped", { imported: String(r["added"]), skipped: String(r["skipped"]) }));
      }
    } else if (pick.action === "adopt") {
      const picked = await vscode.window.showOpenDialog({ title: t("ui.manage.memory_database_of_the_previous_workspace"), canSelectMany: false, openLabel: t("ui.manage.adopt") });
      const file = picked?.[0];
      if (!file) return;
      const ok = await confirmPick(t("ui.manage.copy_durable_memories_from_that_database"), t("ui.manage.the_other_database_is_only_read"), t("ui.manage.adopt"));
      if (ok) {
        const r = await mem("adopt", { path: file.fsPath }, store);
        void vscode.window.showInformationMessage(t("ui.manage.codemcp_adopted_memories_skipped", { adopted: String(r["added"]), skipped: String(r["skipped"]) }));
      }
    } else if (pick.m) {
      const m = pick.m;
      const editLabel = t("ui.manage.edit_text");
      const verifyLabel = t("ui.manage.verify_as_correct");
      const deleteLabel = t("ui.manage.delete");
      const act = await vscode.window.showQuickPick([m.verified ? editLabel : verifyLabel, ...(m.verified ? [] : [editLabel]), deleteLabel], { title: m.text.slice(0, 80) });
      // Every change names the revision that was on screen: an entry that changed since is not verified, overwritten or deleted unseen.
      const change = async (method: "update" | "delete", args: Record<string, unknown>, revision = m.revision): Promise<void> => {
        try {
          await mem(method, { id: m.id, expectedRevision: revision, ...args }, store);
        } catch (e) {
          throw isStale(e) ? new Error(t("ui.manage.memory_changed")) : e;
        }
      };
      if (act === verifyLabel) await change("update", { verified: true, confidence: 1 });
      else if (act === editLabel) {
        const text = await vscode.window.showInputBox({ title: t("ui.manage.edit_memory_your_edit_makes_it"), value: m.text, ignoreFocusOut: true });
        if (!text || text === m.text) return;
        const edit = { text, verified: true, confidence: 1 };
        try {
          await mem("update", { id: m.id, expectedRevision: m.revision, ...edit }, store);
        } catch (e) {
          if (!isStale(e)) throw e;
          // What the person typed is kept: they see what is saved now and say whether theirs replaces it.
          const now = (await mem("get", { id: m.id }, store)) as unknown as Mem;
          if (await confirmPick(t("ui.manage.memory_changed_while_editing"), t("ui.manage.memory_changed_diff", { diff: diffText(now.text, text) }), t("ui.plans_vscode.save_my_text"))) await change("update", edit, now.revision);
        }
      } else if (act === deleteLabel) await change("delete", {});
    }
  };

  const skills = async (): Promise<void> => {
    const r = await d.call("skills.list", {});
    const list = r["skills"] as { name: string; description: string; scope: string; rootName?: string; location: string; shadows: string[]; userInvocable: boolean; disableModelInvocation: boolean }[];
    const problems = r["problems"] as { location: string; reason: string }[];
    const items: vscode.QuickPickItem[] = list.map((s) => ({ label: `$(book) ${s.name}`, description: `${s.scope} · ${s.rootName === undefined ? "" : `${s.rootName} · `}${s.location}${s.userInvocable ? "" : ` · ${t("ui.manage.hidden_from_menu")}`}${s.disableModelInvocation ? ` · ${t("ui.manage.manual_only")}` : ""}`, detail: `${s.description}${s.shadows.length ? `\n${t("ui.manage.hides_hides", { hides: s.shadows.join(", ") })}` : ""}` }));
    for (const p of problems) items.push({ label: `$(warning) ${p.location}`, description: t("ui.manage.not_loaded"), detail: p.reason });
    await vscode.window.showQuickPick(items, { title: t("ui.manage.codemcp_skills_project_overrides_personal_the"), placeHolder: items.length ? t("ui.manage.skills_found") : t("ui.manage.no_skills_found_in_github_skills") });
  };

  let channel: vscode.OutputChannel | undefined;
  const debugContext = async (): Promise<void> => {
    const r = await d.call("context.build", {});
    const ch = (channel ??= vscode.window.createOutputChannel("CodeMCP Context"));
    ch.clear();
    const sources = r["sources"] as { id: string; bytes: number; budget: number; truncated: boolean; cached: boolean; ms: number; origin: string }[];
    ch.appendLine(t("ui.manage.context_selection_of_bytes_dropped", { selection: String(r["totalBytes"]), value: String(r["maxBytes"]), dropped: (r["droppedSources"] as string[]).join(", ") || t("common.none") }));
    for (const s of sources) ch.appendLine(`- ${s.id}: ${t("ui.manage.bytes_budget_bytes", { bytes: s.bytes, budget: s.budget })}${s.truncated ? ` ${t("ui.manage.truncated")}` : ""}, ${s.cached ? t("ui.manage.cache_hit") : t("ui.manage.computed")}, ${t("common.value_ms", { value: s.ms })} — ${s.origin}`);
    ch.appendLine(`\n${t("ui.manage.what_an_mcp_client_receives_from")}\n`);
    ch.appendLine(String(r["text"]));
    ch.show(true);
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("codemcp.memory.manage", () => guarded(t("ui.manage.manage_memory"), manage)),
    vscode.commands.registerCommand("codemcp.skills.list", () => guarded(t("ui.manage.list_skills"), skills)),
    vscode.commands.registerCommand("codemcp.context.debug", () => guarded(t("ui.manage.build_the_context_preview"), debugContext)),
  );
}
