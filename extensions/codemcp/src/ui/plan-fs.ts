// The editor side of plan files (rules in plan-documents.ts): `codemcp-plan:/<planId>.md` is a FileSystemProvider over the plan
// store, so a plan opens, edits and saves like any Markdown file. A save becomes a new revision only if the plan's head is still
// the revision the editor loaded; otherwise the save fails, the buffer stays exactly as typed, and the error offers to compare
// with the latest revision (and then to save on top of it) or to reload it. The store's compare-and-swap decides, not the file's modification time (the time and
// size `stat` reports only let the editor notice a newer revision before it tries).
import * as vscode from "vscode";
import { PLAN_SCHEME, PlanConflict, PlanMissing, pathOfPlan, planIdOfPath, type PlanDocuments } from "./plan-documents.js";
import { t } from "../i18n.js";

/** Read-only view of the latest revision: the left side of a comparison with the edited buffer. */
export const PLAN_LATEST_SCHEME = "codemcp-plan-latest";

export const planUri = (planId: string): vscode.Uri => vscode.Uri.from({ scheme: PLAN_SCHEME, path: pathOfPlan(planId) });

const noPermissions = (uri: vscode.Uri): vscode.FileSystemError => vscode.FileSystemError.NoPermissions(t("ui.plan_fs.plans_are_created_and_deleted_in_the_control_center_and_by_agents", { path: uri.path }));

export class PlanFileSystem implements vscode.FileSystemProvider {
  private readonly changed = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.changed.event;

  constructor(private readonly docs: PlanDocuments, private readonly onConflict: (e: PlanConflict) => void) {}

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => undefined);
  }

  private idOf(uri: vscode.Uri): string {
    const id = planIdOfPath(uri.path);
    if (id === undefined) throw vscode.FileSystemError.FileNotFound(uri);
    return id;
  }

  private fail(uri: vscode.Uri, e: unknown): never {
    if (e instanceof vscode.FileSystemError) throw e;
    if (e instanceof PlanMissing) throw vscode.FileSystemError.FileNotFound(uri);
    throw vscode.FileSystemError.Unavailable(e instanceof Error ? e.message : t("common.request_failed"));
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    if (uri.path === "/" || uri.path === "") return { type: vscode.FileType.Directory, ctime: 0, mtime: 0, size: 0 };
    try {
      const s = await this.docs.stat(this.idOf(uri));
      return { type: vscode.FileType.File, ctime: s.ctime, mtime: s.mtime, size: s.size };
    } catch (e) {
      return this.fail(uri, e);
    }
  }

  readDirectory(): [string, vscode.FileType][] {
    return [];
  }

  createDirectory(uri: vscode.Uri): void {
    throw noPermissions(uri);
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    try {
      return new TextEncoder().encode((await this.docs.read(this.idOf(uri))).text);
    } catch (e) {
      return this.fail(uri, e);
    }
  }

  async writeFile(uri: vscode.Uri, content: Uint8Array): Promise<void> {
    const planId = this.idOf(uri);
    try {
      await this.docs.write(planId, new TextDecoder("utf-8").decode(content));
    } catch (e) {
      if (e instanceof PlanConflict) {
        this.onConflict(e);
        throw vscode.FileSystemError.Unavailable(e.loadedRevision === undefined ? t("ui.plan_fs.your_edits_are_based_on_an_unknown_revision") : t("ui.plan_fs.the_plan_changed_since_you_opened_it_your_edits_are_kept_compare_or_reload"));
      }
      this.fail(uri, e);
    }
    this.changed.fire([{ type: vscode.FileChangeType.Changed, uri }]);
  }

  delete(uri: vscode.Uri): void {
    throw noPermissions(uri);
  }

  rename(oldUri: vscode.Uri): void {
    throw noPermissions(oldUri);
  }

  dispose(): void {
    this.changed.dispose();
  }
}

/** The latest revision of a plan as a read-only document (the other side of a comparison with the edited buffer). */
export class PlanLatestContent implements vscode.TextDocumentContentProvider {
  constructor(private readonly docs: PlanDocuments) {}

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const id = planIdOfPath(uri.path);
    return id === undefined ? "" : (await this.docs.latest(id)).text;
  }
}
