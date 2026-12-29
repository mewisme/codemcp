import { currentUser } from "../../../demo/task-board/src/filter.js";
import { tasks } from "../../../demo/task-board/src/tasks.js";

export interface Task { title: string; owner: string; status: string; tag: string }
export const TASKS: readonly Task[] = tasks;
export const ME: string = currentUser;
export const COLUMNS = ["To do", "In progress", "Done"] as const;

/** Where a task stands: column, row among all tasks, and row among Maya's own. */
export const PLACES = TASKS.map((task) => {
  const column = COLUMNS.findIndex((c) => c === task.status);
  const peers = TASKS.filter((x) => x.status === task.status);
  return { task, column, row: peers.indexOf(task), mine: task.owner === ME, mineRow: peers.filter((x) => x.owner === ME).indexOf(task) };
});
