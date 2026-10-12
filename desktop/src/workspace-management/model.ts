export type ResourceKind = "workspaces" | "containers"
export type EditorAction =
  | "register"
  | "relocate"
  | "access-add"
  | "container-create"
  | "container-rename"
export type DangerAction = "unregister" | "purge" | "container-delete"
export type Action =
  | EditorAction
  | DangerAction
  | "access-remove"
  | "container-add"
  | "container-remove"
export const panelHeight = "h-[max(20rem,calc(100dvh-21rem))] max-h-[74rem]"
