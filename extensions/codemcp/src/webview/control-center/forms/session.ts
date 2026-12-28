// The page's one set of form drafts, wired to the host bridge: saves and cancels are sent from here, the host's answer is applied
// here, and the drafts are kept in the page's saved state. Forms hold no secrets.
import { useSyncExternalStore } from "react";
import { loadState, saveState, send } from "@/lib/bridge";
import { announce, onFormResult } from "@/lib/host-state";
import { FormsStore } from "@/webview/control-center/forms/logic";

export const formsStore = new FormsStore();

/** Re-renders the caller whenever any draft changed. */
export const useFormsVersion = (): number => useSyncExternalStore(formsStore.subscribe, formsStore.version);

const saved: unknown = loadState();
formsStore.restore(typeof saved === "object" && saved !== null ? Reflect.get(saved, "drafts") : undefined);

let timer: number | undefined;
/** The page's saved state: the section and the drafts. */
function persist(): void {
  clearTimeout(timer);
  timer = window.setTimeout(() => {
    timer = undefined;
    const prev: unknown = loadState();
    saveState({ ...(typeof prev === "object" && prev !== null ? (prev as object) : {}), drafts: formsStore.snapshot() });
  }, 150);
}
formsStore.onPersist(persist);

onFormResult((r) => {
  const n = formsStore.applyResult(r);
  if (n) announce(n.level, n.text);
});

window.addEventListener("beforeunload", () => { if (formsStore.hasUnsavedEdits()) persist(); });

export function submitForm(formId: string, mode: "all" | "nonConflicting"): void {
  const out = formsStore.prepareSubmit(formId, mode);
  if (out.kind === "submit") send(out.message);
}

/** Writes the default over a stored value the host could not use; the other edits of the form stay drafts. */
export function repairField(formId: string, fieldId: string): void {
  const out = formsStore.prepareRepair(formId, fieldId);
  if (out.kind === "submit") send(out.message);
}

export function cancelForm(formId: string): void {
  if (formsStore.cancel(formId)) send({ type: "form.cancel", formId });
}
