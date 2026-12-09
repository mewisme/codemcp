import { describe, expect, it } from "vitest";
import { StreamMasker, maskSecrets, safeEnv, secretValues } from "../src/workspace/redact.js";

describe("safeEnv", () => {
  it("passes only allow-listed variables and drops credentials", () => {
    const e = safeEnv({ PATH: "/bin", Path: "C:\\x", HOME: "/h", LC_ALL: "C", OPENAI_API_KEY: "sk-secret", AWS_SECRET_ACCESS_KEY: "x", GITHUB_TOKEN: "y", CODEMCP_STATE_DIR: "/s", NODE_OPTIONS: "--inspect" });
    expect(Object.keys(e).sort()).toEqual(["HOME", "LC_ALL", "PATH", "Path"]);
  });
});

describe("maskSecrets", () => {
  it("masks values of secret-looking variables wherever they appear", () => {
    const secrets = secretValues({ MY_API_TOKEN: "hunter2hunter2", PLAIN: "visible-value", SHORT_KEY: "abc" });
    expect(secrets).toEqual(["hunter2hunter2"]);
    expect(maskSecrets("token=hunter2hunter2; again hunter2hunter2", secrets)).toBe("token=***; again ***");
  });

  it("masks well-known token shapes even when they are not in the environment", () => {
    const text = [
      "key sk-abcdefghijklmnopqrstuvwx",
      "gh ghp_abcdefghijklmnopqrstuvwxyz0123",
      "aws AKIAABCDEFGHIJKLMNOP",
      "Authorization: Bearer abcdefghijklmnopqrstuv",
      "jwt eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4eHh4eHh4eCJ9.c2lnbmF0dXJlc2lnbmF0dXJl",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----",
    ].join("\n");
    const out = maskSecrets(text, []);
    for (const leaked of ["abcdefghijklmnopqrstuvwx", "ghp_abc", "AKIAABCDEFGHIJKLMNOP", "abcdefghijklmnopqrstuv", "eyJhbGci", "MIIEow"]) expect(out).not.toContain(leaked);
    expect(out).toContain("Bearer ***");
  });

  it("leaves ordinary output alone", () => {
    expect(maskSecrets("hello world 12345 build ok", [])).toBe("hello world 12345 build ok");
  });
});

describe("StreamMasker", () => {
  const through = (chunks: string[], secrets: string[] = []): string => {
    const m = new StreamMasker(secrets);
    return chunks.map((c) => m.push(c)).join("") + m.flush();
  };
  const TOKENS = ["sk-abcdefghijklmnopqrstuvwx", "ghp_abcdefghijklmnopqrstuvwxyz0123", "AKIAABCDEFGHIJKLMNOP", "Authorization: Bearer abcdefghijklmnopqrstuv", "password=hunter2hunter2", "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4eHh4eHh4eCJ9.c2lnbmF0dXJlc2lnbmF0dXJl"];
  const LEAKS = ["abcdefghijklmnopqrstuvwx", "ghp_abc", "AKIAABCDEFGHIJKLMNOP", "abcdefghijklmnopqrstuv", "hunter2hunter2", "eyJhbGci", "c2lnbmF0dXJl"];

  it("masks a secret split at EVERY possible chunk boundary", () => {
    for (const token of TOKENS) {
      const text = `before ${token} after\nnext line\n`;
      for (let i = 1; i < text.length; i++) {
        const out = through([text.slice(0, i), text.slice(i)]);
        for (const leaked of LEAKS) expect(out, `split ${i} of ${token}`).not.toContain(leaked);
        expect(out).toContain("before");
        expect(out).toContain("next line");
      }
    }
  });

  it("masks a known secret value and a private key block that arrive in pieces", () => {
    const secret = "correct-horse-battery-staple";
    const out = through(["token=correct-horse", "-battery-staple and more\n"], [secret]);
    expect(out).not.toContain("battery");
    const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\nabcdef\n-----END RSA PRIVATE KEY-----\ndone\n";
    for (let i = 1; i < pem.length; i += 7) {
      const o = through([pem.slice(0, i), pem.slice(i)]);
      expect(o).not.toContain("MIIEow");
      expect(o).not.toContain("abcdef");
      expect(o).toContain("done");
    }
  });

  it("releases whole lines promptly, holds only the unfinished one, and flushes it at the end", () => {
    const m = new StreamMasker([]);
    expect(m.push("one\ntwo\nthr")).toBe("one\ntwo\n");
    expect(m.push("ee\n")).toBe("three\n");
    expect(m.push("prompt> ")).toBe("");
    expect(m.flush()).toBe("prompt> ");
  });

  it("does not hold an endless line forever, and never lets a token straddle the release point", () => {
    const token = "sk-abcdefghijklmnopqrstuvwx";
    const filler = "word ".repeat(3000);
    const text = filler + token + " " + filler;
    for (const size of [1000, 4097, 9999]) {
      const chunks: string[] = [];
      for (let i = 0; i < text.length; i += size) chunks.push(text.slice(i, i + size));
      const m = new StreamMasker([]);
      let early = "";
      for (const c of chunks) early += m.push(c);
      expect(early.length, "text was released before the end of the line").toBeGreaterThan(0);
      const all = early + m.flush();
      expect(all).not.toContain("abcdefghijklmnopqrstuvwx");
      expect(all.length).toBeGreaterThanOrEqual(text.length - token.length);
    }
  });

  it("never releases any part of a key block that does not end", () => {
    const m = new StreamMasker([], 1024);
    const out = m.push("-----BEGIN PRIVATE KEY-----\n" + "A".repeat(4000));
    expect(out).toBe("***");
    expect(m.flush()).toBe("");
  });
});
