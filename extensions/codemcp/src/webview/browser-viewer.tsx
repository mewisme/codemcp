// The live view of one browser session: draws the frames the host streams to this tab and carries the person's pointer and keyboard
// back while they hold control. It decides nothing and holds no data of its own; it can post only the shapes in ui/browser-viewer.ts.
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@/theme/globals.css";
import "@/theme/console.css";
import "@/lib/nonce";
import { ViewerPage } from "@/webview/viewer/ViewerPage";
import { receive } from "@/webview/viewer/viewer-state";
import { send } from "@/webview/viewer/viewer-bridge";

window.addEventListener("message", (ev: MessageEvent<unknown>) => { receive(ev.data); });
const root = document.getElementById("app");
if (root) createRoot(root).render(<StrictMode><ViewerPage /></StrictMode>);
send({ type: "ready" });
