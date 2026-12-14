import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modelOf, offered, pageCtx, said } from "./support/decision.js";
import { ProtocolError } from "@codemcp/protocol";
import { ReviewGate, TelegramReview, reviewHtml, reviewModel, type ReviewClient, type ReviewModel, type ReviewUi } from "../src/ui/telegram-review.js";
import { parsePairingRequest, type PairingRequest } from "../src/ui/telegram.js";
import { IDENTITY, REQUEST, WINDOW } from "./support/telegram.js";

const NOW = 10_000_000;
const TOKEN = "DECISION_TOKEN_must_never_be_shown";
const PAGE = pageCtx();
const req = (over: Partial<PairingRequest> = {}): PairingRequest => ({ ...(parsePairingRequest({ ...REQUEST, expiresAtMs: NOW + 60_000 }) as PairingRequest), ...over });

interface Panel { token: object; model: ReviewModel; closed: boolean; revealed: number; post(raw: unknown, from?: object): void; close(): void }

function rig(over: { noPage?: boolean; pending?: PairingRequest[]; reviewFails?: boolean; decideFails?: boolean } = {}) {
  const st = { panels: [] as Panel[], said: [] as string[], logs: [] as string[], decided: [] as unknown[], reviews: [] as string[], settled: 0, pending: over.pending ?? [req()] };
  const ui: ReviewUi = {
    openDetail: (model, onMessage, signal) => {
      if (over.noPage) throw new Error("webview unavailable");
      let end!: () => void;
      const closed = new Promise<void>((r) => { end = r; }); // the compile target predates Promise.withResolvers
      const panel: Panel = { token: {}, model, closed: false, revealed: 0, post: (raw, from) => onMessage(from ?? panel.token, raw), close: () => { panel.closed = true; end(); } };
      signal.addEventListener("abort", panel.close, { once: true });
      st.panels.push(panel);
      return { panel: panel.token, closed, reveal: () => { panel.revealed++; } };
    },
    say: (_l, t) => st.said.push(t),
  };
  const client: ReviewClient = {
    pairingPending: async () => st.pending,
    pairingReview: async (id) => { st.reviews.push(id); if (over.reviewFails) throw new ProtocolError("Conflict", "stale"); return { request: st.pending.find((r) => r.requestId === id) ?? req(), decisionToken: TOKEN }; },
    pairingDecide: async (id, token, approve) => { st.decided.push([id, token, approve]); if (over.decideFails) throw new ProtocolError("Conflict", `stale ${token}`); return { request: { ...req(), state: approve ? "approved" : "denied" } }; },
  };
  const review = new TelegramReview({ windowId: WINDOW, client, ui, now: () => Date.now(), log: (l) => st.logs.push(l), settled: () => { st.settled++; } });
  return { st, review };
}
const flush = async (): Promise<void> => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const changed = (over: { pending?: number; reviewWindow?: string | null } = {}) => ({ revision: 1, pending: 1, reviewWindow: WINDOW, ...over });
const decide = (choice: string): unknown => ({ type: "decide", choice });
const everything = (r: ReturnType<typeof rig>["st"]): string => JSON.stringify([r.panels.map((p) => p.model), r.said, r.logs]);

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
afterEach(() => { vi.useRealTimers(); });

describe("the review page", () => {
  it("shows who asked, as plain escaped text, with the device marked unavailable and no token", () => {
    const r = req({ identity: { ...IDENTITY, firstName: "<img src=x onerror=alert(1)>", lastName: "Eve\u202E", username: "evil\"name" } });
    const m = reviewModel(r, NOW);
    const html = reviewHtml(PAGE, m);
    expect(html).not.toContain("<img src=x");
    expect(said(html)).toContain("<img src=x onerror=alert(1)>"); // inert text in the model
    expect(html).not.toContain("\u202E");
    expect(said(html)).toContain("⟦U+202E⟧");
    expect(said(html)).toContain("Not available from Telegram");
    expect(said(html)).toContain("Telegram user ID");
    expect(said(html)).toContain("7000001");
    expect(said(html)).toContain("Private");
    expect(html).toContain("default-src 'none'");
    expect(html).toContain('data-page="telegram-review"');
    expect(html).not.toContain(TOKEN);
    // Deny is the default focus and the page says closing decides nothing.
    expect(offered(modelOf(html))).toEqual(["approve", "deny"]);
    expect(modelOf(html).footer).toContain("decides nothing");
    expect(m.device).toBe("Not available from Telegram");
  });
});

