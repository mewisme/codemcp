// Host snapshots: the Extension Host is authoritative for every page, shell, chip, permission and button. This store keeps the
// last accepted snapshot (a stale or replayed `seq` is ignored) and the last notice; React reads it with useSyncExternalStore.
import { useSyncExternalStore } from "react";
import type { HostMessage, Page, Shell } from "@/ui/presentation/blocks";
import type { FormPicked, FormResult } from "@/ui/forms/types";

export interface Snapshot { shell: Shell; page: Page }
export interface Notice { id: number; level: "info" | "error"; text: string }

let snapshot: Snapshot | undefined;
let notice: Notice | undefined;
let lastSeq = 0;
let noticeId = 0;
const listeners = new Set<() => void>();
const formListeners = new Set<(r: FormResult) => void>();
const emit = (): void => { for (const l of [...listeners]) l(); };
const subscribe = (l: () => void): (() => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

const pickListeners = new Set<(p: FormPicked) => void>();
export function onFormPicked(l: (p: FormPicked) => void): () => void { pickListeners.add(l); return () => { pickListeners.delete(l); }; }
export function onFormResult(l: (r: FormResult) => void): () => void { formListeners.add(l); return () => { formListeners.delete(l); }; }
export const useSnapshot = (): Snapshot | undefined => useSyncExternalStore(subscribe, () => snapshot);
export const useNotice = (): Notice | undefined => useSyncExternalStore(subscribe, () => notice);
export function announce(level: Notice["level"], text: string): void {
  const id = ++noticeId;
  notice = { id, level, text };
  emit();
  setTimeout(() => { if (notice?.id === id) { notice = undefined; emit(); } }, 9000);
}

/** Feeds one raw `message` event; anything that is not a known host message is dropped. */
export function receive(data: unknown): void {
  if (typeof data !== "object" || data === null) return;
  const m = data as HostMessage;
  if (m.type === "state") {
    if (typeof m.seq !== "number" || m.seq <= lastSeq) return;
    lastSeq = m.seq;
    snapshot = { shell: m.shell, page: m.page };
    emit();
  } else if (m.type === "notice") announce(m.level, m.text);
  else if (m.type === "form.result") for (const l of [...formListeners]) l(m);
  else if (m.type === "form.picked" && typeof m.value === "string" && m.value.length <= 4096) for (const l of [...pickListeners]) l(m);
}
