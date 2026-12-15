import { describe, expect, it } from "vitest";
import { decisionHtml } from "../src/ui/decision-page.js";
import type { DecisionView } from "../src/ui/decision-model.js";
import { devCsp, devPageHtml, parseDevOrigin, setWebviewDevOrigin, webviewDevOrigin } from "../src/ui/webview-dev.js";

const view: DecisionView = {
  page: "approval", title: "Run <b>?", sections: [{ kind: "code", heading: "h", text: "</script><script>alert(1)</script>", diff: false }],
  actions: { deny: { label: "Deny" } }, countdown: { before: "", after: "", initial: "1s", expiresAtUnixMs: 1 }, footer: "", labels: { highRisk: "", askedFor: "" },
};
const ctx = { cspSource: "vscode-resource:", css: "c.css", icons: "i.css", js: "p.js", nonce: "NONCE" };

describe("webview dev origin", () => {
  it("accepts only a plain http loopback origin with a port", () => {
    for (const ok of ["http://127.0.0.1:5173", "http://localhost:3000", "http://[::1]:5173"]) expect(parseDevOrigin(ok)).toBe(ok);
    for (const bad of ["https://127.0.0.1:5173", "http://127.0.0.1", "http://127.0.0.1:5173/", "http://127.0.0.1:5173/x", "http://127.0.0.1:5173@evil.example:80", "http://evil.example:5173", "http://127.0.0.1:0", "http://127.0.0.1:70000", "http://127.0.0.1:5173 *", "*", "", undefined]) expect(parseDevOrigin(bad)).toBeUndefined();
  });

  it("is never on in a Production build, whatever the value", () => {
    expect(setWebviewDevOrigin("http://127.0.0.1:5173", false)).toBeUndefined();
    expect(webviewDevOrigin()).toBeUndefined();
  });

  it("names one origin in the CSP and keeps the strict rest", () => {
    const csp = devCsp("http://127.0.0.1:5173", "N");
    expect(csp).toContain("script-src 'nonce-N' http://127.0.0.1:5173");
    expect(csp).toContain("connect-src http://127.0.0.1:5173 ws://127.0.0.1:5173");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).not.toMatch(/unsafe-eval|unsafe-inline|\*/);
  });

  it("keeps the decision model inert in a dev page", () => {
    setWebviewDevOrigin("http://127.0.0.1:5173", true);
    try {
      const html = decisionHtml(ctx, view);
      expect(html).toContain('src="http://127.0.0.1:5173/src/webview/approval-detail.tsx"');
      expect(html).toContain('<meta property="csp-nonce" nonce="NONCE">');
      expect(html.match(/<\/script>/g)?.length).toBe(4); // preamble, model, client, entry: the model text cannot end its element early
      expect(html).toContain('data-page="approval"');
    } finally { setWebviewDevOrigin(undefined, true); }
    expect(decisionHtml(ctx, view)).toContain('src="p.js"');
  });

  it("escapes the shell text", () => {
    const html = devPageHtml({ origin: "http://127.0.0.1:5173", nonce: "N", lang: 'en"><x', title: "<t>", entry: "/e.tsx", body: "" });
    expect(html).not.toContain("<t>");
    expect(html).not.toContain('"><x');
  });
});
