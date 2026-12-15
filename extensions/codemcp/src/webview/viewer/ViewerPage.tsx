import { useSyncExternalStore } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Codicon } from "@/components/app/codicon";
import { t } from "@/lib/i18n";
import type { EndReason, ViewerNotice, ViewerState } from "@/ui/browser-viewer";
import { FrameCanvas } from "./FrameCanvas";
import { getState, subscribeState } from "./viewer-state";
import { send } from "./viewer-bridge";

const reasonText = (r: EndReason | undefined): string => {
  switch (r) {
    case "closed": return t("web.viewer.reason_closed");
    case "session_closed": return t("web.viewer.reason_session_closed");
    case "window_closed": return t("web.viewer.reason_window_closed");
    case "workspace_changed": return t("web.viewer.reason_workspace_changed");
    case "stalled": return t("web.viewer.reason_stalled");
    case "gateway_gone": return t("web.viewer.reason_gateway_gone");
    case "failed":
    case undefined: return t("web.viewer.reason_failed");
  }
};

const noticeText = (n: ViewerNotice): string => {
  switch (n) {
    case "agent_busy": return t("web.viewer.notice_agent_busy");
    case "other_viewer": return t("web.viewer.notice_other_viewer");
    case "frame_too_large": return t("web.viewer.notice_frame_too_large");
    case "input_refused": return t("web.viewer.notice_input_refused");
    case "control_failed": return t("web.viewer.notice_control_failed");
    case "unavailable_here": return t("web.viewer.notice_unavailable_here");
  }
};

function Card({ icon, title, text, children }: { icon: string; title: string; text: string; children?: React.ReactNode }) {
  return (
    <div className="mx-auto mt-10 flex max-w-md flex-col items-center gap-3 rounded-lg border bg-card p-6 text-center text-card-foreground" role="status">
      <Codicon name={icon} className="text-2xl text-muted-foreground" />
      <h1 className="m-0 text-base font-semibold">{title}</h1>
      <p className="m-0 text-muted-foreground">{text}</p>
      {children}
    </div>
  );
}

function Header({ s }: { s: ViewerState }) {
  return (
    <header className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <h1 className="m-0 min-w-0 truncate text-sm font-semibold">{t("web.viewer.session_value", { value: s.sessionId })}</h1>
      <Badge variant="outline">{s.mode === "headless" ? t("web.viewer.headless") : s.mode === "headed" ? t("web.viewer.headed") : t("web.viewer.unknown")}</Badge>
      {s.tabs.length > 1 && (
        <ToggleGroup type="single" size="sm" variant="outline" value={s.tab} aria-label={t("web.viewer.tab")} onValueChange={(v) => { if (v !== "") send({ type: "tab", tab: v }); }}>
          {s.tabs.map((id) => <ToggleGroupItem key={id} value={id}>{id}</ToggleGroupItem>)}
        </ToggleGroup>
      )}
    </header>
  );
}

/** The live view: a picture, one button to take control and one sentence on what that does to the agent. */
export function ViewerPage() {
  const s = useSyncExternalStore(subscribeState, getState);
  if (!s) return <p className="p-4 text-muted-foreground">{t("web.viewer.connecting_to_the_browser")}</p>;
  switch (s.phase) {
    case "starting": return <Card icon="sync" title={t("web.viewer.connecting_to_the_browser")} text={t("web.viewer.the_picture_appears_in_a_moment")} />;
    case "headed":
      return (
        <div className="p-4">
          <Header s={s} />
          <Card icon="window" title={t("web.viewer.this_session_has_a_window_of_its_own")} text={t("web.viewer.a_browser_window_is_open_on_the_computer_that_runs_codemcp_focus_it_to_see_and_use_the_page_nothing_is_streamed_here")}>
            <Button onClick={() => { send({ type: "focus" }); }}><Codicon name="window" />{t("web.viewer.focus_window")}</Button>
            {s.notice !== undefined && <p className="m-0 text-destructive" role="alert">{noticeText(s.notice)}</p>}
          </Card>
        </div>
      );
    case "unavailable": return <Card icon="warning" title={t("web.viewer.the_live_view_is_not_available")} text={s.notice !== undefined ? noticeText(s.notice) : t("web.viewer.this_session_cannot_be_watched")} />;
    case "ended": return <Card icon="debug-disconnect" title={t("web.viewer.the_live_view_ended")} text={reasonText(s.reason)} />;
    case "streaming":
      return (
        <div className="@container/viewer flex h-screen min-h-0 flex-col gap-3 p-3">
          <Header s={s} />
          <div className="flex flex-wrap items-center gap-3">
            <Button variant={s.controlling ? "default" : "outline"} size="sm" aria-pressed={s.controlling} onClick={() => { send({ type: "control", on: !s.controlling }); }}>
              <Codicon name={s.controlling ? "debug-pause" : "play"} />{s.controlling ? t("web.viewer.release_control") : t("web.viewer.take_control")}
            </Button>
            <p className="m-0 min-w-0 flex-1 text-xs text-muted-foreground">{s.controlling ? t("web.viewer.you_are_controlling_this_browser_the_agent_waits_until_you_release_control_press_shift_escape_to_release_it") : t("web.viewer.you_are_watching_the_agent_keeps_working_take_control_to_click_or_type")}</p>
          </div>
          {s.notice !== undefined && (
            <Alert variant={s.notice === "frame_too_large" ? "default" : "destructive"}>
              <AlertTitle>{noticeText(s.notice)}</AlertTitle>
              {s.notice === "agent_busy" && <AlertDescription>{t("web.viewer.nothing_changed")}</AlertDescription>}
            </Alert>
          )}
          <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden">
            <FrameCanvas controlling={s.controlling} />
          </div>
          <p className="m-0 text-[0.6875rem] text-muted-foreground">{t("web.viewer.the_picture_can_show_anything_on_the_page_including_secrets_it_is_shown_only_in_this_tab_and_never_stored")}</p>
        </div>
      );
  }
}
