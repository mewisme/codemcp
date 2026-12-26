import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@/theme/globals.css";
import "@/theme/sidebar.css";
import "@/lib/nonce";
import { App } from "@/webview/sidebar/App";

const root = document.getElementById("app");
if (root) createRoot(root).render(<StrictMode><App /></StrictMode>);
