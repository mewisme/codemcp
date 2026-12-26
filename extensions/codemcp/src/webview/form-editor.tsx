import * as React from "react";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@/theme/globals.css";
import "@/theme/console.css";
import "@/theme/editor.css";
import "@/lib/nonce";
import { receive } from "@/lib/host-state";
import { post } from "@/lib/bridge";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { EditorState } from "@/ui/editors/protocol";
import { EditorApp } from "@/webview/editor/App";

let state: EditorState | undefined;
const listeners = new Set<() => void>();
window.addEventListener("message", (ev: MessageEvent<unknown>) => {
  const m = ev.data as { type?: unknown; state?: EditorState };
  if (m?.type === "editor.state" && m.state) {
    state = m.state;
    for (const l of [...listeners]) l();
  } else receive(ev.data);
});
const subscribe = (l: () => void): (() => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

function Root() {
  return (
    <TooltipProvider delayDuration={400}>
      <EditorApp state={React.useSyncExternalStore(subscribe, () => state)} />
    </TooltipProvider>
  );
}

const root = document.getElementById("app");
if (root) createRoot(root).render(<StrictMode><Root /></StrictMode>);
post({ type: "editor.ready" });
