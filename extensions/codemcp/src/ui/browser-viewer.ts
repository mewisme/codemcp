// The live view of one browser session: the rules between the gateway's window-only `viewer.*` methods and the viewer page. Free of
// `vscode` and of the DOM, so the state machine is testable. What it guarantees:
//   - a frame is forwarded to the page only if it belongs to THIS stream and is newer than the last one; it is never stored, logged
//     or put in any state, and a page that was not told about a frame is never asked to acknowledge it;
//   - the next frame is requested from the gateway only when the page confirmed the last one (backpressure end to end);
//   - what the gateway says of a stream before its answer to the open names it (the first frame can be faster) is replayed then;
//   - input reaches the gateway only while the person holds exclusive control, one request at a time, a burst of pointer moves
//     collapsed to the newest, and never more than MAX_QUEUE events waiting (a pointer move makes room before a click or a key is refused)
//     plus as many releases, since a lost release would leave a key or a button held in the page;
//   - the stream is closed (and with it the control) the moment the viewer is suspended, closed or the gateway goes away, and a
//     gateway "ended" is shown with its reason, never hidden.
import { ProtocolError } from "@codemcp/protocol";
import { SESSION_ID, TAB_ID } from "./browser-hub.js";

export const MAX_QUEUE = 32;
/** Events of streams not known yet that are kept while an open is pending: more than the streams a window may have can send unconfirmed. */
const MAX_EARLY = 16;
/** The longest text one input event carries (the gateway takes no more); a longer paste goes as several. */
const MAX_TEXT = 256;
/** How often a running view asks which tabs the session has, so a tab opened meanwhile can be chosen. */
const TAB_POLL_MS = 5000;
/** What the person's window asks for; the gateway caps each again. */
export const VIEW_REQUEST = { fps: 8, width: 960, height: 600, quality: 60 } as const;

export type ViewerPhase = "starting" | "streaming" | "headed" | "ended" | "unavailable";
export type ViewerMode = "headless" | "headed" | "unknown";
export const END_REASONS = ["closed", "session_closed", "tab_closed", "window_closed", "workspace_changed", "stalled", "gateway_gone", "failed"] as const;
export type EndReason = (typeof END_REASONS)[number];
const isEndReason = (v: unknown): v is EndReason => typeof v === "string" && (END_REASONS as readonly string[]).includes(v);
/** What the person should be told about the last thing that did not work: fixed codes, never text from the page or the gateway. */
export const NOTICES = ["agent_busy", "other_viewer", "frame_too_large", "input_refused", "control_failed", "unavailable_here"] as const;
export type ViewerNotice = (typeof NOTICES)[number];

export interface ViewerState {
  phase: ViewerPhase;
  sessionId: string;
  mode: ViewerMode;
  tabs: string[];
  tab: string;
  controlling: boolean;
  notice: ViewerNotice | undefined;
  reason: EndReason | undefined;
  /** Tabs the gateway said are still open once the view ended or could not start: 0 means no session is left to watch; undefined means not verified. */
  remaining: number | undefined;
}

/** One input event as the page describes it, in frame pixels; the gateway validates it again. `modifiers`: 1 Alt, 2 Control, 4 Shift, 8 Meta. */
export type PageInput =
  | { type: "move"; x: number; y: number; modifiers?: number }
  | { type: "down"; x: number; y: number; button: number; modifiers?: number }
  | { type: "up"; x: number; y: number; button: number; modifiers?: number }
  | { type: "wheel"; x: number; y: number; dx: number; dy: number; modifiers?: number }
  | { type: "key"; down: boolean; key: string; code: string; keyCode: number; text?: string }
  | { type: "text"; text: string };

export interface ViewerSink {
  state(s: ViewerState): void;
  /** A frame for the page to draw and acknowledge. `data` is the picture; the sink must not keep or log it. */
  frame(f: { seq: number; width: number; height: number; data: string }): void;
}

