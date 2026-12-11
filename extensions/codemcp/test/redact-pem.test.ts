// Private-key suppression in the stream masker, credential-looking arguments and the input policy of execution logs.
import { describe, expect, it } from "vitest";
import { StreamMasker, maskSecrets, redactArguments } from "../src/workspace/redact.js";
import { INPUT_NOT_RECORDED, writeLogInput } from "../src/workspace/runner.js";
import type { LogHandle, LogStream } from "../src/workspace/exec-log.js";

const HEADER = "-----BEGIN RSA PRIVATE KEY-----";
const FOOTER = "-----END RSA PRIVATE KEY-----";
const body = (n: number, tag: string): string => `${tag}${"K".repeat(60)}\n`.repeat(n);

describe("StreamMasker and an unfinished private key", () => {
  it("keeps suppressing a key block that outgrows the cap, in every later chunk, until its footer", () => {
    const m = new StreamMasker([], 1024);
    const released: string[] = [];
    released.push(m.push(`before\n${HEADER}\n`));
    for (let i = 0; i < 200; i++) released.push(m.push(body(1, `chunk${i}-`)));
    const all = released.join("");
    expect(all).toContain("before");
    expect(all).toContain("***");
    expect(all).not.toMatch(/chunk\d+-/);
    expect(all).not.toContain("KKKK");
    expect(all).not.toContain("BEGIN");
    expect((all.match(/\*\*\*/g) ?? []).length).toBe(1);
    // the footer ends the suppression; text after it is ordinary again
    const after = m.push(`${FOOTER}\nafter the key\n`) + m.flush();
    expect(after).toContain("after the key");
    expect(after).not.toContain("KKKK");
  });

  it("recognises a footer split across chunks and does not echo anything of the key", () => {
    const m = new StreamMasker([], 256);
    let out = m.push(`${HEADER}\n${body(20, "x")}`);
    out += m.push("-----END RSA PRI");
    out += m.push("VATE KEY-----\nplain line\n");
    out += m.flush();
    expect(out).toContain("plain line");
    expect(out).not.toContain("xKKKK");
    expect(out).not.toContain("END RSA");
  });

  it("emits only the placeholder when the stream ends inside the block, whether over the cap or not", () => {
    const over = new StreamMasker([], 256);
    const a = over.push(`${HEADER}\n${body(30, "o")}`) + over.push(body(5, "p")) + over.flush();
    expect(a).toBe("***");
    const under = new StreamMasker([], 64 * 1024);
    const b = under.push(`log line\n${HEADER}\n${body(3, "u")}`) + under.flush();
    expect(b).toBe("log line\n***");
  });

  it("does not hold the whole stream hostage for a certificate or another PEM block", () => {
    const m = new StreamMasker([], 256);
    const cert = `-----BEGIN CERTIFICATE-----\n${body(20, "c")}-----END CERTIFICATE-----\n`;
    const out = m.push(cert) + m.push("next line\n") + m.flush();
    expect(out).toContain("next line");
  });

  it("keeps its state small while suppressing", () => {
    const m = new StreamMasker([], 256);
    m.push(`${HEADER}\n${body(10, "s")}`);
    const probe = m as unknown as { carry: string };
    for (let i = 0; i < 50; i++) m.push(body(40, "s"));
    expect(probe.carry.length).toBeLessThanOrEqual(128);
  });

  it("masks several complete blocks in one chunk and a block followed by more text", () => {
    const m = new StreamMasker([], 64 * 1024);
    const block = `${HEADER}\nSECRETBODY\n${FOOTER}\n`;
    const out = m.push(`${block}middle\n${block}tail\n`) + m.flush();
    expect(out).not.toContain("SECRETBODY");
    expect(out).toContain("middle");
    expect(out).toContain("tail");
  });
});

describe("maskSecrets with a private key that never ends", () => {
  it("masks from the header to the end of the text", () => {
    expect(maskSecrets(`ok\n${HEADER}\nABCDEF\nGHIJKL`, [])).toBe("ok\n***");
  });
});

describe("redactArguments", () => {
  it.each([
    ["curl --password hunter2 https://x.example", "--password ***"],
    ["tool --api-key=abc123 run", "--api-key=***"],
    ["tool --token 'a b c' run", "--token *** run"],
    ["tool --client_secret=zzz", "--client_secret=***"],
    ["mysql -p=topsecret db", "-p=***"],
    ['curl -H "Authorization: Basic dXNlcjpwYXNz" https://x', "Authorization: Basic ***"],
    ["GITHUB_TOKEN=ghx123 npm publish", "GITHUB_TOKEN=*** npm publish"],
    ["git clone https://user:pa55w0rd@host/repo.git", "https://user:***@host/repo.git"],
  ])("hides the credential in %s", (input, expected) => {
    const out = redactArguments(input);
    expect(out).toContain(expected);
    for (const leaked of ["hunter2", "abc123", "a b c", "zzz", "topsecret", "dXNlcjpwYXNz", "ghx123", "pa55w0rd"]) expect(out).not.toContain(leaked);
  });

  it("leaves ordinary arguments alone", () => {
    for (const ok of ["ssh -p 22 host", "git commit --author 'A B' -m msg", "npm run build --no-verbose", "ls --all", "echo password"]) expect(redactArguments(ok)).toBe(ok);
  });

  it("does not stop a flag from hiding the next flag", () => {
    expect(redactArguments("tool --password --verbose")).toBe("tool --password --verbose");
  });
});

function spy(inputLogging: boolean | undefined): LogHandle & { lines: string[] } {
  const lines: string[] = [];
  return { lines, id: "x", ...(inputLogging === undefined ? {} : { inputLogging }), write: (s: LogStream, t: string) => { lines.push(`${s}:${t}`); }, setRef: () => undefined, end: () => undefined };
}

describe("writeLogInput", () => {
  const command = "deploy --password hunter2 && echo AKIAABCDEFGHIJKLMNOP";
  it("stores only a note by default, and also when the handle says nothing", () => {
    for (const h of [spy(undefined), spy(false)]) {
      writeLogInput(h, command, []);
      expect(h.lines).toEqual([`in:${INPUT_NOT_RECORDED}\n`]);
    }
  });

  it("when input logging is on, stores the input masked and with credential arguments hidden", () => {
    const h = spy(true);
    writeLogInput(h, command, ["hunter2"]);
    const text = h.lines.join("");
    expect(text).toContain("deploy --password ***");
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("AKIAABCDEFGHIJKLMNOP");
  });
});
