// Writers of one stored object (a model endpoint, a saved gateway) take turns here, whatever started them: a form editor, a
// flow or a command. Each reads the object again once it has its turn. Other windows are caught by the revision the gateway
// checks. Never hold a turn while a question waits for the person. Free of `vscode`.
const tails = new Map<string, Promise<unknown>>();

export const endpointKey = (id: string): string => `endpoint:${id}`;
export const templateKey = (id: string): string => `template:${id}`;

export function withResource<T>(key: string, work: () => Promise<T>): Promise<T> {
  const run = (tails.get(key) ?? Promise.resolve()).then(() => work());
  const tail: Promise<unknown> = run.catch(() => undefined).then(() => { if (tails.get(key) === tail) tails.delete(key); });
  tails.set(key, tail);
  return run;
}
