// Writes an export of the call history to a file, one gateway page at a time: neither side ever holds the whole history.
// Free of `vscode` so it is testable.
import { open } from "node:fs/promises";
import { t } from "../i18n.js";

type Json = Record<string, unknown>;
const records = (v: unknown): Json[] => (Array.isArray(v) ? (v as unknown[]).filter((x): x is Json => typeof x === "object" && x !== null) : []);

/** Appends the rest of a call whose stored content did not fit in the page before. */
function join(call: Json, rest: Json): void {
  const payloads = records(call["payloads"]);
  for (const p of records(rest["payloads"])) {
    const last = payloads.at(-1);
    if (last && last["kind"] === p["kind"]) last["text"] = `${String(last["text"])}${String(p["text"])}`;
    else payloads.push(p);
  }
  call["payloads"] = payloads;
}

/** Reads the export `params` asks for and writes it to `file`, which must not exist. Returns how many calls it holds. */
export async function writeExport(request: (method: string, payload: Json) => Promise<Json>, params: Json, file: string): Promise<number> {
  const out = await open(file, "wx", 0o600);
  try {
    let count = 0;
    /** The newest call read: written once the next one starts, because its content may go on in the next page. */
    let held: Json | undefined;
    const flush = async (): Promise<void> => {
      if (held) await out.write(`${count++ === 0 ? "" : ","}\n${JSON.stringify(held, null, 2)}`);
    };
    await out.write('{"calls": [');
    let cursor: unknown = null;
    for (;;) {
      const page = await request("trace.export", { ...params, exportCursor: cursor });
      for (const call of records(page["calls"])) {
        if (held && held["spanId"] === call["spanId"]) { join(held, call); continue; }
        await flush();
        held = call;
      }
      cursor = page["nextCursor"] ?? null;
      if (cursor !== null) continue;
      if (typeof page["manifest"] !== "object" || page["manifest"] === null) throw new Error(t("common.request_failed"));
      await flush();
      await out.write(`\n],\n"manifest": ${JSON.stringify(page["manifest"], null, 2)}}\n`);
      return count;
    }
  } finally {
    await out.close();
  }
}
