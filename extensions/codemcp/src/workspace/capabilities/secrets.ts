// Recognising plaintext secrets in a server definition, so they are neither written to nor copied into one. Results
// name the place, never the value.

const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH/i;
const SECRET_PARAM = /key|token|secret|password|passwd|credential|auth|signature|^sig$/i;
/** Well-known token shapes, whatever the field is called. */
const SECRET_VALUE = /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abpors]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,})/;
const SECRET_FLAG = /^--?[A-Za-z0-9-_]*(?:key|token|secret|password|credential|auth)[A-Za-z0-9-_]*(?:=|$)/i;
const SECRET_HEADER = /authorization\s*:|\bbearer\s+\S/i;

export const isSecretEnv = (name: string, value: string): boolean => (value !== "" && SECRET_NAME.test(name)) || SECRET_VALUE.test(value);

export function urlHasSecret(url: string): boolean {
  if (SECRET_VALUE.test(url)) return true;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false; // not a URL: the definition is invalid anyway
  }
  return parsed.username !== "" || parsed.password !== "" || [...parsed.searchParams.keys()].some((k) => SECRET_PARAM.test(k));
}

/** Indices of arguments that carry a secret. */
export function secretArgs(args: readonly string[]): number[] {
  const found: number[] = [];
  args.forEach((a, i) => {
    const flag = SECRET_FLAG.exec(a);
    const inline = flag !== null && a.length > flag[0].length;
    const value = flag !== null && !inline && args[i + 1] !== undefined && !args[i + 1]!.startsWith("-");
    if (inline || SECRET_VALUE.test(a) || SECRET_HEADER.test(a) || urlHasSecret(a)) found.push(i);
    else if (value) found.push(i + 1);
  });
  return [...new Set(found)];
}

/** JSON pointers (below the server entry) of everything in a definition that looks like a stored secret. */
export function plaintextSecrets(server: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const field of ["token", "headers"]) if (Object.hasOwn(server, field)) out.push(`/${field}`);
  const { env, args, url, command } = server;
  if (typeof env === "object" && env !== null) {
    for (const [name, value] of Object.entries(env)) if (typeof value !== "string" || isSecretEnv(name, value)) out.push(`/env/${name}`);
  }
  if (Array.isArray(args)) for (const i of secretArgs(args.map(String))) out.push(`/args/${i}`);
  if (typeof command === "string" && SECRET_VALUE.test(command)) out.push("/command");
  if (typeof url === "string" && urlHasSecret(url)) out.push("/url");
  return out;
}
