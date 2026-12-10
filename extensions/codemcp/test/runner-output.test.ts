// Output correctness on real child processes: stdout and stderr are decoded and masked independently, so characters and secrets
// split across chunks survive interleaving, and the bounded result is cut on character boundaries from already masked text.
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { runCommand } from "../src/workspace/runner.js";

const node = (code: string): string => `"${process.execPath}" -e "${code.replace(/"/g, '\\"')}"`;
const base = { cwd: tmpdir(), timeoutMs: 30_000, signal: new AbortController().signal };

describe("runCommand output decoding", () => {
  it("keeps emoji and combining characters whole when their bytes arrive one at a time and the two streams interleave", async () => {
    // stdout and stderr each get a line of multi-byte text, one byte per write, strictly alternating with pauses.
    const prog = [
      "const a=Buffer.from('A\\u{1F600}e\\u0301\\u{1F1FB}\\u{1F1F3}Z\\n');",
      "const b=Buffer.from('B\\u00df\\u{1F642}a\\u030a\\u20acY\\n');",
      "let i=0; const t=setInterval(()=>{",
      "if(i<a.length) process.stdout.write(a.subarray(i,i+1)); if(i<b.length) process.stderr.write(b.subarray(i,i+1)); i++; if(i>=Math.max(a.length,b.length)) clearInterval(t);",
      "},4);",
    ].join("");
    const seen: string[] = [];
    const r = await runCommand({ ...base, command: node(prog), onData: (c) => seen.push(c) });
    const text = r.output;
    expect(text).toContain("A\u{1F600}e\u0301\u{1F1FB}\u{1F1F3}Z\n");
    expect(text).toContain("B\u00df\u{1F642}a\u030a\u20acY\n");
    expect(text).not.toContain("\ufffd");
    expect(seen.join("")).not.toContain("\ufffd");
    expect(Buffer.byteLength(seen.join(""))).toBe(r.totalBytes);
  });

  it("flushes a half character at the end of a stream as one replacement character, and only in the stream that was cut", async () => {
    const prog = "process.stdout.write(Buffer.from([0x6f,0x6b,0x0a])); process.stderr.write(Buffer.from([0x74,0x61,0x69,0x6c,0xf0,0x9f]));";
    const r = await runCommand({ ...base, command: node(prog) });
    const bad = r.output.split("\ufffd").length - 1;
    expect(bad, "the damaged tail yields exactly one replacement character").toBe(1);
    expect(r.output).toContain("ok\n");
    expect(r.output).toContain("tail\ufffd");
  });

  it("masks a secret split across chunks of one stream even when the other stream writes in between, in the live output and in the result", async () => {
    const secret = "interleave-secret-0123456789abcdef";
    const prog = `const s=${JSON.stringify(secret)};const h=Math.floor(s.length/2);process.stdout.write('v='+s.slice(0,h));setTimeout(()=>process.stderr.write('noise on stderr\\n'),60);setTimeout(()=>process.stdout.write(s.slice(h)+'\\n'),160);`;
    const seen: string[] = [];
    const r = await runCommand({ ...base, env: { ...process.env, INTERLEAVE_API_KEY: secret }, command: node(prog), onData: (c) => seen.push(c) });
    for (const t of [r.output, seen.join("")]) {
      expect(t).not.toContain(secret);
      expect(t).not.toContain(secret.slice(0, 10));
      expect(t).toContain("v=***");
      expect(t).toContain("noise on stderr");
    }
  });

  it("does not leak a secret that a truncated result cuts at the edge of the kept head, and never splits a character there", async () => {
    // The secret starts 21 bytes before the 224 KiB head limit, and the limit falls inside a 3-byte character.
    const secret = "edge-secret-abcdefghijklmnopqrstuvwxyz";
    const prog = `const s=${JSON.stringify(secret)};const e='\\u20ac'.repeat(76451);process.stdout.write('a'+e+' '+s+' '+e+'\\n');process.stdout.write('\\u20ac'.repeat(200000)+'\\n');`;
    const r = await runCommand({ ...base, env: { ...process.env, EDGE_API_KEY: secret }, command: node(prog) });
    expect(r.truncated).toBe(true);
    expect(r.output).toContain("bytes omitted");
    expect(r.output).not.toContain(secret);
    expect(r.output).not.toContain(secret.slice(0, 12));
    expect(r.output).not.toContain("\ufffd");
  });
});
