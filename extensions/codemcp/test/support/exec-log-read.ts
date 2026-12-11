import type { ExecLogStore, LogInfo } from "../../src/workspace/exec-log.js";

/** The whole stored text of a log, assembled from its pages the way the viewer does; undefined for an unknown or removed id. */
export async function readLog(store: ExecLogStore, id: string, maxBytes?: number): Promise<{ info: LogInfo; text: string } | undefined> {
  const parts: string[] = [];
  let offset = 0;
  let epoch: number | undefined;
  for (;;) {
    const page = await store.readPage(id, { offset, ...(epoch !== undefined ? { epoch } : {}), ...(maxBytes !== undefined ? { maxBytes } : {}) });
    if (page === undefined) return undefined;
    parts.push(page.text);
    epoch = page.epoch;
    offset = page.next;
    if (page.eof) return { info: page.info, text: parts.join("") };
  }
}
