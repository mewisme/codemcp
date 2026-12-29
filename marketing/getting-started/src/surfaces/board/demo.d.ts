/** The demo is plain JavaScript; the film reads its data and its user, not a copy of them. */
declare module "*/task-board/src/filter.js" {
  export const currentUser: string;
}
declare module "*/task-board/src/tasks.js" {
  export const tasks: { title: string; owner: string; status: string; tag: string }[];
}