export interface ViewerDeps {
  request(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  sink: ViewerSink;
  log(line: string): void;
}

const obj = (v: unknown): Record<string, unknown> | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const str = (v: unknown, max: number): string | undefined => (typeof v === "string" && v.length <= max ? v : undefined);
const int = (v: unknown): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined);
const isRelease = (ev: PageInput): boolean => ev.type === "up" || (ev.type === "key" && !ev.down);
const reasonOf = (e: unknown): ViewerNotice => {
  const code = e instanceof ProtocolError ? e.code : undefined;
  return code === "RateLimited" ? "agent_busy" : code === "Conflict" ? "other_viewer" : "control_failed";
};
const tabsOf = (info: Record<string, unknown>): string[] => (Array.isArray(info["tabIds"]) ? info["tabIds"].flatMap((x) => (typeof x === "string" && TAB_ID.test(x) ? [x] : [])).slice(0, 32) : []);
/** `text` in parts of at most MAX_TEXT units, never cutting a surrogate pair. */
function parts(text: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length;) {
    let end = Math.min(i + MAX_TEXT, text.length);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
    out.push(text.slice(i, end));
    i = end;
  }
  return out;
}

export class ViewerController {
  private st: ViewerState;
  private stream: string | undefined;
  private lastSeq = 0;
  private awaiting: number | undefined;
  /** What arrived while an open is pending, the newest of each kind per stream; undefined when none is. Holds a picture only until the answer. */
  private early: Map<string, { method: string; payload: Record<string, unknown> }> | undefined;
  private opening: Promise<void> | undefined;
  /** Bumped by every open and every stop: an answer that comes back after a newer decision is ignored. */
  private epoch = 0;
  private queue: PageInput[] = [];
  private sending = false;
  private disposed = false;
  private tabTimer: NodeJS.Timeout | undefined;

  constructor(private readonly d: ViewerDeps, sessionId: string) {
    if (!SESSION_ID.test(sessionId)) throw new Error("not a session id");
    this.st = { phase: "starting", sessionId, mode: "unknown", tabs: [], tab: "", controlling: false, notice: undefined, reason: undefined, remaining: undefined };
  }

  state(): ViewerState { return this.st; }

  private set(patch: Partial<ViewerState>): void {
    this.st = { ...this.st, ...patch };
    if (!this.disposed) this.d.sink.state(this.st);
  }

  /** Learns how the session runs and, when it has no window, starts the stream. Safe to call again after `suspend`. */
  start(tab?: string): Promise<void> {
    if (this.opening === undefined) {
      // A stop meanwhile forgets this open, so the next start begins its own; an old one that settles late must not erase it.
      const opening: Promise<void> = this.open(tab).finally(() => { if (this.opening === opening) this.opening = undefined; });
      this.opening = opening;
    }
    return this.opening;
  }

  /** Starts again a view that ended or could not start; a running one is left alone. */
  async restart(): Promise<void> {
    if (this.st.phase !== "ended" && this.st.phase !== "unavailable") return;
    await this.stop();
    await this.start(this.st.tab !== "" ? this.st.tab : undefined);
  }

  private async open(tab: string | undefined): Promise<void> {
    if (this.disposed) return;
    const epoch = ++this.epoch;
    this.set({ phase: "starting", notice: undefined, reason: undefined, remaining: undefined, controlling: false });
    let info: Record<string, unknown>;
    try {
      info = await this.d.request("viewer.info", { sessionId: this.st.sessionId });
    } catch (e) {
      // InvalidRequest: the gateway has no such session for this window. Any other failure says nothing about the session.
      if (epoch === this.epoch) this.set({ phase: "unavailable", notice: "unavailable_here", remaining: e instanceof ProtocolError && e.code === "InvalidRequest" ? 0 : undefined });
      this.d.log(`viewer: the session could not be read: ${e instanceof Error ? e.message : "error"}`);
      return;
    }
    if (epoch !== this.epoch) return;
    const tabs = tabsOf(info);
    const active = str(info["activeTabId"], 32) ?? "";
    // The active tab may be one that stopped working and is not listed any more.
    const wanted = tab !== undefined && tabs.includes(tab) ? tab : tabs.includes(active) ? active : (tabs[0] ?? "");
    const mode: ViewerMode = info["mode"] === "headless" ? "headless" : info["mode"] === "headed" ? "headed" : "unknown";
    if (info["status"] === "closing") { this.set({ phase: "ended", mode, tabs, tab: wanted, reason: "session_closed", remaining: 0 }); return; }
    if (tabs.length === 0) { this.set({ phase: "unavailable", mode, tabs, tab: wanted, remaining: 0 }); return; }
    if (mode !== "headless") { this.set({ phase: mode === "headed" ? "headed" : "unavailable", mode, tabs, tab: wanted }); return; }
    const early = this.early = new Map<string, { method: string; payload: Record<string, unknown> }>();
    try {
      const out = await this.d.request("viewer.open", { sessionId: this.st.sessionId, ...(wanted !== "" ? { tabId: wanted } : {}), ...VIEW_REQUEST });
      const id = str(out["streamId"], 64);
      if (id === undefined) throw new Error("no stream");
      if (epoch !== this.epoch) { void this.d.request("viewer.close", { streamId: id }).catch(() => undefined); return; }
      this.stream = id;
      this.lastSeq = 0;
      this.awaiting = undefined;
      this.early = undefined;
      this.set({ phase: "streaming", mode, tabs, tab: str(out["tabId"], 32) ?? wanted });
      this.watchTabs();
      for (const e of early.values()) this.handleEvent(e.method, e.payload);
    } catch (e) {
      if (epoch === this.epoch) this.set({ phase: "unavailable", mode, tabs, tab: wanted, notice: "unavailable_here" });
      this.d.log(`viewer: the live view did not start: ${e instanceof Error ? e.message : "error"}`);
    } finally {
      if (this.early === early) this.early = undefined;
    }
  }

