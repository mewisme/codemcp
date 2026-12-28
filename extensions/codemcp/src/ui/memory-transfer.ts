// Export and import of a memory store. One message to the workspace host holds at most 1 MiB, and a store can be far larger, so both go
// in parts; the file is one document either way.
import { t } from "../i18n.js";

type Call = (method: "export" | "import" | "stats", args: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** The largest file an import reads: a full store (5000 entries) of the longest texts stays below it. */
export const MAX_MEMORY_FILE_BYTES = 256 * 1024 * 1024;
/** The store takes no more entries than this. */
const MAX_ENTRIES = 5000;
/** Bytes of entries in one part of an import. Every part is checked and saved in one go, in the editor's extension host. */
const PART_BYTES = 256 * 1024;

const HEAD = { format: "codemcp-memory", version: 1 } as const;

/** The whole store as one document. */
export async function exportMemory(call: Call): Promise<Record<string, unknown>> {
  const memories: unknown[] = [];
  let after: unknown;
  do {
    const page = await call("export", after === undefined ? {} : { after });
    memories.push(...page["memories"] as unknown[]);
    after = page["next"];
  } while (after !== undefined);
  return { ...HEAD, memories };
}

/**
 * Adds the entries of an exported document. The document is checked as a whole, and against the room in the store, before the
 * first entry is saved: an import that stopped halfway would add its entries twice when it is repeated.
 */
export async function importMemory(call: Call, doc: unknown): Promise<{ added: number; skipped: number }> {
  const { format, version, memories } = (doc ?? {}) as { format?: unknown; version?: unknown; memories?: unknown };
  if (format !== HEAD.format || version !== HEAD.version || !Array.isArray(memories)) throw new Error(t("ui.manage.not_a_memory_export"));
  if (memories.length > MAX_ENTRIES) throw new Error(t("ui.manage.too_many_memories", { max: MAX_ENTRIES }));
  const now = await call("stats", {});
  const free = Number(now["maxEntries"]) - Number(now["workspace"]) - Number(now["user"]);
  if (memories.length > free) throw new Error(t("ui.manage.memories_do_not_fit", { count: memories.length, free }));
  const total = { added: 0, skipped: 0 };
  let part: unknown[] = [];
  let bytes = 0;
  const send = async (): Promise<void> => {
    if (part.length === 0) return;
    const r = await call("import", { document: { ...HEAD, memories: part } });
    total.added += Number(r["added"]);
    total.skipped += Number(r["skipped"]);
    part = [];
    bytes = 0;
  };
  for (const entry of memories as unknown[]) {
    const size = Buffer.byteLength(JSON.stringify(entry));
    if (size > PART_BYTES) { total.skipped += 1; continue; } // longer than any text the store accepts
    if (bytes + size > PART_BYTES) await send();
    part.push(entry);
    bytes += size;
  }
  await send();
  return total;
}
