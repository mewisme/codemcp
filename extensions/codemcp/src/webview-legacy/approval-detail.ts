// The only script of the approval page, the OAuth consent page and the Telegram pairing review page. The page it runs in says
// which it is (`data-page`) and each mode refuses the other's messages:
//   - approval: posts exactly `{type:"decide", choice}` (allowOnce | allowSession | deny) and, for the "Open in Editor" and
//     "Open Diff" buttons, exactly `{type:"openPreview", previewId}`, which opens a read-only document and decides nothing;
//   - consent: posts exactly `{type:"decide", choice, scopes}` (approve | deny); it has no preview;
//   - telegram review: posts exactly `{type:"decide", choice}` (approve | deny); it has no preview, and Escape decides nothing
//     (closing a pairing review leaves the request pending; only the Deny button denies it).
// The extension host decides whether a message counts. The page holds no data of its own and shows a countdown that the host
// does not rely on.
import { t } from "./i18n.js";
type Choice = "allowOnce" | "allowSession" | "deny" | "approve";
type Outgoing = { type: "decide"; choice: Choice; scopes?: string[] } | { type: "openPreview"; previewId: string };
declare function acquireVsCodeApi(): { postMessage(m: Outgoing): void };
const api = acquireVsCodeApi();
const consent = document.body.dataset["page"] === "oauth-consent";
const telegram = document.body.dataset["page"] === "telegram-review";
const rebind = document.body.dataset["page"] === "oauth-rebind";
const boxes = [...document.querySelectorAll<HTMLInputElement>("input[data-scope]")];
const approve = document.getElementById("approve");
const choices: readonly string[] = consent || telegram || rebind ? ["approve", "deny"] : ["allowOnce", "allowSession", "deny"];
let sent = false;
let expired = false;

function decide(choice: Choice): void {
  if (sent || !choices.includes(choice)) return;
  if (choice === "approve" && (expired || (consent && !boxes.some((b) => b.checked)))) return;
  if ((choice === "allowOnce" || choice === "allowSession") && expired) return;
  sent = true;
  const scopes = choice === "approve" ? boxes.filter((b) => b.checked).map((b) => b.dataset["scope"] ?? "") : [];
  for (const b of document.querySelectorAll("button")) b.disabled = true;
  for (const b of boxes) b.disabled = true;
  api.postMessage(consent ? { type: "decide", choice, scopes } : { type: "decide", choice });
}

function syncApprove(): void {
  if (approve instanceof HTMLButtonElement && !sent) approve.disabled = expired || (consent && !boxes.some((b) => b.checked));
}

for (const b of document.querySelectorAll<HTMLButtonElement>("button[data-choice]")) {
  b.addEventListener("click", () => {
    const c = b.dataset["choice"];
    if (c === "allowOnce" || c === "allowSession" || c === "deny" || c === "approve") decide(c);
  });
}
if (!consent && !telegram && !rebind) {
  for (const b of document.querySelectorAll<HTMLButtonElement>("button[data-preview]")) {
    b.addEventListener("click", () => {
      const id = b.dataset["preview"] ?? "";
      if (!sent && /^[0-9a-f]{32}$/.test(id)) api.postMessage({ type: "openPreview", previewId: id });
    });
  }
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
  if (e.key === "Escape" && !telegram) decide("deny");
});
// The safe answer has the focus when the page opens.
document.querySelector<HTMLButtonElement>("button[data-choice='deny']")?.focus();

const countdown = document.getElementById("countdown");
syncApprove();
const until = Number(countdown?.dataset["expires"] ?? "0");
const tick = (): void => {
  const s = Math.max(0, Math.ceil((until - Date.now()) / 1000));
  if (countdown) countdown.textContent = s === 0 ? t("web.legacy.approval_detail.n_0_s_expired") : s >= 60 ? t("web.common.value_min_min_s", { value: Math.floor(s / 60), min: String(s % 60).padStart(2, "0") }) : t("web.common.value_s", { value: s });
  if (s === 0) {
    expired = true;
    syncApprove();
    for (const b of document.querySelectorAll<HTMLButtonElement>("button[data-choice='allowOnce'], button[data-choice='allowSession']")) b.disabled = true;
    if (timer !== undefined) clearInterval(timer);
  }
};
const timer = countdown ? setInterval(tick, 1000) : undefined;
