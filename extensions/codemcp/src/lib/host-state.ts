// Host snapshots: the Extension Host is authoritative for every page, shell, chip, permission and button. This store keeps the
// last accepted snapshot (a stale or replayed `seq` is ignored) and the last notice; React reads it with useSyncExternalStore.
import { useSyncExternalStore } from "react";
import type { HostMessage, Page, Shell } from "@/ui/presentation/blocks";
import type { FormPicked, FormResult } from "@/ui/forms/types";
import type { DialogOpen } from "@/ui/dialog-types";
import type { RoutingResult } from "@/ui/routing/types";

export interface Snapshot { shell: Shell; page: Page }
export interface Notice { id: number; level: "info" | "error"; text: string }
/** The dialog the host asked for, shown over the page until the host (or the person) settles it. `invalid` is the host's refusal of a typed value. */
export type OpenDialog = DialogOpen & { invalid?: string };

let dialog: OpenDialog | undefined;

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
const routingListeners = new Set<(r: RoutingResult) => void>();
export function onRoutingResult(l: (r: RoutingResult) => void): () => void { routingListeners.add(l); return () => { routingListeners.delete(l); }; }
export const useSnapshot = (): Snapshot | undefined => useSyncExternalStore(subscribe, () => snapshot);
export const useNotice = (): Notice | undefined => useSyncExternalStore(subscribe, () => notice);
export const useDialog = (): OpenDialog | undefined => useSyncExternalStore(subscribe, () => dialog);
/** Removes the dialog locally (the person answered it); the host settles it from the answer. */
export function dismissDialog(id: string): void {
  if (dialog?.id !== id) return;
  dialog = undefined;
  emit();
}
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
  else if (m.type === "dialog.open") {
    if (typeof m.id !== "string" || typeof m.title !== "string") return;
    dialog = m;
    emit();
  } else if (m.type === "dialog.invalid") {
    if (dialog?.id === m.id && dialog.kind === "input" && typeof m.text === "string") { dialog = { ...dialog, invalid: m.text }; emit(); }
  } else if (m.type === "dialog.close") dismissDialog(m.id);
  else if (m.type === "form.result") for (const l of [...formListeners]) l(m);
  else if (m.type === "routing.result" && typeof m.text === "string") for (const l of [...routingListeners]) l(m);
  else if (m.type === "form.picked" && typeof m.value === "string" && m.value.length <= 4096) for (const l of [...pickListeners]) l(m);
}
