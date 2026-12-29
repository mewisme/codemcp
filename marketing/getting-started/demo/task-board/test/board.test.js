import assert from "node:assert/strict";
import test from "node:test";
import { boardHtml } from "../src/board.js";
import { visibleTasks } from "../src/filter.js";
import { tasks } from "../src/tasks.js";

test("the board shows every task", () => {
  assert.equal(visibleTasks(tasks).length, tasks.length);
  for (const task of tasks) assert.ok(boardHtml().includes(task.title));
});

test("each task stands in its column", () => {
  const [, toDo, inProgress, done] = boardHtml().split("<section>");
  assert.match(toDo, /Plan the spring release/);
  assert.match(inProgress, /Speed up the first load/);
  assert.match(done, /Fix the date on invoices/);
});
