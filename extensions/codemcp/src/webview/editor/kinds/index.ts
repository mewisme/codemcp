// The fields of each kind of editor.
import type * as React from "react";
import type { EditorKind } from "@/ui/editors/protocol";
import type { EditorFormProps } from "@/webview/editor/types";
import { NamedForm } from "@/webview/editor/kinds/named";
import { McpServerForm } from "@/webview/editor/kinds/mcp-server";
import { RoutingForm } from "@/webview/editor/kinds/routing";
import { BearerForm } from "@/webview/editor/kinds/bearer";
import { ModelForm } from "@/webview/editor/kinds/model";
import { OAuthClientForm } from "@/webview/editor/kinds/oauth-client";
import { GatewayForm } from "@/webview/editor/kinds/gateway";
import { ProfileForm } from "@/webview/editor/kinds/profile";

// Each kind types its own draft and view model; the shell only passes them through.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type EditorForm = React.ComponentType<EditorFormProps<any, any>>;

export const FORMS: Partial<Record<EditorKind, EditorForm>> = {
  "mcp-server": McpServerForm,
  routing: RoutingForm,
  named: NamedForm,
  bearer: BearerForm,
  model: ModelForm,
  "oauth-client": OAuthClientForm,
  profile: ProfileForm,
  gateway: GatewayForm,
};