describe("the review gate", () => {
  const gate = (live: "ok" | "expired" | "stale" = "ok") => { const panel = {}; const g = new ReviewGate(() => live); g.bind(panel); return { g, panel }; };
  it("accepts exactly one well-formed message from the bound page", () => {
    const { g, panel } = gate();
    expect(g.accept(panel, decide("approve"))).toEqual({ approve: true });
    expect(g.accept(panel, decide("deny"))).toBeUndefined(); // second submit
  });
  it("refuses a forged shape, an unbound sender and a closed gate", () => {
    const { g, panel } = gate();
    const bad: unknown[] = [undefined, null, "decide", [], {}, { type: "decide" }, { type: "decide", choice: "maybe" }, { type: "decide", choice: "approve", extra: 1 }, { type: "decide", choice: "approve", scopes: ["read"] }, { type: "approve", choice: "approve" }, { type: "decide", choice: 1 }];
    for (const m of bad) expect(g.accept(panel, m), JSON.stringify(m)).toBeUndefined();
    expect(g.accept({}, decide("approve"))).toBeUndefined(); // another panel
    g.close();
    expect(g.accept(panel, decide("approve"))).toBeUndefined();
    const unbound = new ReviewGate(() => "ok");
    expect(unbound.accept(panel, decide("approve"))).toBeUndefined();
  });
  it("turns an approve or deny on an expired or stale request into a refusal, once", () => {
    const a = gate("expired");
    expect(a.g.accept(a.panel, decide("approve"))).toEqual({ refused: "expired" });
    const b = gate("stale");
    expect(b.g.accept(b.panel, decide("deny"))).toEqual({ refused: "stale" });
    expect(b.g.accept(b.panel, decide("deny"))).toBeUndefined();
  });
});

