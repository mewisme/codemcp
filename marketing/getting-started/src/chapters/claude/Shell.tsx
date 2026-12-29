import type { ReactNode } from "react";
import { CodeEditor, CodeMcpSidebar, VSCode } from "../../surfaces/vscode";
import { README } from "./facts";

/** VS Code around a page of CodeMCP. `side` false hides the side bar, as a person does to read a page. */
export const Shell = ({ tab = "CodeMCP", side = true, oauth, children }: { tab?: string; side?: boolean; oauth?: boolean; children: ReactNode }) => (
  <VSCode theme="light" folder="task-board" activity="codemcp" codemcp="active here" tabs={[{ label: tab, page: "codemcp", active: true }]}
    side={side ? <CodeMcpSidebar folder="task-board" state="active" auth={oauth ? "OAuth + Bearer" : "Bearer"} theme="light" /> : undefined}>{children}</VSCode>
);

/** The project with its README open. */
export const Readme = () => (
  <VSCode theme="light" folder="task-board" activity="codemcp" codemcp="active here" tabs={[{ label: "README.md", active: true }]} sideWidth={280}
    side={<CodeMcpSidebar folder="task-board" state="active" auth="OAuth + Bearer" theme="light" />}>
    <CodeEditor code={README} language="md" theme="light" parts={[{ a: "run", line: 6, text: "npm test" }]} />
  </VSCode>
);
