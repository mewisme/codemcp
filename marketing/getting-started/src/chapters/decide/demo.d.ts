/** What the clients of the demo really ask for. */
declare module "*/demo/feature.mjs" {
  interface FileEdit { path: string; edits: { oldText: string; newText: string }[]; save: boolean }
  export const practice: { read: { path: string }; denied: FileEdit; revised: FileEdit; command: { command: string }; network: { language: string }; control: { path: string; line: number } };
  export const feature: { read: { path: string }; readFilter: { path: string }; filter: FileEdit; board: FileEdit; tests: { path: string; content: string }; command: { command: string } };
}
