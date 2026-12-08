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
