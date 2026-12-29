import consent from "../../../demo/recorded/consent.json" with { type: "json" };
import transcript from "../../../demo/recorded/transcript.json" with { type: "json" };
import terminal from "../../../demo/recorded/terminal.json" with { type: "json" };
import { applyEdits } from "../../surfaces/vscode/index";

interface Entry { id: string; args: Record<string, unknown>; result: string }
const entry = (id: string): Entry => {
  const e = (transcript as unknown as Entry[]).find((x) => x.id === id);
  if (!e) throw new Error(`the recording has no ${id}`);
  return e;
};
interface Edit { path: string; edits: { oldText: string; newText: string }[] }

/** What Claude asked for and got in the recorded run; every page of the chapter shows these values. */
export const filterEdit = entry("build.filter").args as unknown as Edit;
export const boardEdit = entry("build.board").args as unknown as Edit;
export const testFile = entry("build.tests").args as unknown as { path: string; content: string };
export const command = entry("build.run").args.command as string;

export const filterBefore = entry("build.readFilter").result, boardBefore = entry("build.readBoard").result;
export const filterAfter = applyEdits(filterBefore, filterEdit.edits), boardAfter = applyEdits(boardBefore, boardEdit.edits);

/** The terminal: the command, what npm printed, and CodeMCP's last line. */
export const output: string[] = [
  `$ ${command}`, ...entry("build.run").result.replace(/\n?\[exit code \d+\]\s*$/, "").split("\n"), "", terminal.build.findLast((l) => l.startsWith("[CodeMCP]")) ?? "",
];

const page = consent.claudeBuild.before;
const shown = (what: RegExp): string => {
  const line = page.find((l) => what.test(l));
  if (!line) throw new Error(`the recorded consent page has no ${what}`);
  return line;
};
/** The code and the time on the consent page of the second sign-in. */
export const signIn = { code: shown(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/), startedAt: shown(/^\d+:\d+:\d+ [AP]M$/) };
