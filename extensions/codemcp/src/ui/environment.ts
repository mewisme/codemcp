import type { FolderUri } from "@codemcp/protocol";

/** `local`, or the remote authority (`wsl+Debian`, `ssh-remote+host`): part of the workspace identity, so it must never change its form. */
export function environmentId(folders: readonly FolderUri[]): string {
  const first = folders[0];
  return first && first.scheme !== "file" && first.authority ? first.authority : "local";
}

/**
 * What the owner is shown. An extension that runs on the remote side sees its folders as plain `file` ones, so only the
 * editor's `remoteName` (`wsl`, `ssh-remote`) tells that the window is not on the owner's own machine.
 */
export function environmentName(folders: readonly FolderUri[], remoteName: string | undefined): string {
  const id = environmentId(folders);
  return id === "local" && remoteName ? remoteName : id;
}
