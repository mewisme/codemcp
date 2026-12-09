// The approval detail page's only script: the three buttons and Escape. It posts exactly `{type:"decide", choice}`; the
// extension host decides whether that message counts. The page holds no data of its own.
declare function acquireVsCodeApi(): { postMessage(m: { type: "decide"; choice: "allowOnce" | "allowSession" | "deny" }): void };
const api = acquireVsCodeApi();
let sent = false;

function decide(choice: "allowOnce" | "allowSession" | "deny"): void {
  if (sent) return;
  sent = true;
  for (const b of document.querySelectorAll("button")) b.disabled = true;
  api.postMessage({ type: "decide", choice });
}

for (const b of document.querySelectorAll<HTMLButtonElement>("button[data-choice]")) {
  b.addEventListener("click", () => {
    const c = b.dataset["choice"];
    if (c === "allowOnce" || c === "allowSession" || c === "deny") decide(c);
  });
}
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") decide("deny");
});