describe("pairing review flow", () => {
  it("opens the page only in the window the gateway named, and only while something is pending", async () => {
    const a = rig();
    await a.review.onChanged(changed({ reviewWindow: "other-window" }));
    await a.review.onChanged(changed({ reviewWindow: null }));
    await a.review.onChanged(changed({ pending: 0 }));
    await flush();
    expect(a.st.panels).toHaveLength(0);
    expect(a.st.reviews).toEqual([]);
    await a.review.onChanged(changed());
    await flush();
    expect(a.st.panels).toHaveLength(1);
    expect(a.st.reviews).toEqual(["req-1"]);
  });

  it("approve calls decide exactly once with the minted token, then closes the page", async () => {
    const { st, review } = rig();
    await review.onChanged(changed());
    await flush();
    const p = st.panels[0]!;
    p.post(decide("approve"));
    p.post(decide("approve"));
    p.post(decide("deny"));
    await flush();
    expect(st.decided).toEqual([["req-1", TOKEN, true]]);
    expect(p.closed).toBe(true);
    expect(st.said.join(" ")).toContain("Approved");
    expect(st.settled).toBeGreaterThan(0);
    expect(review.current()).toBeUndefined();
  });

  it("deny sends a deny decision once", async () => {
    const { st, review } = rig();
    await review.onChanged(changed());
    await flush();
    st.panels[0]!.post(decide("deny"));
    await flush();
    expect(st.decided).toEqual([["req-1", TOKEN, false]]);
  });

  it("closing the page, losing the gateway or an unopenable page decide nothing and never deny", async () => {
    const a = rig();
    await a.review.onChanged(changed());
    await flush();
    a.st.panels[0]!.close();
    await flush();
    expect(a.st.decided).toEqual([]);

    const b = rig();
    await b.review.onChanged(changed());
    await flush();
    b.review.cancelAll("gateway detached");
    await flush();
    expect(b.st.panels[0]!.closed).toBe(true);
    expect(b.st.decided).toEqual([]);

    const c = rig({ noPage: true });
    await c.review.onChanged(changed());
    await flush();
    expect(c.st.decided).toEqual([]);
    expect(c.st.said.join(" ")).toContain("stays pending");
  });

  it("does not decide when the request expires while the page is open, and refuses a late click", async () => {
    const { st, review } = rig();
    await review.onChanged(changed());
    await flush();
    const p = st.panels[0]!;
    vi.advanceTimersByTime(60_001);
    await flush();
    expect(p.closed).toBe(true);
    p.post(decide("approve"));
    await flush();
    expect(st.decided).toEqual([]);
    expect(st.said.join(" ")).toContain("expired");
  });

  it("refuses a click that arrives after expiry but before the timer ran", async () => {
    const { st, review } = rig();
    await review.onChanged(changed());
    await flush();
    vi.setSystemTime(NOW + 70_000); // timers did not fire, the clock moved on
    st.panels[0]!.post(decide("approve"));
    await flush();
    expect(st.decided).toEqual([]);
  });

  it("a message from another panel, a forged shape or a repeat after settle reaches nothing", async () => {
    const { st, review } = rig();
    await review.onChanged(changed());
    await flush();
    const p = st.panels[0]!;
    p.post(decide("approve"), {});
    p.post({ type: "decide", choice: "approve", scopes: ["read"] });
    p.post({ type: "decide", choice: "approve", requestId: "req-2" });
    await flush();
    expect(st.decided).toEqual([]);
    p.post(decide("approve"));
    await flush();
    expect(st.decided).toHaveLength(1);
  });

  it("a stale decision (the gateway says Conflict) is reported without the token and does not hang the queue", async () => {
    const { st, review } = rig({ decideFails: true });
    await review.onChanged(changed());
    await flush();
    st.panels[0]!.post(decide("approve"));
    await flush();
    expect(st.said.join(" ")).toContain("not applied");
    expect(everything(st)).not.toContain(TOKEN);
    expect(st.panels[0]!.closed).toBe(true);
  });

  it("a failed review (the gateway refused to mint a token) opens no page", async () => {
    const { st, review } = rig({ reviewFails: true });
    await review.onChanged(changed());
    await flush();
    expect(st.panels).toHaveLength(0);
    expect(st.said.join(" ")).toContain("could not be opened for review");
  });

  it("shows one page at a time, in order, and never opens a handled request again by itself", async () => {
    const two = [req(), req({ requestId: "req-2", identity: { ...IDENTITY, userId: "7000009", chatId: "7000009", firstName: "Bob" } })];
    const { st, review } = rig({ pending: two });
    await review.onChanged(changed({ pending: 2 }));
    await flush();
    expect(st.panels).toHaveLength(1);
    expect(st.panels[0]!.model.name).toBe("Alice Tester");
    st.panels[0]!.post(decide("deny"));
    await flush();
    expect(st.panels).toHaveLength(2);
    expect(st.panels[1]!.model.name).toBe("Bob Tester");
    // The first one was decided: another telegram.changed must not bring it back, nor the one that is open.
    st.pending = two;
    await review.onChanged(changed({ pending: 2 }));
    await flush();
    expect(st.panels).toHaveLength(2);
    expect(st.reviews).toEqual(["req-1", "req-2"]);
  });

  it("a page the owner closed is not reopened by itself, but Review in the Control Center reopens it (any window)", async () => {
    const { st, review } = rig();
    await review.onChanged(changed());
    await flush();
    st.panels[0]!.close();
    await flush();
    await review.onChanged(changed());
    await flush();
    expect(st.panels).toHaveLength(1);
    expect(await review.reviewRequest("req-1")).toBe(true);
    await flush();
    expect(st.panels).toHaveLength(2);
    // Reviewing an already open request only brings its page forward.
    expect(await review.reviewRequest("req-1")).toBe(true);
    expect(st.panels).toHaveLength(2);
    expect(st.panels[1]!.revealed).toBe(1);
    // A request the gateway no longer lists as pending says so and opens nothing.
    expect(await review.reviewRequest("req-404")).toBe(false);
    expect(st.said.join(" ")).toContain("no longer waiting");
  });

  it("the decision token is in no model, message, log or page", async () => {
    const { st, review } = rig();
    await review.onChanged(changed());
    await flush();
    st.panels[0]!.post(decide("approve"));
    await flush();
    expect(everything(st)).not.toContain(TOKEN);
    expect(reviewHtml(PAGE, st.panels[0]!.model)).not.toContain(TOKEN);
  });
});
