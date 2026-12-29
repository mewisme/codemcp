/** A sensible answer from a chat that has never seen the project. */
export const answer = `const KEY = "my-tasks"
const mine = () =>
  localStorage.getItem(KEY) === "true"

export const visibleTasks =
  (all, me) => mine()
  ? all.filter((t) => t.owner === me)
  : all`;
/** What the chat adds after each error, always blind. */
export const fixes = ['export const currentUser = "me"', "const store = globalThis.localStorage"] as const;

/** What `npm test` prints in the demo project after pasting the answer, then each fix on top, into src/filter.js (Node 26). */
export const errors = [
  "SyntaxError: The requested module './filter.js' does not provide an export named 'currentUser'",
  "TypeError: Cannot read properties of undefined (reading 'getItem')",
  "TypeError: Cannot read properties of undefined (reading 'getItem')",
] as const;

export const request = 'Add a "My tasks" filter. Keep it selected when I refresh the page, and test that it works.';
