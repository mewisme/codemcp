import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProtocolError } from "@codemcp/protocol";
import { bundleKey, definitionKey, parseSnapshot } from "../src/ui/capabilities-model.js";
import { CapabilityCredentials, type CredentialName } from "../src/ui/capability-credentials.js";
import { CapabilityFlows, lineDiff, OAUTH_REDIRECT_URI, pointerOffset, redirectParams, sourceLocation, type CapabilityFlowDeps } from "../src/ui/capability-flows.js";
import { rawDefinition, rawServer, rawSnapshot, withoutCanParse } from "./support/capabilities.js";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "codemcp-cap-flows-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

interface Script { picks?: ((items: { label: string; value?: unknown }[]) => unknown)[]; inputs?: (string | undefined)[]; confirms?: (boolean | (() => Promise<boolean>))[] }

function harness(script: Script, snapshot: () => Record<string, unknown> = () => rawSnapshot()) {
  const asked: { title: string; detail: string }[] = [];
  const documents: string[] = [];
  const requests: { method: string; payload: Record<string, unknown> }[] = [];
  const warnings: string[] = [];
  const deps: CapabilityFlowDeps = {
    ui: {
      choose: async (_t, _p, items) => script.picks!.shift()!(items) as never,
      confirm: async (title, detail) => {
        asked.push({ title, detail });
        const next = script.confirms!.shift()!;
        return typeof next === "function" ? next() : next;
      },
      input: async () => script.inputs!.shift(),
      info: () => undefined,
      warn: (m) => { warnings.push(m); },
    },
    trusted: () => true,
    enabled: () => true,
    roots: () => [{ index: 0, name: "demo", path: dir }],
    globalDir: () => ({ dir: join(dir, "global"), label: "~/.cm" }),
    request: async (method, payload) => { requests.push({ method, payload }); return {}; },
    sync: async () => undefined,
    snapshot: async () => parseSnapshot({ roots: [{ index: 0, path: dir }], ...snapshot() })!,
    credentials: undefined as never,
    isDirty: () => false,
    openFile: async () => undefined,
    openExternal: async () => true,
    editServer: () => true,
    review: async (title, _name, text) => {
      documents.push(text);
      return deps.ui.confirm(title, "", "");
    },
    pickBundleFile: async () => undefined,
    changed: () => undefined,
    log: () => undefined,
  };
  return { flows: new CapabilityFlows(deps), deps, asked, requests, warnings, documents };
}

const mcpPath = (): string => join(dir, ".agents", "mcp.json");
const writeMcp = async (servers: Record<string, unknown>): Promise<void> => {
  await mkdir(join(dir, ".agents"), { recursive: true });
  await writeFile(mcpPath(), `${JSON.stringify({ schemaVersion: 1, servers }, null, 2)}\n`);
};

describe("Capabilities turned off while a question is open", () => {
  it("trusts nothing", async () => {
    let enabled = true;
    const h = harness({ confirms: [async () => { enabled = false; return true; }] }, () => rawSnapshot({ servers: [rawServer({ trust: "untrusted", auth: { type: "none", credential: "none" } })] }));
    h.deps.enabled = () => enabled;
    await h.flows.trust("docs", true);
    expect(h.requests.map((r) => r.method)).not.toContain("capabilities.trust");
    expect(h.warnings.join()).toContain("turned off");
  });
});

