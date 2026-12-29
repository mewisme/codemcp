// What the assistant asks for in the film: every edit and command, exactly as record.mjs sends them to the real extension.

/** Chapter "Decide what AI can do": the first proposal writes a name into the code and is denied, the revised one is allowed. */
const filterEdit = (owner) => ({
  path: "src/filter.js",
  edits: [{ oldText: "  return tasks;", newText: `  return onlyMine ? tasks.filter((task) => task.owner === ${owner}) : tasks;` }],
  save: true,
});
export const practice = {
  read: { path: "src/filter.js" },
  denied: filterEdit('"Maya"'),
  revised: filterEdit("currentUser"),
  command: { command: "npm test" },
  network: { language: "vue" },
  control: { path: "src/filter.js", line: 6 },
};

/** Chapter "Build the feature": the rule, then the button, the saved choice and the click, then the tests. */
export const feature = {
  read: { path: "src/board.js" },
  readFilter: { path: "src/filter.js" },
  filter: filterEdit("currentUser"),
  board: {
    path: "src/board.js",
    edits: [
      { oldText: '<p class="count">', newText: '<button id="my-tasks" aria-pressed="${onlyMine}">My tasks</button>\n      <p class="count">' },
      { oldText: "boardHtml();\n", newText: 'boardHtml(localStorage.getItem("my-tasks") === "true");\n' },
      { oldText: "  draw();\n}", newText: '  root.addEventListener("click", ({ target }) => {\n    if (target.id !== "my-tasks") return;\n    localStorage.setItem("my-tasks", target.ariaPressed !== "true");\n    draw();\n  });\n  draw();\n}' },
    ],
    save: true,
  },
  tests: {
    path: "test/my-tasks.test.js",
    content: `import assert from "node:assert/strict";
import test from "node:test";
import { boardHtml, startBoard } from "../src/board.js";

test("My tasks shows only Maya's tasks", () => {
  assert.match(boardHtml(true), /3 tasks/);
  assert.doesNotMatch(boardHtml(true), /Theo|Ines|Sam/);
});

test("My tasks is still selected after a refresh", () => {
  const saved = {};
  const localStorage = {
    getItem: (key) => saved[key] ?? null,
    setItem: (key, value) => { saved[key] = String(value); },
  };
  Object.defineProperty(globalThis, "localStorage", { value: localStorage });
  const openPage = () => {
    const page = { addEventListener: (type, listener) => { page[type] = listener; } };
    startBoard(page);
    return page;
  };

  openPage().click({ target: { id: "my-tasks", ariaPressed: "false" } });
  assert.match(openPage().innerHTML, /aria-pressed="true"/);
});
`,
  },
  command: { command: "npm test" },
};
