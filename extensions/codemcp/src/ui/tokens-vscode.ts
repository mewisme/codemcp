// The editor side of tokens-flow.ts. A new token is shown once by the `reveal` dialog of the surface that asked (the dialog over
// the owner's Control Center, or the editor's own list when the page cannot show it). It is sent only as that dialog's value:
// never in the page state, a notification or a log, and closing the dialog forgets it. Copying is done by the host.
import { t } from "../i18n.js";
import { nativeDialogs } from "./flow-vscode.js";
import { currentSurface } from "./page-dialogs.js";

export function revealToken(name: string, secret: string): Promise<void> {
  return (currentSurface() ?? nativeDialogs).reveal(t("ui.tokens_vscode.token_created", { name }), t("ui.tokens_vscode.shown_only_now"), [{ label: t("ui.tokens_vscode.bearer_token"), text: secret }]);
}