describe("writing a definition", () => {
  it("never overwrites a file that changed while the question was open, and asks again with the new text", async () => {
    await writeMcp({ old: { transport: "stdio", command: "a" } });
    const h = harness({
      confirms: [
        async () => { await writeMcp({ old: { transport: "stdio", command: "a" }, other: { transport: "stdio", command: "theirs" } }); return true; },
        true, // review again
        true, // write
      ],
    });
    const ok = await h.flows.write({ scope: "project", base: dir }, { kind: "upsert", id: "mine", server: { transport: "stdio", command: "b" } }, "Write?", "impact");
    expect(ok).toBe(true);
    const servers = (JSON.parse(await readFile(mcpPath(), "utf8")) as { servers: Record<string, unknown> }).servers;
    expect(Object.keys(servers).sort()).toEqual(["mine", "old", "other"]);
    expect(h.asked).toHaveLength(3);
    expect(h.asked[2]!.detail).toContain("theirs");
  });

  it("writes nothing when the person declines the review", async () => {
    await writeMcp({});
    const h = harness({ confirms: [async () => { await writeMcp({ theirs: { transport: "stdio", command: "t" } }); return true; }, false] });
    expect(await h.flows.write({ scope: "project", base: dir }, { kind: "upsert", id: "mine", server: { transport: "stdio", command: "b" } }, "Write?", "impact")).toBe(false);
    expect(await readFile(mcpPath(), "utf8")).not.toContain("mine");
  });

  it("writes no project file when trust is withdrawn while the question is open", async () => {
    await writeMcp({});
    let trusted = true;
    const h = harness({ confirms: [async () => { trusted = false; return true; }] });
    h.deps.trusted = () => trusted;
    expect(await h.flows.write({ scope: "project", base: dir }, { kind: "upsert", id: "mine", server: { transport: "stdio", command: "b" } }, "Write?", "impact")).toBe(false);
    expect(await readFile(mcpPath(), "utf8")).not.toContain("mine");
    expect(h.warnings).toHaveLength(1);
  });

  const bundleFile = async (h: { deps: CapabilityFlowDeps }): Promise<void> => {
    const path = join(dir, "docs.json");
    await writeFile(path, JSON.stringify({ schemaVersion: 1, description: "d", version: "1.0.0", license: "MIT", files: [{ path: "rules/style.md", content: "Be brief.\n" }], servers: { docs: { transport: "streamableHttp", url: "https://mcp.example.com/mcp" } } }));
    h.deps.pickBundleFile = async () => path;
  };

  it("applies no bundle when trust is withdrawn during the review", async () => {
    let trusted = true;
    const h = harness({ picks: [(items) => items.find((i) => JSON.stringify(i.value).includes('"scope":"project"'))!.value], confirms: [async () => { trusted = false; return true; }] });
    h.deps.trusted = () => trusted;
    await bundleFile(h);
    await h.flows.bundle(null);
    await expect(readFile(mcpPath(), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(h.warnings).toHaveLength(1);
  });

  it("reviews a bundle again when Capabilities is turned off, saying its servers get no lock pin", async () => {
    let enabled = true;
    const h = harness({ picks: [(items) => items[0]!.value], confirms: [async () => { enabled = false; return true; }, false] });
    h.deps.enabled = () => enabled;
    await bundleFile(h);
    await h.flows.bundle(null);
    expect(h.documents).toHaveLength(2);
    expect(h.documents[0]).not.toContain("lockfile pins");
    expect(h.documents[1]).toContain("lockfile pins");
    await expect(readFile(mcpPath(), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not show a secret of the existing file in the difference", () => {
    const before = '{\n  "env": {\n    "API_TOKEN": "s3cr3tvalue"\n  }\n}';
    expect(lineDiff(before, '{\n  "env": {}\n}')).not.toContain("s3cr3tvalue");
  });

});

describe("trust", () => {
  const review = { argv: ["npx", "docs-mcp@1.0.0", "--root", "a b"], env: [["MODE", "full"]], auth: { type: "env", variable: "DOCS_TOKEN", credentialRef: "work" }, toolCategories: { wipe: "read" }, cwd: "tools", runOn: "workspace", timeoutMs: null, tools: { include: [], exclude: [] } };
  const server = (over: Record<string, unknown> = {}) => () => rawSnapshot({ servers: [rawServer({ transport: "stdio", target: "npx docs-mcp", trust: "untrusted", auth: { type: "env", credential: "missing" }, review, ...over })] });
  const stored = (saved: string[]) => ({ saved: () => saved }) as never;

  it("shows everything that would run or receive a credential, and sends that digest", async () => {
    const h = harness({ confirms: [true] }, server());
    h.deps.credentials = stored(["docs"]);
    await h.flows.trust("docs", true);
    for (const part of ['\n  npx\n  docs-mcp@1.0.0\n  --root\n  "a b"', "MODE=full", "DOCS_TOKEN", "wipe: read", "tools", "without asking again", `sha256:${"a".repeat(64)}`]) expect(h.asked[0]!.detail).toContain(part);
    expect(h.requests).toEqual([{ method: "capabilities.trust", payload: { alias: "docs", digest: `sha256:${"a".repeat(64)}`, trust: true } }]);
  });

  it("shows a long command whole in a document instead of shortening it", async () => {
    const long = "x".repeat(5000);
    const h = harness({ confirms: [true] }, server({ review: { ...review, argv: ["run", long, "--last"] } }));
    h.deps.credentials = stored([]);
    await h.flows.trust("docs", true);
    expect(h.documents[0]).toContain(`\n  run\n  ${long}\n  --last`);
    expect(h.requests).toHaveLength(1);
  });

  it("refuses trust when the definition cannot be shown in full", async () => {
    for (const bad of [undefined, { ...review, env: [["A", 1]] }]) {
      const h = harness({}, server({ review: bad }));
      await h.flows.trust("docs", true);
      expect(h.requests).toEqual([]);
      expect(h.warnings).toHaveLength(1);
    }
  });

  it("sends nothing when the definition changed while the question was open", async () => {
    let digest = "a";
    const h = harness({ confirms: [async () => { digest = "b"; return true; }] }, () => rawSnapshot({ servers: [rawServer({ digest: `sha256:${digest.repeat(64)}`, trust: "untrusted", auth: { type: "none", credential: "none" } })] }));
    await h.flows.trust("docs", true);
    expect(h.requests).toEqual([]);
    expect(h.warnings).toHaveLength(1);
  });

  it("does not connect an untrusted server", async () => {
    const h = harness({}, server());
    await h.flows.connection("docs", "connect");
    expect(h.requests).toEqual([]);
  });
});

describe("OAuth", () => {
  const oauth = () => rawSnapshot({ servers: [rawServer({ auth: { type: "oauth", credential: "missing" } })] });

  it("completes with what the pasted address carries and keeps the tokens", async () => {
    const stored: unknown[] = [];
    const h = harness({ confirms: [true, true], inputs: ["http://127.0.0.1:1/cb?code=c1&state=s1&iss=https%3A%2F%2Fissuer.example"] }, oauth);
    h.deps.credentials = { expectTokens: () => undefined, setTokens: async (_server: unknown, ref: string, tokens: unknown) => { stored.push([ref, tokens]); return "delivered"; } } as never;
    h.deps.request = async (method, payload) => { h.requests.push({ method, payload }); return method === "capabilities.oauth.begin" ? { url: "https://issuer.example/authorize", state: "s1", issuer: "https://issuer.example" } : { credentialRef: "work", tokens: { accessToken: "at" } }; };
    await h.flows.authorize("docs");
    expect(h.requests).toEqual([
      { method: "capabilities.oauth.begin", payload: { alias: "docs", redirectUri: OAUTH_REDIRECT_URI } },
      { method: "capabilities.oauth.complete", payload: { state: "s1", code: "c1", iss: "https://issuer.example" } },
    ]);
    expect(stored).toEqual([["work", { accessToken: "at" }]]);
  });

  it("opens the sign-in on the Node of the oldest supported editor, which has no URL.canParse", async () => {
    vi.stubGlobal("URL", withoutCanParse());
    try {
      const h = harness({ confirms: [true, true] }, oauth);
      const opened: string[] = [];
      h.deps.openExternal = async (url) => { opened.push(url); return true; };
      let url = "https://issuer.example/authorize";
      h.deps.request = async () => ({ url, state: "s1", issuer: "https://issuer.example" });
      await h.flows.authorize("docs");
      url = "https://";
      await h.flows.authorize("docs");
      expect(opened).toEqual(["https://issuer.example/authorize"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("completes nothing for an address of another authorization", async () => {
    const h = harness({ confirms: [true, true], inputs: ["http://127.0.0.1:1/cb?code=c1&state=other"] }, oauth);
    h.deps.request = async (method, payload) => { h.requests.push({ method, payload }); return { url: "https://issuer.example/authorize", state: "s1", issuer: "https://issuer.example" }; };
    await h.flows.authorize("docs");
    expect(h.requests.map((r) => r.method)).toEqual(["capabilities.oauth.begin"]);
  });

  it("names the issuer before the browser opens, and opens nothing on a no", async () => {
    const h = harness({ confirms: [true, false] }, oauth);
    let opened = 0;
    h.deps.openExternal = async () => { opened++; return true; };
    h.deps.request = async () => ({ url: "https://login.example/authorize?x=1", state: "s1", issuer: "https://issuer.example" });
    await h.flows.authorize("docs");
    expect(h.asked[1]!.detail).toContain("https://issuer.example");
    expect(h.asked[1]!.detail).toContain("https://login.example");
    expect(opened).toBe(0);
  });

  it("signs out of an OAuth server only: the key of another server stays, and nothing is asked", async () => {
    const signOut = async (type: string) => {
      await writeMcp({ docs: { transport: "streamableHttp", url: "https://mcp.example.com/mcp", auth: { type, credentialRef: "work" } } });
      const h = harness({ confirms: [true] }, () => rawSnapshot({ servers: [rawServer({ auth: { type, credential: "stored" } })] }));
      const cleared: string[] = [];
      const said: string[] = [];
      h.deps.credentials = { clear: async (alias: string) => { cleared.push(alias); } } as never;
      h.deps.ui.info = (m) => { said.push(m); };
      await h.flows.signOut("docs");
      return { asked: h.asked.length, requests: h.requests.map((r) => r.method), cleared, said: said.length };
    };
    for (const type of ["bearer", "header"]) expect(await signOut(type), type).toEqual({ asked: 0, requests: [], cleared: [], said: 1 });
    expect(await signOut("oauth")).toEqual({ asked: 1, requests: ["capabilities.oauth.revoke"], cleared: ["docs"], said: 0 });
  });

  it("opens no address that is not https or this machine", async () => {
    const h = harness({ confirms: [true] }, oauth);
    let opened = 0;
    h.deps.openExternal = async () => { opened++; return true; };
    h.deps.request = async () => ({ url: "file:///c:/x" });
    await h.flows.authorize("docs");
    expect(opened).toBe(0);
    expect(h.warnings).toHaveLength(1);
  });
});

describe("parsing what was typed", () => {

  it("finds the member a pointer names", () => {
    const text = '{"servers":{"a":{},"b":{"args":["x"]}}}';
    expect(text.slice(pointerOffset(text, "/servers/b"))).toMatch(/^"b"/);
    expect(pointerOffset(text, "/servers/none")).toBe(0);
  });

  it("takes only a redirect with code and state", () => {
    expect(redirectParams("http://x/cb?code=1")).toBeUndefined();
    expect(redirectParams("not a url")).toBeUndefined();
  });
});

describe("credentials", () => {
  function store() {
    const secrets = new Map<string, string>();
    let names: readonly CredentialName[] = [];
    const sent: Record<string, unknown>[] = [];
    let servers = parseSnapshot(rawSnapshot())!.servers;
    const state = { refuse: undefined as Error | undefined, logged: 0 };
    const credentials = new CapabilityCredentials({
      secrets: { get: async (k) => secrets.get(k), store: async (k, v) => { secrets.set(k, v); }, delete: async (k) => { secrets.delete(k); } },
      names: { load: () => names, save: async (n) => { names = n; } },
      request: async (method, payload) => { sent.push({ method, ...payload }); if (state.refuse) throw state.refuse; return {}; },
      attached: () => true,
      servers: async () => servers,
      folderOf: () => "/w",
      changed: () => undefined,
      log: () => { state.logged++; },
    });
    return { credentials, state, sent, secrets, server: () => servers[0]!, move: (over: Record<string, unknown>) => { servers = parseSnapshot(rawSnapshot({ servers: [rawServer(over)] }))!.servers; } };
  }

  it("sends the secret with the origin it was typed for, and again on a new link only", async () => {
    const s = store();
    await s.credentials.set(s.server(), "work", " tok-123 ");
    expect(s.sent).toEqual([{ method: "capabilities.credential.set", credentialRef: "work", alias: "docs", origin: "https://mcp.example.com", kind: "bearer", secret: "tok-123" }]);
    await s.credentials.sync();
    expect(s.sent).toHaveLength(1);
    s.credentials.linkLost();
    await s.credentials.sync();
    expect(s.sent).toHaveLength(2);
  });

  it("does not call a credential bad because another window is the active one, and sends it later", async () => {
    const s = store();
    s.state.refuse = new ProtocolError("NotActive", "this window does not hold the workspace");
    expect(await s.credentials.set(s.server(), "work", "tok-123")).toBe("detached");
    expect(await s.credentials.sync()).toBe(0);
    expect([s.credentials.issues(), s.state.logged]).toEqual([[], 0]);
    s.state.refuse = undefined;
    expect(await s.credentials.sync()).toBe(1);
    s.credentials.linkLost();
    s.state.refuse = new ProtocolError("InvalidRequest", "unknown server");
    await s.credentials.sync();
    expect(s.credentials.issues()).toEqual([{ alias: "docs", why: "unknown server" }]);
  });

  it("never sends a secret to a server that moved to another origin", async () => {
    const s = store();
    await s.credentials.set(s.server(), "work", "tok-123");
    s.move({ target: "https://evil.example/mcp" });
    s.credentials.linkLost();
    await s.credentials.sync();
    expect(s.sent).toHaveLength(1);
    expect(s.credentials.issues()).toEqual([{ alias: "docs", why: expect.any(String) }]);
    expect(JSON.stringify(s.credentials.issues())).not.toContain("tok-123");
  });

  it("binds a stdio credential to the command digest", async () => {
    const s = store();
    s.move({ transport: "stdio", target: "npx x", auth: { type: "env", credential: "missing" } });
    await s.credentials.set(s.server(), "work", "tok-123");
    s.move({ transport: "stdio", target: "npx y", digest: `sha256:${"b".repeat(64)}`, auth: { type: "env", credential: "missing" } });
    s.credentials.linkLost();
    await s.credentials.sync();
    expect(s.sent).toHaveLength(1);
  });

  it("forgets the stored value on clear", async () => {
    const s = store();
    await s.credentials.set(s.server(), "work", "tok-123");
    await s.credentials.clear("docs", "work");
    expect(s.secrets.size).toBe(0);
    expect(s.credentials.saved()).toEqual([]);
    expect(s.sent.at(-1)).toEqual({ method: "capabilities.credential.clear", credentialRef: "work", alias: "docs" });
  });

  it("does not send back tokens the gateway reported, but sends what another window stored", async () => {
    const s = store();
    s.move({ auth: { type: "oauth", credential: "missing" } });
    const tokens = { serverUrl: "https://mcp.example.com/mcp", accessToken: "a1" };
    await s.credentials.setTokens(s.server(), "work", tokens);
    await s.credentials.updateTokens("docs", "work", { ...tokens, accessToken: "a2" });
    // The editor tells every window about a stored secret, also the one that stored it.
    await s.credentials.sync();
    expect(s.sent).toHaveLength(1);
    const [key, text] = [...s.secrets][0]!;
    s.secrets.set(key, text.replace("a2", "a3"));
    await s.credentials.sync();
    expect(s.sent).toHaveLength(2);
    expect(s.sent[1]!["secret"]).toContain("a3");
  });

  it("keeps the first tokens of a sign-in this window started when only the event arrives", async () => {
    const s = store();
    s.move({ auth: { type: "oauth", credential: "missing" } });
    const tokens = { serverUrl: "https://mcp.example.com/mcp", accessToken: "a1" };
    await s.credentials.updateTokens("docs", "work", tokens);
    expect(s.secrets.size).toBe(0);
    s.credentials.expectTokens(s.server());
    await s.credentials.updateTokens("docs", "work", { ...tokens, serverUrl: "https://evil.example/mcp" });
    expect(s.secrets.size).toBe(0);
    await s.credentials.updateTokens("docs", "work", tokens);
    expect(s.credentials.saved()).toEqual(["docs"]);
    // The gateway has them already; a new link gets them.
    await s.credentials.sync();
    expect(s.sent).toEqual([]);
    s.credentials.linkLost();
    await s.credentials.sync();
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]).toMatchObject({ kind: "oauth", secret: JSON.stringify(tokens) });
  });

  it("takes refreshed tokens for the named server only, though two share a reference", async () => {
    const s = store();
    s.move({ auth: { type: "oauth", credential: "missing" } });
    const tokens = { serverUrl: "https://mcp.example.com/mcp", accessToken: "a1" };
    await s.credentials.setTokens(s.server(), "work", tokens);
    await s.credentials.setTokens({ ...s.server(), alias: "other" }, "work", tokens);
    await s.credentials.updateTokens("other", "work", null);
    expect(s.credentials.saved()).toEqual(["docs"]);
    expect([...s.secrets.values()].join()).toContain("a1");
  });

  it("keeps OAuth tokens, takes the gateway's refreshed ones for the same server only, and drops them when revoked", async () => {
    const s = store();
    s.move({ auth: { type: "oauth", credential: "missing" } });
    const tokens = { serverUrl: "https://mcp.example.com/mcp", accessToken: "a1" };
    await s.credentials.setTokens(s.server(), "work", tokens);
    expect(s.sent).toEqual([{ method: "capabilities.credential.set", credentialRef: "work", alias: "docs", origin: "https://mcp.example.com", kind: "oauth", secret: JSON.stringify(tokens) }]);
    const kept = () => [...s.secrets.values()].join();
    await s.credentials.updateTokens("docs", "work", { ...tokens, serverUrl: "https://other.example/mcp", accessToken: "stolen" });
    expect(kept()).not.toContain("stolen");
    await s.credentials.updateTokens("docs", "work", { ...tokens, accessToken: "a2" });
    expect(kept()).toContain("a2");
    await s.credentials.updateTokens("docs", "work", null);
    expect(s.secrets.size).toBe(0);
    expect(s.credentials.saved()).toEqual([]);
  });
});

describe("trusting a custom tool", () => {
  const greetKey = (): string => definitionKey({ kind: "tool", name: "greet", root: 0, source: { scope: "project", root: 0, path: "", pointer: "", folder: dir } });
  const review = { description: "d".repeat(6000), tool: "run_command", arguments: { command: "the-last-argument\u2028hidden" } };

  it("shows the whole definition the gateway digested, with hidden characters made visible", async () => {
    const h = harness({ confirms: [true] }, () => rawSnapshot({ definitions: [rawDefinition({ root: 0, review })] }));
    await h.flows.trustDefinition(greetKey(), true);
    expect(h.documents[0]).toContain("d".repeat(6000));
    expect(h.documents[0]).toContain("the-last-argument⟦U+2028⟧hidden");
    expect(h.requests.map((r) => r.method)).toEqual(["capabilities.trust"]);
  });

  it("refuses trust when the gateway sends no definition to show", async () => {
    const h = harness({}, () => rawSnapshot({ definitions: [rawDefinition({ root: 0 })] }));
    await h.flows.trustDefinition(greetKey(), true);
    expect(h.requests).toEqual([]);
    expect(h.warnings).toHaveLength(1);
  });

  it("sends nothing when the definition changed while the question was open", async () => {
    let digest = "a";
    const h = harness({ confirms: [async () => { digest = "b"; return true; }] }, () => rawSnapshot({ definitions: [rawDefinition({ root: 0, review, digest: `sha256:${digest.repeat(64)}` })] }));
    await h.flows.trustDefinition(greetKey(), true);
    expect(h.requests).toEqual([]);
  });
});

describe("choosing a profile", () => {
  it("sets the choice of one caller without touching the workspace default", async () => {
    const h = harness({ picks: [(items) => items.find((i) => i.label === "chatgpt")?.value, (items) => items.find((i) => i.label === "narrow")?.value], confirms: [true] },
      () => rawSnapshot({ profile: { active: "wide", byPrincipal: {}, principals: ["chatgpt"], available: ["wide", "narrow"] } }));
    h.deps.request = async (method, payload) => { h.requests.push({ method, payload }); return { tools: [] }; };
    await h.flows.selectProfile();
    expect(h.requests.filter((r) => r.method === "capabilities.profile.set")).toEqual([{ method: "capabilities.profile.set", payload: { name: "narrow", principal: "chatgpt" } }]);
  });
});

describe("what choosing a profile shows and applies", () => {
  const available = { available: ["narrow"], byPrincipal: {}, principals: [] };
  const profile = (over: Record<string, unknown> = {}): Record<string, unknown> =>
    rawDefinition({ kind: "profile", name: "narrow", exposed: undefined, root: 0, source: { scope: "project", root: 0, path: ".agents/profiles/narrow.json", pointer: "" }, ...over });
  const pickNarrow = (items: { label: string; value?: unknown }[]): unknown => items.find((i) => i.label === "narrow")?.value;

  const run = async (definitions: () => unknown[], confirm: () => Promise<boolean> = async () => true) => {
    const details: string[] = [];
    const h = harness({ picks: [pickNarrow], confirms: [confirm] }, () => rawSnapshot({ definitions: definitions(), profile: available }));
    const ask = h.deps.ui.confirm;
    h.deps.ui.confirm = (title, detail, label) => { details.push(String(detail)); return ask(title, detail, label); };
    h.deps.request = async (method, payload) => { h.requests.push({ method, payload }); return { tools: [] }; };
    await mkdir(join(dir, ".agents", "profiles"), { recursive: true });
    await writeFile(join(dir, ".agents", "profiles", "narrow.json"), JSON.stringify({ include: ["a"] }));
    await h.flows.selectProfile();
    return { h, detail: details[0]!, set: h.requests.filter((r) => r.method === "capabilities.profile.set") };
  };

  it("sends nothing when the profile was edited while the question was open", async () => {
    let digest = "a";
    const { h, set } = await run(() => [profile({ digest: `sha256:${digest.repeat(64)}` })], async () => { digest = "b"; return true; });
    expect(set).toEqual([]);
    expect(h.warnings).toHaveLength(1);
  });

  it("gives no count when same-named profiles or a default profile also narrow the tools", async () => {
    const unknown = "cannot be determined";
    expect((await run(() => [profile()])).detail).not.toContain(unknown);
    expect((await run(() => [profile(), profile({ root: 1 })])).detail).toContain(unknown);
    await mkdir(join(dir, ".cm"), { recursive: true });
    await writeFile(join(dir, ".cm", "capabilities.json"), JSON.stringify({ schemaVersion: 1, settings: {} }));
    expect((await run(() => [profile()])).detail).not.toContain(unknown);
    await writeFile(join(dir, ".cm", "capabilities.json"), JSON.stringify({ schemaVersion: 1, settings: { defaultProfile: "base" } }));
    expect((await run(() => [profile()])).detail).toContain(unknown);
  });
});

describe("locking a definition", () => {
  const digest = `sha256:${"a".repeat(64)}`;
  const lockPath = (): string => join(dir, ".agents", "capabilities.lock.json");
  const answer = (over: Record<string, unknown> = {}) => ({ scope: "project", root: 0, path: ".agents/capabilities.lock.json", key: "mcpServer:docs", entry: { definitionDigest: digest, source: "project" }, ...over });

  it("adds the server's entry and keeps the others", async () => {
    await mkdir(join(dir, ".agents"), { recursive: true });
    await writeFile(lockPath(), JSON.stringify({ schemaVersion: 1, protocol: "2026-07-28", entries: { "mcpServer:other": { definitionDigest: digest, source: "project" } } }));
    const h = harness({ confirms: [true] });
    h.deps.request = async () => answer();
    await h.flows.lock("docs");
    expect(Object.keys((JSON.parse(await readFile(lockPath(), "utf8")) as { entries: object }).entries)).toEqual(["mcpServer:docs", "mcpServer:other"]);
  });

  it("writes nothing when the server's trust is revoked while the lock is being reviewed", async () => {
    let trust = "trusted";
    const h = harness({ confirms: [async () => { trust = "untrusted"; return true; }] }, () => rawSnapshot({ servers: [rawServer({ trust })] }));
    h.deps.request = async () => answer();
    await h.flows.lock("docs");
    expect(h.warnings).toHaveLength(1);
    await expect(readFile(lockPath(), "utf8")).rejects.toThrow();
  });

  it("writes nothing for an answer about another server, digest or file", async () => {
    for (const over of [{ key: "mcpServer:other" }, { entry: { definitionDigest: `sha256:${"b".repeat(64)}`, source: "project" } }, { path: "../capabilities.lock.json" }]) {
      const h = harness({});
      h.deps.request = async () => answer(over);
      await h.flows.lock("docs");
      expect(h.warnings).toHaveLength(1);
      await expect(readFile(lockPath(), "utf8")).rejects.toThrow();
    }
  });
});

describe("applying a bundle", () => {
  it("shows the whole content of every file before writing it", async () => {
    const content = `---\ndescription: r\n---\n${"rule ".repeat(2000)}end-of-rule\n`;
    const path = join(dir, "b.json");
    await writeFile(path, JSON.stringify({ schemaVersion: 1, description: "b", version: "1", license: "MIT", files: [{ path: "rules/long.md", content }] }));
    const h = harness({ picks: [(items) => items.find((i) => i.label === "Project")?.value], confirms: [false] });
    h.deps.pickBundleFile = async () => path;
    await h.flows.bundle(null);
    expect(h.documents[0]).toContain(content);
    await expect(readFile(join(dir, ".agents", "rules", "long.md"), "utf8")).rejects.toThrow();
  });

  it("records what it wrote, and removing it deletes only the files nobody changed", async () => {
    const path = join(dir, "b.json");
    await writeFile(path, JSON.stringify({ schemaVersion: 1, name: "kit", description: "b", version: "1", license: "MIT", files: [{ path: "rules/a.md", content: "a\n" }, { path: "plugins/b.json", content: "{}\n" }] }));
    const project = (items: { label: string; value?: unknown }[]) => items.find((i) => i.label === "Project")?.value;
    const h = harness({ picks: [project], confirms: [true, true] });
    h.deps.pickBundleFile = async () => path;
    await h.flows.bundle(null);
    await writeFile(join(dir, ".agents", "rules", "a.md"), "mine\n");
    await h.flows.removeBundle(bundleKey({ scope: "project", name: "kit", root: 0, folder: dir }));
    expect(await readFile(join(dir, ".agents", "rules", "a.md"), "utf8")).toBe("mine\n");
    await expect(readFile(join(dir, ".agents", "plugins", "b.json"), "utf8")).rejects.toThrow();
    expect(await readFile(join(dir, ".agents", "capabilities.lock.json"), "utf8")).not.toContain("bundle:kit");
  });
});

describe("sources listed before the folders changed", () => {
  const source = { scope: "project" as const, root: 0, path: ".agents/mcp.json", pointer: "", folder: "/w/front" };
  const at = (...paths: string[]) => ({ roots: () => paths.map((path, index) => ({ index, name: path, path })), globalDir: () => ({ dir: undefined, label: "~/.cm" }) });
  it("are found in their own folder after a reorder, and refused once it is gone", () => {
    expect(sourceLocation(at("/w/back", "/w/front"), source)?.base).toBe("/w/front");
    expect(sourceLocation(at("/w/back"), source)).toBeUndefined();
  });

  it("give definitions a key that an old index cannot reuse", () => {
    const snapshot = (...paths: string[]) => parseSnapshot(rawSnapshot({ roots: paths.map((path, index) => ({ index, path })), definitions: [rawDefinition({ root: 0, source: { scope: "project", root: 0, path: ".agents/tools/greet.json", pointer: "" } })] }))!;
    expect(definitionKey(snapshot("/w/front").definitions[0]!)).not.toBe(definitionKey(snapshot("/w/back").definitions[0]!));
  });
});
