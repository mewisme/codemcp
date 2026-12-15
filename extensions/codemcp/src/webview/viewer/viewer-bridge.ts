// The one place the viewer page talks to the extension host. The page can send only the shapes the host decodes
// (ui/browser-viewer.ts `decodeViewerMessage`): it can never name a gateway method, a session, a stream, a path or a URL.
import type { ViewerPageMessage } from "@/ui/browser-viewer";

interface VsCodeApi { postMessage(m: unknown): void }
declare function acquireVsCodeApi(): VsCodeApi;

const api: VsCodeApi = typeof acquireVsCodeApi === "function" ? acquireVsCodeApi() : { postMessage: () => undefined };

export const send = (m: ViewerPageMessage): void => api.postMessage(m);