  private watchTabs(): void {
    clearTimeout(this.tabTimer);
    this.tabTimer = setTimeout(() => { void this.refreshTabs(); }, TAB_POLL_MS);
  }

  private async refreshTabs(): Promise<void> {
    const stream = this.stream;
    if (stream === undefined) return;
    try {
      const tabs = tabsOf(await this.d.request("viewer.info", { sessionId: this.st.sessionId }));
      if (this.stream === stream && tabs.join() !== this.st.tabs.join()) this.set({ tabs });
    } catch { /* the list stays as it is until the next turn */ }
    if (this.stream === stream) this.watchTabs();
  }

  /** A `viewer.*` event from the gateway; anything not for this stream is ignored. */
  handleEvent(method: string, payload: Record<string, unknown>): void {
    if (this.disposed) return;
    if (this.early !== undefined) {
      const key = `${method} ${str(payload["streamId"], 64) ?? ""}`;
      if (this.early.has(key) || this.early.size < MAX_EARLY) this.early.set(key, { method, payload });
      return;
    }
    if (this.stream === undefined || payload["streamId"] !== this.stream) return;
    switch (method) {
      case "viewer.frame": {
        const seq = int(payload["seq"]);
        const width = int(payload["width"]);
        const height = int(payload["height"]);
        const data = payload["data"];
        if (seq === undefined || width === undefined || height === undefined || typeof data !== "string") return;
        // A frame that is not newer, or that arrives while the page still holds an unconfirmed one, is not shown.
        if (seq <= this.lastSeq || this.awaiting !== undefined) return;
        this.lastSeq = seq;
        this.awaiting = seq;
        // A picture fits again.
        if (this.st.notice === "frame_too_large") this.set({ notice: undefined });
        this.d.sink.frame({ seq, width, height, data });
        return;
      }
      case "viewer.state": {
        const notice = payload["notice"];
        const next: Partial<ViewerState> = { controlling: payload["controlling"] === true };
        if (notice === "frame_too_large") next.notice = "frame_too_large";
        else if (typeof notice === "string") next.notice = "input_refused";
        this.set(next);
        return;
      }
      case "viewer.ended": {
        const reason = payload["reason"];
        this.finish(isEndReason(reason) ? reason : "failed");
        return;
      }
    }
  }

  /** The page drew the frame: the gateway may capture the next one. */
  async ack(seq: number): Promise<void> {
    if (this.stream === undefined || this.awaiting !== seq) return;
    this.awaiting = undefined;
    try { await this.d.request("viewer.ack", { streamId: this.stream, seq }); } catch { /* the stream ended meanwhile: "ended" tells the page */ }
  }

  async control(on: boolean): Promise<void> {
    const stream = this.stream;
    if (stream === undefined || this.st.phase !== "streaming") return;
    if (!on) this.queue = [];
    try {
      await this.d.request("viewer.control", { streamId: stream, on });
      if (this.stream === stream) this.set({ controlling: on, notice: undefined });
    } catch (e) {
      if (this.stream === stream) this.set({ controlling: on ? false : this.st.controlling, notice: reasonOf(e) });
    }
  }

  /** How many input events wait for the gateway. */
  queued(): number { return this.queue.length; }

