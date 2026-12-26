// The page's only contact with the host: it receives the model and can report ready or an action key, nothing else.
import { useEffect, useState } from "react";
import type { SidebarHostMessage, SidebarPageMessage, SidebarView } from "@/ui/presentation/sidebar-protocol";

interface VsCodeApi { postMessage(m: unknown): void }
declare function acquireVsCodeApi(): VsCodeApi;

const api: VsCodeApi = typeof acquireVsCodeApi === "function" ? acquireVsCodeApi() : { postMessage: () => undefined };
const post = (m: SidebarPageMessage): void => api.postMessage(m);

export const press = (key: string): void => post({ type: "action", key });

/** The model the host posted last; undefined until the first one arrives. */
export function useSidebarView(): SidebarView | undefined {
  const [view, setView] = useState<SidebarView>();
  useEffect(() => {
    const receive = (ev: MessageEvent<Partial<SidebarHostMessage> | null>): void => { if (ev.data?.type === "model" && ev.data.view) setView(ev.data.view); };
    window.addEventListener("message", receive);
    post({ type: "ready" });
    return () => window.removeEventListener("message", receive);
  }, []);
  return view;
}
