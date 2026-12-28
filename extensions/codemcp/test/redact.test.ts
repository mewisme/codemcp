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

  it.each(["github_pat_11ABCDEFG0abcdefghijkl_MNOPQRSTUVWXYZ", "glpat-abcDEF123456_-xyzXY", "AIzaSyA-1234567890abcdefghijklmnopqrstu", "ASIAABCDEFGHIJKLMNOP"])("masks %s in text and split anywhere in a stream", (token) => {
    expect(maskSecrets(`token is ${token}, see`, [])).toBe("token is ***, see");
    for (let i = 1; i < token.length; i++) {
      const m = new StreamMasker([]);
      expect(m.push(`x ${token.slice(0, i)}`) + m.push(`${token.slice(i)} y\n`) + m.flush()).toBe("x *** y\n");
    }
  });

  it("masks a private key that is the value of a secret-looking name", () => {
    expect(maskSecrets("secret: -----BEGIN PRIVATE KEY-----\nMIIEow\n-----END PRIVATE KEY-----\nnext", [])).toBe("secret: ***\nnext");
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

  it("releases a line at once when it ends in a known secret whose own end reads like a name", () => {
    for (const secret of ["tok-9f8e7d6c5b4a-secret", "abcdefgh Bearer"]) {
      const m = new StreamMasker([secret]);
      expect(m.push(`b ${secret}\n`)).toBe("b ***\n");
      expect(m.push("c\n")).toBe("c\n");
    }
    const held = new StreamMasker(["unrelated-value"]);
    expect(held.push("a secret:\n") + held.push("hunter2-hunter2\n") + held.flush()).not.toContain("hunter2");
  });

  it("releases a line that ends in a key name at once when no separator follows it", () => {
    for (const line of ["Enter token\n", "Type your password \r\n", "waiting for the client secret\n"]) {
      expect(new StreamMasker([]).push(line)).toBe(line);
    }
  });

  it("holds a key name with its separator until the value has arrived, and masks the value", () => {
    for (const chunks of [
      ["token:\n", "hunter2-hunter2\n"],
      ["token =\n", "hunter2-hunter2\n"],
      ["token = \n", "hunter2-", "hunter2\n"],
      ["token\n= hunter2-hunter2\n"],
      ["token: hunter2-", "hunter2\n"],
    ]) {
      const m = new StreamMasker([]);
      const out = chunks.map((c) => m.push(c)).join("") + m.flush();
      expect(out, chunks.join("|")).not.toContain("hunter2");
      expect(out).toContain("***");
    }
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

  it("masks a long line exactly as if it had arrived whole, wherever a chunk ends and the secret is", () => {
    const secret = "correct horse battery staple";
    const words = "word ".repeat(600);
    for (const token of [`Bearer abcdefghijklmnopqrstuv`, secret, "password = hunter2hunter2"]) {
      for (let at = 0; at < words.length; at += 95) {
        const text = `${words.slice(0, at)} ${token} ${words.slice(at)}\nnext line\n`;
        const whole = maskSecrets(text, [secret]);
        // A long line is released up to a space some 512 characters before its end, so those ends matter most.
        for (let end = 1; end < text.length; end += Math.abs(end - at - 530) < 40 ? 1 : 71) {
          const out = through([text.slice(0, end), text.slice(end)], [secret]);
          if (out !== whole) expect.fail(`${token} at ${at}, chunk end ${end}`);
        }
      }
    }
  });

  it("treats a secret with line breaks, and a value on the line after its name, as one piece", () => {
    const secret = "first-line\nsecond-line\nthird-line";
    for (const text of [`a\n${secret}\nb\n`, "a\nAuthorization: Bearer\n  abcdefghijklmnopqrstuv\nb\n", "a\ntoken:\nhunter2hunter2\nb\n", "a\ntoken\nb\n"]) {
      const whole = maskSecrets(text, [secret]);
      for (let i = 1; i < text.length; i++) for (let j = i; j < text.length; j += 3) expect(through([text.slice(0, i), text.slice(i, j), text.slice(j)], [secret])).toBe(whole);
    }
  });

  it("shows nothing of a value that outgrows the cap, and goes on after it", () => {
    const m = new StreamMasker([], 1024);
    let out = m.push("token=");
    for (let i = 0; i < 20; i++) out += m.push("Zq9".repeat(100));
    out += m.push("Zq9 after\n") + m.flush();
    expect(out).toBe("token=*** after\n");
  });

  it("never releases any part of a key block that does not end", () => {
    const m = new StreamMasker([], 1024);
    const out = m.push("-----BEGIN PRIVATE KEY-----\n" + "A".repeat(4000));
    expect(out).toBe("***");
    expect(m.flush()).toBe("");
  });
});