  /** Queues one input event for the gateway (only while the person holds control). */
  input(ev: PageInput): void {
    if (this.stream === undefined || !this.st.controlling) return;
    const last = this.queue[this.queue.length - 1];
    if (ev.type === "text" && ev.text.length > MAX_TEXT) {
      // All of a long text or none of it: a paste cut short is worse than one that is refused.
      const texts = parts(ev.text);
      if (this.queue.length + texts.length > MAX_QUEUE) { this.set({ notice: "input_refused" }); return; }
      for (const text of texts) this.queue.push({ type: "text", text });
    } else if (ev.type === "move" && last?.type === "move") this.queue[this.queue.length - 1] = ev;
    else if (this.queue.length >= MAX_QUEUE) {
      // Full: the oldest pointer move or wheel step goes to make room; when only clicks, keys and texts are waiting, the new event is refused unless it is a release.
      const i = this.queue.findIndex((q) => q.type === "move" || q.type === "wheel");
      if (i >= 0) this.queue.splice(i, 1);
      else if (!isRelease(ev) || this.queue.length >= 2 * MAX_QUEUE) { this.set({ notice: "input_refused" }); return; }
      this.queue.push(ev);
    } else this.queue.push(ev);
    void this.drain();
  }

  private async drain(): Promise<void> {
    if (this.sending) return;
    this.sending = true;
    try {
      for (let next = this.queue.shift(); next !== undefined && this.stream !== undefined && this.st.controlling; next = this.queue.shift()) {
        // A new click, key or text outdates the last refusal; if this one is refused too, the gateway says so again.
        if (this.st.notice === "input_refused" && next.type !== "move" && !isRelease(next)) this.set({ notice: undefined });
        try { await this.d.request("viewer.input", { streamId: this.stream, input: next }); } catch { this.set({ notice: "input_refused" }); this.queue = []; }
      }
    } finally {
      this.sending = false;
    }
  }

  /** Switches the watched tab: the stream is closed and a new one opened on that tab. */
  async switchTab(tab: string): Promise<void> {
    if (!TAB_ID.test(tab) || !this.st.tabs.includes(tab) || tab === this.st.tab) return;
    await this.stop();
    await this.start(tab);
  }

  async focusWindow(): Promise<void> {
    try { await this.d.request("viewer.focus", { sessionId: this.st.sessionId, ...(this.st.tab !== "" ? { tabId: this.st.tab } : {}) }); } catch { this.set({ notice: "unavailable_here" }); }
  }

  /** Closes the stream (releasing control with it) but keeps the viewer: `start` opens it again. */
  async stop(): Promise<void> {
    this.epoch++;
    const stream = this.stream;
    this.opening = undefined;
    clearTimeout(this.tabTimer);
    this.early = undefined;
    this.stream = undefined;
    this.awaiting = undefined;
    this.queue = [];
    if (this.st.controlling) this.set({ controlling: false });
    if (stream !== undefined) await this.d.request("viewer.close", { streamId: stream }).catch(() => undefined);
  }

  /** The panel is hidden: nothing is captured for a page nobody sees. */
  async suspend(): Promise<void> {
    if (this.st.phase === "streaming" || this.opening !== undefined) { await this.stop(); this.set({ phase: "starting" }); }
  }

  /** The gateway went away: its streams are gone with it. */
  detached(): void {
    this.finish("gateway_gone");
  }

  private finish(reason: EndReason): void {
    this.epoch++;
    clearTimeout(this.tabTimer);
    this.early = undefined;
    this.stream = undefined;
    this.awaiting = undefined;
    this.queue = [];
    this.set({ phase: "ended", controlling: false, reason, notice: undefined, remaining: reason === "session_closed" ? 0 : undefined });
    // Without a gateway or in another workspace there is nothing to ask; "session closed" needs no asking.
    if (reason !== "session_closed" && reason !== "gateway_gone" && reason !== "workspace_changed") void this.verifyRemaining();
  }

  /** Asks what is left of the session after its view ended, so the page only offers to reconnect to a tab that exists. */
  private async verifyRemaining(): Promise<void> {
    const epoch = this.epoch;
    let info: Record<string, unknown>;
    try {
      info = await this.d.request("viewer.info", { sessionId: this.st.sessionId });
    } catch (e) {
      if (epoch === this.epoch && e instanceof ProtocolError && e.code === "InvalidRequest") this.set({ remaining: 0 });
      return;
    }
    if (epoch !== this.epoch) return;
    // The tab that just closed may still be listed for a moment.
    const tabs = tabsOf(info).filter((id) => this.st.reason !== "tab_closed" || id !== this.st.tab);
    this.set({ remaining: info["status"] === "closing" ? 0 : tabs.length });
  }

