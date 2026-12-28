// The rules behind the `codemcp-plan:` editor files, free of `vscode` so they are testable (plan-fs.ts adapts them to the
// editor's FileSystemProvider). A plan is one Markdown file, `codemcp-plan:/<planId>.md`, whose content is the latest revision.
//   - Reading records which revision the editor buffer was loaded from.
//   - Saving sends that revision as `expectedRevision` to the plan store. The store's compare-and-swap, not the file's modification
//     time, is the authority: an agent that wrote a newer revision meanwhile makes the save fail with `PlanConflict`, and the
//     editor keeps the buffer as it was (a failed save never discards what was typed).
//   - `stat` reports the head revision's time and size, so the editor itself also notices a newer revision before it saves.
import { ProtocolError } from "@codemcp/protocol";
import { PLAN_ID, isConflict, parsePlanRead, type PlanCall, type PlanRead } from "./plans.js";

/** The URI scheme of plan files. */
export const PLAN_SCHEME = "codemcp-plan";

/** The plan id of a path like `/plan-0123456789ab.md`, or undefined. */
export function planIdOfPath(path: string): string | undefined {
  const m = /^\/(plan-[0-9a-f]{12})\.md$/.exec(path);
  return m && PLAN_ID.test(m[1]!) ? m[1] : undefined;
}

export const pathOfPlan = (planId: string): string => `/${planId}.md`;

/** The save was refused because the plan has a newer revision than the one the buffer was loaded from. */
export class PlanConflict extends Error {
  constructor(readonly planId: string, readonly loadedRevision: number | undefined) {
    super("the plan changed since this editor loaded it");
  }
}

/** The plan is not there (never existed, other workspace, deleted). */
export class PlanMissing extends Error {
  constructor(readonly planId: string) {
    super("no such plan");
  }
}

export interface PlanFileStat { size: number; mtime: number; ctime: number }

export class PlanDocuments {
  /** The revision each open file was last read at: what a save is checked against. */
  private readonly loaded = new Map<string, number>();
  /** The revision last shown beside each open file: what an explicit save on top of the latest revision is checked against. */
  private readonly compared = new Map<string, number>();

  constructor(private readonly call: PlanCall) {}

  private async head(planId: string): Promise<PlanRead> {
    let raw: Record<string, unknown>;
    try {
      raw = await this.call("read", { planId });
    } catch (e) {
      // The store says an unknown or foreign plan is an invalid request: to the editor it is a missing file. Anything else is a real failure.
      if (e instanceof ProtocolError && e.code === "InvalidRequest") throw new PlanMissing(planId);
      throw e;
    }
    const read = parsePlanRead(raw);
    if (!read) throw new PlanMissing(planId);
    return read;
  }

  async stat(planId: string): Promise<PlanFileStat> {
    const r = await this.head(planId);
    return { size: r.bodyBytes, mtime: r.createdAtUnixMs, ctime: r.plan.createdAtUnixMs };
  }

  /** The latest revision's exact text; the buffer opened from it is checked against this revision when saved. */
  async read(planId: string): Promise<{ text: string; revision: number }> {
    const r = await this.head(planId);
    this.loaded.set(planId, r.revision);
    return { text: r.body, revision: r.revision };
  }

  /** The latest text for a comparison. What the open buffer was loaded from stays as it is. */
  async latest(planId: string): Promise<{ text: string; revision: number }> {
    const r = await this.head(planId);
    this.compared.set(planId, r.revision);
    return { text: r.body, revision: r.revision };
  }

  /** The revision the buffer was loaded from, if it was. */
  loadedRevision(planId: string): number | undefined {
    return this.loaded.get(planId);
  }

  /** The revision the buffer was last compared with, if it was. */
  comparedRevision(planId: string): number | undefined {
    return this.compared.get(planId);
  }

  /** Forgets an open file (it was closed). */
  forget(planId: string): void {
    this.loaded.delete(planId);
    this.compared.delete(planId);
  }

  /** Saves `text` as a new revision on top of the one the buffer was loaded from. A newer head is a `PlanConflict`; nothing is written then. */
  write(planId: string, text: string): Promise<{ revision: number }> {
    return this.save(planId, text, this.loaded.get(planId));
  }

  /**
   * Saves `text` on top of the revision it was compared with, for a person who chose that (the only way on for a buffer the editor
   * restored after a window reload, whose own revision is not known). A head that moved since the comparison is still a `PlanConflict`.
   */
  writeOnCompared(planId: string, text: string): Promise<{ revision: number }> {
    return this.save(planId, text, this.compared.get(planId));
  }

  private async save(planId: string, text: string, expected: number | undefined): Promise<{ revision: number }> {
    if (expected === undefined) throw new PlanConflict(planId, undefined);
    try {
      const r = parsePlanRead(await this.call("user_edit", { planId, expectedRevision: expected, body: text }));
      if (!r) throw new Error("the plan store sent a revision this editor could not read");
      // The buffer now is that revision: the next save builds on it.
      this.loaded.set(planId, r.revision);
      this.compared.delete(planId);
      return { revision: r.revision };
    } catch (e) {
      if (isConflict(e)) throw new PlanConflict(planId, expected);
      throw e;
    }
  }
}
