// The only script of the approval detail page and the OAuth consent page: buttons, Escape and (consent only) the permission
// checkboxes and the countdown. The approval page posts exactly `{type:"decide", choice}`; the consent page posts exactly
// `{type:"decide", choice, scopes}`. The extension host decides whether a message counts. The page holds no data of its own.
import { tr } from "./i18n.js";
type Choice = "allowOnce" | "allowSession" | "deny" | "approve";
declare function acquireVsCodeApi(): { postMessage(m: { type: "decide"; choice: Choice; scopes?: string[] }): void };
const api = acquireVsCodeApi();
const consent = document.body.dataset["page"] === "oauth-consent";
const boxes = [...document.querySelectorAll<HTMLInputElement>("input[data-scope]")];
const approve = document.getElementById("approve");
let sent = false;
let expired = false;

function decide(choice: Choice): void {
  if (sent) return;
  if (choice === "approve" && (expired || !boxes.some((b) => b.checked))) return;
  sent = true;
  const scopes = choice === "approve" ? boxes.filter((b) => b.checked).map((b) => b.dataset["scope"] ?? "") : [];
  for (const b of document.querySelectorAll("button")) b.disabled = true;
  for (const b of boxes) b.disabled = true;
  api.postMessage(consent ? { type: "decide", choice, scopes } : { type: "decide", choice });
}

function syncApprove(): void {
  if (approve instanceof HTMLButtonElement && !sent) approve.disabled = expired || !boxes.some((b) => b.checked);
}

for (const b of document.querySelectorAll<HTMLButtonElement>("button[data-choice]")) {
  b.addEventListener("click", () => {
    const c = b.dataset["choice"];
    if (c === "allowOnce" || c === "allowSession" || c === "deny" || c === "approve") decide(c);
  });
}
// Control grants everything: while it is ticked every other box is ticked and locked.
const control = boxes.find((b) => b.dataset["scope"] === "control");
function syncControl(): void {
  if (!control) return;
  for (const b of boxes) if (b !== control) { if (control.checked) b.checked = true; b.disabled = control.checked; }
}
for (const b of boxes) b.addEventListener("change", () => { syncControl(); syncApprove(); });
syncControl();
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") decide("deny");
});

const countdown = document.getElementById("countdown");
if (consent) {
  syncApprove();
  const until = Number(countdown?.dataset["expires"] ?? "0");
  const tick = (): void => {
    const s = Math.max(0, Math.ceil((until - Date.now()) / 1000));
    if (countdown) countdown.textContent = s === 0 ? tr("0 s (expired)") : s >= 60 ? tr("{0} min {1} s", Math.floor(s / 60), String(s % 60).padStart(2, "0")) : tr("{0} s", s);
    if (s === 0) { expired = true; syncApprove(); clearInterval(timer); }
  };
  const timer = setInterval(tick, 1000);
}