  /** The panel closed: unsubscribe cleanly and never talk to the page again. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    await this.stop();
    this.disposed = true;
  }
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && Math.abs(v) < 1e6 ? v : undefined);
const only = (o: object, keys: string[]): boolean => Object.keys(o).every((k) => keys.includes(k));

export type ViewerPageMessage =
  | { type: "ready" }
  | { type: "ack"; seq: number }
  | { type: "control"; on: boolean }
  | { type: "input"; input: PageInput }
  | { type: "tab"; tab: string }
  | { type: "focus" }
  | { type: "retry" }
  | { type: "close" }
  | { type: "browser" };

/** Strict decoder of what the page may send: the exact shape or nothing. */
export function decodeViewerMessage(raw: unknown): ViewerPageMessage | undefined {
  const o = obj(raw);
  if (!o) return undefined;
  switch (o["type"]) {
    case "ready": return only(o, ["type"]) ? { type: "ready" } : undefined;
    case "focus": return only(o, ["type"]) ? { type: "focus" } : undefined;
    case "retry": return only(o, ["type"]) ? { type: "retry" } : undefined;
    case "close": return only(o, ["type"]) ? { type: "close" } : undefined;
    case "browser": return only(o, ["type"]) ? { type: "browser" } : undefined;
    case "ack": { const seq = int(o["seq"]); return only(o, ["type", "seq"]) && seq !== undefined ? { type: "ack", seq } : undefined; }
    case "control": return only(o, ["type", "on"]) && typeof o["on"] === "boolean" ? { type: "control", on: o["on"] } : undefined;
    case "tab": { const tab = str(o["tab"], 32); return only(o, ["type", "tab"]) && tab !== undefined && TAB_ID.test(tab) ? { type: "tab", tab } : undefined; }
    case "input": {
      const i = obj(o["input"]);
      const input = i ? decodeInput(i) : undefined;
      return only(o, ["type", "input"]) && input ? { type: "input", input } : undefined;
    }
    default: return undefined;
  }
}

function decodeInput(i: Record<string, unknown>): PageInput | undefined {
  const x = num(i["x"]);
  const y = num(i["y"]);
  const m = i["modifiers"] === undefined ? 0 : int(i["modifiers"]);
  if (m === undefined || m > 15) return undefined;
  const mods = m === 0 ? {} : { modifiers: m };
  switch (i["type"]) {
    case "move": return only(i, ["type", "x", "y", "modifiers"]) && x !== undefined && y !== undefined ? { type: "move", x, y, ...mods } : undefined;
    case "down":
    case "up": {
      const b = int(i["button"]);
      return only(i, ["type", "x", "y", "button", "modifiers"]) && x !== undefined && y !== undefined && b !== undefined && b <= 2 ? { type: i["type"], x, y, button: b, ...mods } : undefined;
    }
    case "wheel": {
      const dx = num(i["dx"]);
      const dy = num(i["dy"]);
      return only(i, ["type", "x", "y", "dx", "dy", "modifiers"]) && x !== undefined && y !== undefined && dx !== undefined && dy !== undefined ? { type: "wheel", x, y, dx, dy, ...mods } : undefined;
    }
    case "key": {
      const key = str(i["key"], 32);
      const code = str(i["code"], 32);
      const keyCode = int(i["keyCode"]);
      const text = i["text"] === undefined ? undefined : str(i["text"], 8);
      return only(i, ["type", "down", "key", "code", "keyCode", "text"]) && typeof i["down"] === "boolean" && key !== undefined && code !== undefined && keyCode !== undefined && keyCode < 1024 && (i["text"] === undefined || text !== undefined)
        ? { type: "key", down: i["down"], key, code, keyCode, ...(text !== undefined ? { text } : {}) }
        : undefined;
    }
    case "text": { const text = str(i["text"], 1_000_000); return only(i, ["type", "text"]) && text !== undefined ? { type: "text", text } : undefined; }
    default: return undefined;
  }
}

/** The messages the host sends to the page. */
export type ViewerHostMessage =
  | { type: "state"; state: ViewerState }
  | { type: "frame"; seq: number; width: number; height: number; data: string };
