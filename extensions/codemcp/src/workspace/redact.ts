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
];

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
 * `flush()` releases whatever is held when the stream ends.
 */
export class StreamMasker {
  private carry = "";
  private readonly overlap: number;

  constructor(private readonly secrets: string[], private readonly cap = 64 * 1024) {
    this.overlap = Math.max(512, ...secrets.map((s) => s.length + 64));
  }

  push(text: string): string {
    const data = this.carry + text;
    const open = data.lastIndexOf("-----BEGIN");
    // The block is finished only once its footer is followed by more text: a footer at the very end may be cut short.
    const footer = open >= 0 ? /-----END [A-Z ]*PRIVATE KEY-----/.exec(data.slice(open)) : null;
    const pemOpen = open >= 0 && (footer === null || open + footer.index + footer[0].length >= data.length);
    let cut: number;
    if (pemOpen) {
      cut = open;
      if (data.length - open > this.cap) {
        // a key block that never ends within the cap: never let any of it out
        this.carry = "";
        return `${maskSecrets(data.slice(0, open), this.secrets)}***`;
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
    return maskSecrets(data.slice(0, cut), this.secrets);
  }

  flush(): string {
    const rest = maskSecrets(this.carry, this.secrets);
    this.carry = "";
    return rest;
  }
}

/**
 * Command text as a short single line for a title or a label: secrets are masked first, then the text is cut, so a token is
 * never cut in half and left unmasked. Presentation only: the command that is approved and run is never changed.
 */
export function displayCommand(command: string, max: number, env: NodeJS.ProcessEnv = process.env): string {
  return maskSecrets(command, secretValues(env)).replace(/\s+/g, " ").trim().slice(0, max);
}
