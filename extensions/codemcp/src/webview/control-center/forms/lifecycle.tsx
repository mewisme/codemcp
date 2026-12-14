import * as React from "react";
import { useSnapshot } from "@/lib/host-state";
import { formsStore } from "@/webview/control-center/forms/session";

/** Renders nothing: drops every typed secret when the person moves to another section or the set of forms on the page changes. */
export function FormsLifecycle(): null {
  const snap = useSnapshot();
  const last = React.useRef<string | undefined>(undefined);
  const key = snap === undefined ? undefined : `${snap.page.route}\u0000${snap.page.blocks.flatMap((b) => (b.t === "form" ? [b.form.formId] : [])).join("|")}`;
  React.useEffect(() => {
    if (key === undefined) return;
    if (last.current !== undefined && last.current !== key) formsStore.purgeSecrets();
    last.current = key;
  }, [key]);
  return null;
}
