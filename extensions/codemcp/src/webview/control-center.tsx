import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@/theme/globals.css";
import "@/theme/console.css";
import "@/lib/nonce";
import { receive } from "@/lib/host-state";
import { send } from "@/lib/bridge";
import { App } from "@/webview/control-center/App";

window.addEventListener("message", (ev: MessageEvent<unknown>) => receive(ev.data));
const root = document.getElementById("app");
if (root) createRoot(root).render(<StrictMode><App /></StrictMode>);
send({ type: "ready" });