// The isolated decision pages: approval detail, OAuth consent, OAuth rebind and Telegram pairing review. The host builds the shell
// and embeds a JSON model of exactly what the page shows; this page renders it and can post only the shapes in
// approval/decision.ts. It decides nothing itself and holds no data of its own.
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@/theme/globals.css";
import "@/theme/console.css";
import "@/lib/nonce";
import { DecisionPage } from "@/webview/approval/DecisionPage";
import { DecisionController, type Outgoing } from "@/ui/decision-controller";
import type { DecisionView } from "@/ui/decision-model";

interface VsCodeApi { postMessage(m: Outgoing): void }
declare function acquireVsCodeApi(): VsCodeApi;

const api = acquireVsCodeApi();
const root = document.getElementById("app");
const raw = document.getElementById("model")?.textContent;
if (root && raw) {
  const view = JSON.parse(raw) as DecisionView;
  const controller = new DecisionController(view, (m) => { api.postMessage(m); });
  createRoot(root).render(<StrictMode><DecisionPage view={view} controller={controller} /></StrictMode>);
}