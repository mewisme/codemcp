// Ids for page buttons whose real key (a file path, a client principal) has characters or a length that a page target may not
// have. The page only gets the id; the host finds the real key again in live state, so nothing is decoded from the page.

/** 64-bit FNV-1a as two differently seeded 32-bit halves. */
function hash(value: string): string {
  let a = 0x811c9dc5;
  let b = 0xcbf29ce4;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x01000193);
  }
  return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
}

/** The key the diff command takes. */
export const changeKey = (f: { rootUri: string; path: string }): string => JSON.stringify([f.rootUri, f.path]);
export const changeWire = (f: { rootUri: string; path: string }): string => `file.${hash(changeKey(f))}`;
export const clientWire = (principal: string): string => `client.${hash(principal)}`;
export const modelWire = (endpoint: string, model: string): string => `model.${hash(`${endpoint}:${model}`)}`;
