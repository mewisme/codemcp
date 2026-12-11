/** Environment variables a command may inherit. Everything else (tokens, cloud credentials, ...) is dropped. */
const ENV_ALLOW = new Set([
  "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
  "APPDATA", "LOCALAPPDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMDATA", "USER", "USERNAME", "LOGNAME", "SHELL", "LANG",
  "TERM", "TZ", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS", "SYSTEMDRIVE", "NODE_ENV",
]);

/** Allow-listed copy of `env` (names compared case-insensitively; `LC_*` locale variables pass). */
export function safeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    const u = k.toUpperCase();
    if (ENV_ALLOW.has(u) || u.startsWith("LC_")) out[k] = v;
  }
  return out;
}

const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|SESSION)/i;
const TOKEN_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/g, // OpenAI-style keys
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g, // GitHub tokens
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key ids
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, // Slack
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWTs
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi,
  /((?:password|passwd|secret|api[_-]?key|token)["']?\s*[=:]\s*["']?)[^\s"']{8,}/gi, // key=value / key: value
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  // A key block that never ends in this text: everything from its header on is key material.
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*$/g,
];
const PEM_HEADER = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
const PEM_FOOTER = /-----END [A-Z ]*PRIVATE KEY-----/;
/** Longest tail kept while a key block is being suppressed: enough to recognise a footer split across two chunks. */
const FOOTER_TAIL = 128;

/** Index of the last private-key header in `text` and where its footer ends (-1 when no footer follows it). */
function lastKeyBlock(text: string): { open: number; footerEnd: number } {
  let open = -1;
  let headerEnd = 0;
  for (const m of text.matchAll(PEM_HEADER)) {
    open = m.index;
    headerEnd = m.index + m[0].length;
  }
  if (open < 0) return { open: -1, footerEnd: -1 };
  const f = PEM_FOOTER.exec(text.slice(headerEnd));
  return { open, footerEnd: f === null ? -1 : headerEnd + f.index + f[0].length };
}

/** Values of secret-looking variables of the CURRENT process: whatever they hold must never appear in output. */
export function secretValues(env: NodeJS.ProcessEnv): string[] {
  const vals = new Set<string>();
  for (const [k, v] of Object.entries(env)) if (v && v.length >= 8 && SECRET_NAME.test(k)) vals.add(v);
  return [...vals].sort((a, b) => b.length - a.length);
}

/** Masks known secret values and common token shapes in command output. */
export function maskSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) if (out.includes(s)) out = out.split(s).join("***");
  for (const p of TOKEN_PATTERNS) out = out.replace(p, (_m, g1: string | undefined) => (typeof g1 === "string" ? `${g1}***` : "***"));
  return out;
}

/**
 * Masks a stream of output chunks so that a secret split across chunk boundaries is still masked. Text is released
 * only up to the last line break (a partial line is held back), a private-key block is held until its end, and a very
 * long line is released at a whitespace boundary far enough from its end that no token can straddle the cut.
 * A key block that outgrows the cap is replaced by one placeholder and then suppressed, with only a few bytes of state,
 * until its footer is seen: nothing after the cap is ever released as if it were ordinary text.
 * `flush()` releases whatever is held when the stream ends; a key block still open then yields the placeholder only.
 */
export class StreamMasker {
  private carry = "";
  private suppressing = false;
  private readonly overlap: number;

  constructor(private readonly secrets: string[], private readonly cap = 64 * 1024) {
    this.overlap = Math.max(512, ...secrets.map((s) => s.length + 64));
  }

