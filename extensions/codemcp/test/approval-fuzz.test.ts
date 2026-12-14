// Property-style hostility for what an approval or consent page, or a URI, can feed the host: random, oversized and
// prototype-polluting messages, hostile document paths and file names. Every case is checked against an oracle written from
// the contract (exact message shapes only; ids only the registry issued; paths only in the one accepted form), not from the code.
import { describe, expect, it } from "vitest";
import { pageCtx, said, shellOf } from "./support/decision.js";
import { DecisionGate, detailHtml, detailModel } from "../src/ui/approval-detail.js";
import type { ApprovalRequest } from "../src/ui/approvals.js";
import { ConsentGate } from "../src/ui/oauth-consent.js";
import { parseConsentRequest } from "../src/ui/oauth.js";
import { PreviewGate, SnapshotRegistry, safeName, snapshotIdOf, type PreviewSpec } from "../src/ui/approval-preview.js";
import { CONSENT } from "./support/oauth.js";

/** A small deterministic generator: failures reproduce from the seed. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;

const KEYS = ["type", "choice", "scopes", "previewId", "__proto__", "constructor", "toString", "uri", "extra", ""];
const STRINGS = ["decide", "openPreview", "allowOnce", "allowSession", "deny", "approve", "", " allowOnce", "allowOnce\0", "ALLOWONCE", "a".repeat(100_000), "\u202e", "../x", "%2e%2e%2f"];
function value(r: () => number, depth = 0): unknown {
  const k = r();
  if (k < 0.45) return pick(r, STRINGS);
  if (k < 0.55) return pick(r, [null, undefined, true, false, 0, -1, 1e308, NaN, Infinity]);
  if (k < 0.65 || depth > 2) return pick(r, [[], ["read"], ["control", "control"], ["read", 1], Array.from({ length: 100 }, () => "read")]);
  const o: Record<string, unknown> = {};
  for (let i = Math.floor(r() * 4); i > 0; i--) Object.defineProperty(o, pick(r, KEYS), { value: value(r, depth + 1), enumerable: true, configurable: true, writable: true });
  return o;
}
const message = (r: () => number): unknown => (r() < 0.1 ? pick(r, [null, undefined, "decide", 7, [], [{ type: "decide", choice: "allowOnce" }]]) : value(r));

const REQ: ApprovalRequest = {
  approvalId: "apr-1", fingerprint: "f".repeat(64), expiresAtUnixMs: 1, tool: "run_command", category: "execute", principal: "p", transport: "t", workspaceIdentity: "w", generation: 1,
  operationId: "op-1", summary: [], sessionScope: null, subject: null, preview: null,
} as unknown as ApprovalRequest;
const own = (m: unknown): Record<string, unknown> | undefined => (typeof m === "object" && m !== null && !Array.isArray(m) ? (m as Record<string, unknown>) : undefined);
const exactKeys = (m: Record<string, unknown>, keys: string[]): boolean => { const k = Object.keys(m).sort(); return k.length === keys.length && keys.every((x, i) => x === k[i]); };

describe("fuzz: what a page may post to the approval gates", () => {
  it("DecisionGate accepts exactly {type:'decide', choice} with an offered choice and nothing else, from the bound page only", () => {
    const r = rng(1);
    for (let i = 0; i < 4000; i++) {
      const m = message(r);
      const panel = {};
      const g = new DecisionGate({ ...REQ, sessionScope: "scope" } as ApprovalRequest, () => true);
      g.bind(panel);
      const o = own(m);
      const shouldAccept = o !== undefined && exactKeys(o, ["choice", "type"]) && o["type"] === "decide" && (o["choice"] === "allowOnce" || o["choice"] === "allowSession" || o["choice"] === "deny");
      expect(g.accept({}, m), `a stranger's message (seed 1, case ${i})`).toBeUndefined();
      expect(g.accept(panel, m), `case ${i}: ${JSON.stringify(m)?.slice(0, 120)}`).toBe(shouldAccept ? o!["choice"] : undefined);
      if (shouldAccept) expect(g.accept(panel, { type: "decide", choice: "allowOnce" }), "a second message never counts").toBeUndefined();
    }
  });

  it("DecisionGate never accepts allowSession when none was offered, nor Allow when only Deny is", () => {
    const panel = {};
    const noSession = new DecisionGate(REQ, () => true);
    noSession.bind(panel);
    expect(noSession.accept(panel, { type: "decide", choice: "allowSession" })).toBeUndefined();
    const denyOnly = new DecisionGate({ ...REQ, sessionScope: "s" } as ApprovalRequest, () => true, false);
    denyOnly.bind(panel);
    expect(denyOnly.accept(panel, { type: "decide", choice: "allowSession" })).toBeUndefined();
    expect(denyOnly.accept(panel, { type: "decide", choice: "allowOnce" })).toBeUndefined();
    expect(denyOnly.accept(panel, { type: "decide", choice: "deny" })).toBe("deny");
  });

  it("a getter or a polluted prototype on the message cannot change what is decided", () => {
    const panel = {};
    const g = new DecisionGate(REQ, () => true);
    g.bind(panel);
    const polluted = JSON.parse('{"type":"decide","choice":"deny","__proto__":{"choice":"allowOnce"}}') as unknown;
    expect(g.accept(panel, polluted), "an own __proto__ key is an extra field").toBeUndefined();
    expect(g.accept(panel, JSON.parse('{"type":"decide","choice":"deny"}'))).toBe("deny");
    const g2 = new DecisionGate(REQ, () => true);
    g2.bind(panel);
    let reads = 0;
    const sly = { type: "decide", get choice() { return reads++ === 0 ? "deny" : "allowOnce"; } };
    const out = g2.accept(panel, sly);
    expect(out === "deny" || out === undefined).toBe(true); // read once or refused, never the second value
  });

  it("PreviewGate opens only an id this request was given, in the exact message shape, however hostile the id", () => {
    const r = rng(2);
    const registry = new SnapshotRegistry();
    const mine = registry.add("mine", { action: "open", label: "o", name: "a.txt", languageId: "plaintext", text: "a" })!;
    const theirs = registry.add("theirs", { action: "open", label: "o", name: "b.txt", languageId: "plaintext", text: "b" })!;
    const stale = registry.add("mine", { action: "open", label: "o", name: "c.txt", languageId: "plaintext", text: "c" })!;
    registry.revoke("mine");
    const fresh = registry.add("mine", { action: "open", label: "o", name: "a.txt", languageId: "plaintext", text: "a" })!;
    const panel = {};
    const gate = new PreviewGate("mine", registry, () => true);
    gate.bind(panel);
    for (const bad of [theirs.previewId, stale.previewId, mine.previewId, theirs.previewId.toUpperCase(), ` ${fresh.previewId}`, `${fresh.previewId}\n`, fresh.previewId.slice(1), `${fresh.previewId}${fresh.previewId}`, "x".repeat(1_000_000), "../".repeat(40), fresh.previewId.replace(/./, "%")]) {
      expect(gate.accept(panel, { type: "openPreview", previewId: bad }), String(bad).slice(0, 40)).toBeUndefined();
    }
    for (let i = 0; i < 3000; i++) {
      const m = message(r);
      const o = own(m);
      const shaped = o !== undefined && exactKeys(o, ["previewId", "type"]) && o["type"] === "openPreview" && o["previewId"] === fresh.previewId;
      expect(gate.accept(panel, m)?.previewId, `case ${i}`).toBe(shaped ? fresh.previewId : undefined);
    }
    expect(gate.accept(panel, { type: "openPreview", previewId: fresh.previewId })?.previewId).toBe(fresh.previewId);
    registry.revoke("mine");
    expect(gate.accept(panel, { type: "openPreview", previewId: fresh.previewId }), "after the request ended").toBeUndefined();
  });

  it("ConsentGate grants only a duplicate-free subset of what the server offers, and answers once", () => {
    const req = parseConsentRequest({ ...CONSENT, expiresAtUnixMs: Date.now() + 60_000 });
    const offered = [...req.scopesAllowed];
    const r = rng(3);
    for (let i = 0; i < 3000; i++) {
      const m = message(r);
      const panel = {};
      const g = new ConsentGate(req, () => "ok");
      g.bind(panel);
      const o = own(m);
      const res = g.accept(panel, m);
      if (res === undefined) continue;
      expect(o !== undefined && exactKeys(o, ["choice", "scopes", "type"]) && o["type"] === "decide", `case ${i}`).toBe(true);
      expect(res.scopes.every((s) => offered.includes(s)), `granted ⊆ offered (${JSON.stringify(res.scopes)})`).toBe(true);
      if (!res.approve) expect(res.scopes).toEqual([]);
      expect(g.accept(panel, { type: "decide", choice: "approve", scopes: [offered[0]] })).toBeUndefined();
    }
    const g = new ConsentGate(req, () => "ok");
    const panel = {};
    g.bind(panel);
    for (const scopes of [[], ["nope"], [offered[0], offered[0]], ["__proto__"], Array.from({ length: 17 }, () => offered[0])]) {
      expect(g.accept(panel, { type: "decide", choice: "approve", scopes }), JSON.stringify(scopes).slice(0, 60)).toBeUndefined();
    }
  });
});

describe("fuzz: the codemcp-approval: document paths", () => {
  const HEX = "0123456789abcdef";
  const id = (r: () => number): string => Array.from({ length: 32 }, () => HEX[Math.floor(r() * 16)]).join("");
  const ACCEPT = /^\/[0-9a-f]{32}\/[A-Za-z0-9._-]{1,64}$/;

  it("snapshotIdOf answers only for /<32 hex>/<safe name>, whatever is done to a valid path", () => {
    const r = rng(4);
    const tricks = ["/..", "/../", "/./", "//", "\\", "%2f", "%2F", "%5c", "%00", "\0", "?x=1", "#h", " ", "\n", "..", "/", "\u2215", "\uff0f", "%2e%2e%2f"];
    for (let i = 0; i < 4000; i++) {
      let p = `/${id(r)}/${pick(r, ["a.txt", "run_command.sh", "before-x.rs", "x".repeat(64), "x".repeat(65)])}`;
      for (let k = Math.floor(r() * 3); k > 0; k--) {
        const at = Math.floor(r() * (p.length + 1));
        p = r() < 0.5 ? p.slice(0, at) + pick(r, tricks) + p.slice(at) : p.slice(0, at) + p.slice(at + 1 + Math.floor(r() * 3));
      }
      const got = snapshotIdOf(p);
      expect(got !== undefined, `${JSON.stringify(p)}`).toBe(ACCEPT.test(p));
      if (got !== undefined) expect(got).toBe(p.slice(1, 33));
    }
  });

  it("huge, empty and non-path inputs are refused without work", () => {
    for (const p of ["", "/", "x".repeat(1_000_000), `/${"a".repeat(1_000_000)}/x`, `/${"a".repeat(32)}/${"x".repeat(1_000_000)}`, `/${"A".repeat(32)}/x`, `/${"a".repeat(31)}/x`, `/${"a".repeat(33)}/x`, `/${"a".repeat(32)}`, `/${"a".repeat(32)}/`, `/${"a".repeat(32)}/a/b`, `/${"a".repeat(32)}/a b`]) {
      expect(snapshotIdOf(p), p.slice(0, 50)).toBeUndefined();
    }
  });

  it("every document a request registers has a path the provider will serve, for any file name in the proposal (long names, unicode, separators)", () => {
    const r = rng(5);
    const names = ["a.rs", "x".repeat(300) + ".ts", "dir/" + "y".repeat(80) + ".json", "..\\..\\evil name?.md", "\u202egnp.exe", "a b\0c.py", "日本語のファイル名.txt", ".hidden", "...", "."];
    const registry = new SnapshotRegistry();
    for (let i = 0; i < 400; i++) {
      const path = r() < 0.5 ? pick(r, names) : Array.from({ length: 1 + Math.floor(r() * 90) }, () => String.fromCodePoint(32 + Math.floor(r() * 0x2000))).join("");
      const base = path.split(/[\\/]/).pop() ?? "file";
      const name = safeName(path, "plaintext", base);
      expect(name, path.slice(0, 30)).toMatch(/^[A-Za-z0-9._-]{1,48}$/);
      expect(name.startsWith(".")).toBe(false);
      const spec: PreviewSpec = { action: "diff", label: "d", name, languageId: "plaintext", before: "a", after: "b" };
      const link = registry.add(`o${i}`, spec)!;
      const target = registry.item(`o${i}`, link.previewId)!;
      expect(target.action).toBe("diff");
      if (target.action !== "diff") continue;
      for (const snap of [target.before, target.after]) {
        const p = registry.pathOf(snap)!;
        expect(snapshotIdOf(p), `the document ${p} must resolve to its own snapshot`).toBe(snap);
        expect(registry.text(snapshotIdOf(p)!)).toBeDefined();
      }
      registry.revoke(`o${i}`);
      expect(registry.size).toBe(0);
    }
  });

  it("a revoked snapshot still names its path (so the tab can say it expired) but serves nothing, and an id is never served for another owner", () => {
    const registry = new SnapshotRegistry();
    const a = registry.add("a", { action: "open", label: "o", name: "a.txt", languageId: "plaintext", text: "secret of a" })!;
    const b = registry.add("b", { action: "open", label: "o", name: "b.txt", languageId: "plaintext", text: "secret of b" })!;
    expect(registry.item("a", b.previewId)).toBeUndefined();
    expect(registry.item("b", a.previewId)).toBeUndefined();
    const t = registry.item("a", a.previewId)!;
    const snapshot = t.action === "open" ? t.snapshot : "";
    const path = registry.pathOf(snapshot)!;
    registry.revoke("a");
    expect(registry.pathOf(snapshot)).toBe(path);
    expect(registry.text(snapshot)).toBeUndefined();
    expect(registry.item("a", a.previewId)).toBeUndefined();
    expect(registry.item("b", b.previewId)).toBeDefined();
  });
});

describe("fuzz: what the page shows of hostile text", () => {
  const ctx = pageCtx({ nonce: "N0NCE" });

  it("no control, escape, bidirectional or invisible character, and no markup, reaches the page raw, whatever the subject or a summary line says", () => {
    const hostile: number[] = [];
    for (let c = 0; c < 0xa0; c++) if ((c < 0x20 || c >= 0x7f) && c !== 0x0a && c !== 0x09 && c !== 0x0d) hostile.push(c); // newline, tab and carriage return are plain whitespace in HTML // C0 (including ESC for ANSI sequences and NUL) and C1
    hostile.push(0x200b, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069, 0xfeff);
    const text = hostile.map((c) => `a${String.fromCodePoint(c)}b`).join("|") + "\n\u001b[31mred\u001b[0m <script>alert(1)</script> \"quoted\" 'single' javascript:alert(1) data:text/html,<b>x</b> https://evil.example/login";
    const req = { ...REQ, tool: "edit_apply", category: "write", summary: [text, "<img src=x onerror=alert(1)>"] } as ApprovalRequest;
    const html = detailHtml(ctx, detailModel(req, { workspace: text, remote: text }, { kind: "proposal", id: "prop-1", text, stale: false }));
    for (const c of hostile) expect(html.includes(String.fromCodePoint(c)), `U+${c.toString(16)} is shown raw`).toBe(false);
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<b>x</b>");
    expect(html.match(/<script(?![^>]*application\/json)/g)).toHaveLength(1);
    expect(html).not.toMatch(/<(a|img|iframe|object|embed|form|input|svg|style)[\s>]/);
    expect(shellOf(html)).not.toContain("evil.example"); // the shell carries no text of the request
    expect(said(html)).toContain("⟦U+001B⟧");
  });
});
