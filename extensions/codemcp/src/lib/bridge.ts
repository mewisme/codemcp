// The one place that talks to the extension host. `acquireVsCodeApi` may be called once per page; everything else receives the
// typed `send` and the state hooks. The page can send only the WebviewMessage shapes the host decodes (presentation/protocol.ts):
// it can never name a command, a gateway method, a path or a URL.
import type { WebviewMessage } from "@/ui/presentation/blocks";

interface VsCodeApi { postMessage(m: unknown): void; getState(): unknown; setState(s: unknown): void }
declare function acquireVsCodeApi(): VsCodeApi;

const api: VsCodeApi = typeof acquireVsCodeApi === "function"
  ? acquireVsCodeApi()
  : { postMessage: () => undefined, getState: () => undefined, setState: () => undefined };

export const send = (m: WebviewMessage): void => api.postMessage(m);
/** For the other pages (the form editor), which have their own message types and their own host decoder. */
export const post = (m: unknown): void => api.postMessage(m);
export const loadState = (): unknown => api.getState();
export const saveState = (s: unknown): void => api.setState(s);