  push(text: string): string {
    let data = this.carry + text;
    this.carry = "";
    let out = "";
    for (;;) {
      if (this.suppressing) {
        const f = PEM_FOOTER.exec(data);
        if (f === null) {
          this.carry = data.slice(-FOOTER_TAIL);
          return out;
        }
        this.suppressing = false;
        data = data.slice(f.index + f[0].length);
        continue;
      }
      const { open, footerEnd } = lastKeyBlock(data);
      // The block is finished only once its footer is followed by more text: a footer at the very end may be cut short.
      const pemOpen = open >= 0 && (footerEnd < 0 || footerEnd >= data.length);
      let cut: number;
      if (pemOpen) {
        cut = open;
        if (data.length - open > this.cap) {
          // a key block that outgrows the cap: one placeholder now, the rest suppressed until its footer
          out += `${maskSecrets(data.slice(0, open), this.secrets)}***`;
          this.suppressing = true;
          data = data.slice(open);
          continue;
        }
      } else {
        cut = Math.max(data.lastIndexOf("\n"), data.lastIndexOf("\r")) + 1;
        const partial = data.length - cut;
        if (partial > this.cap || partial > this.overlap * 4) {
          const limit = data.length - this.overlap;
          const ws = Math.max(data.lastIndexOf(" ", limit), data.lastIndexOf("\t", limit));
          if (ws >= cut) cut = ws + 1;
          else if (partial > this.cap) cut = limit;
        }
      }
      this.carry = data.slice(cut);
      return out + maskSecrets(data.slice(0, cut), this.secrets);
    }
  }

  flush(): string {
    const held = this.carry;
    this.carry = "";
    if (this.suppressing) {
      this.suppressing = false;
      return "";
    }
    const { open, footerEnd } = lastKeyBlock(held);
    if (open >= 0 && footerEnd < 0) return `${maskSecrets(held.slice(0, open), this.secrets)}***`;
    return maskSecrets(held, this.secrets);
  }
}

const SENSITIVE_WORD = "(?:pass(?:word|wd|phrase)?|pwd|token|secret|api[-_]?key|access[-_]?key|private[-_]?key|client[-_]?secret|auth(?:orization)?|credentials?|cookie|bearer)";
const VALUE = `("[^"]*"|'[^']*'|\\S+)`;
const ARGUMENT_PATTERNS: [RegExp, string][] = [
  // --password hunter2 / --api-key=abc / --token "a b": the flag must start at its dashes
  [new RegExp(`((?<![\\w-])--?(?:[A-Za-z0-9]+[-_])*${SENSITIVE_WORD}(?:[-_][A-Za-z0-9]+)*(?![A-Za-z0-9_])(?:\\s*=\\s*|\\s+(?!-)))${VALUE}`, "gi"), "$1***"],
  // -p=secret (a bare `-p value` is a port or a path in many tools and is left alone)
  [new RegExp(`((?<![\\w-])-p=)${VALUE}`, "g"), "$1***"],
  // Authorization: Bearer x / authorization=Basic x
  [/(authorization["']?\s*[:=]\s*(?:(?:bearer|basic|token|digest|negotiate)\s+)?)[^\s"']+/gi, "$1***"],
  // NAME_TOKEN=value assignments in front of a command
  [new RegExp(`((?<![\\w-])[A-Za-z_][A-Za-z0-9_]*(?:PASS(?:WORD|WD|PHRASE)?|PWD|TOKEN|SECRET|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIALS?|AUTH|COOKIE)[A-Za-z0-9_]*=)${VALUE}`, "gi"), "$1***"],
  // scheme://user:password@host
  [/(\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+(?=@)/g, "$1***"],
];

/**
 * Hides what a command line or script passes as a credential: values of options such as `--password`, `--token`,
 * `--api-key`, `-p=`, an `Authorization` header, `NAME_TOKEN=` assignments and `user:password@` in a URL. A heuristic on top
 * of `maskSecrets`, applied to input that is stored (execution log input); it cannot know every secret shape.
 */
export function redactArguments(text: string): string {
  let out = text;
  for (const [re, rep] of ARGUMENT_PATTERNS) out = out.replace(re, rep);
  return out;
}

/**
 * Command text as a short single line for a title or a label: secrets are masked first, then the text is cut, so a token is
 * never cut in half and left unmasked. Presentation only: the command that is approved and run is never changed.
 */
export function displayCommand(command: string, max: number, env: NodeJS.ProcessEnv = process.env): string {
  return redactArguments(maskSecrets(command, secretValues(env))).replace(/\s+/g, " ").trim().slice(0, max);
}
