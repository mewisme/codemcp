import { useSyncExternalStore } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Icon } from "@/components/app/icon";
import { t } from "@/lib/i18n";
import type { EndReason, ViewerNotice, ViewerState } from "@/ui/browser-viewer";
import { FrameCanvas } from "./FrameCanvas";
import { getState, subscribeState } from "./viewer-state";
import { send } from "./viewer-bridge";

const reasonText = (r: EndReason | undefined): string => {
  switch (r) {
    case "closed": return t("web.viewer.reason_closed");
    case "session_closed": return t("web.viewer.reason_session_closed");
    case "tab_closed": return t("web.viewer.reason_tab_closed");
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
    <div className="cc-empty w-full max-w-md gap-2" role="status">
      <Icon name={icon} className="text-2xl text-muted-foreground" />
      <h1 className="cc-empty-title m-0">{title}</h1>
      <p className="cc-empty-text">{text}</p>
      {children}
    </div>
  );
}

/** Fills the space left in the viewer and puts its one card in the middle of it. */
function Centered({ children }: { children: React.ReactNode }) {
  return <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-4">{children}</div>;
}

/** Close, and the way on: retry while there may be something to watch, the Browser page once no session is left. */
function Actions({ s }: { s: ViewerState }) {
  return (
    <div className="flex flex-wrap justify-center gap-2 pt-2">
      <Button variant="outline" onClick={() => { send({ type: "close" }); }}>{t("web.viewer.close")}</Button>
      {s.remaining === 0
        ? <Button onClick={() => { send({ type: "browser" }); }}><Icon name="browser" />{t("web.viewer.open_browser")}</Button>
        : <Button onClick={() => { send({ type: "retry" }); }}><Icon name="sync" />{t("web.viewer.try_again")}</Button>}
    </div>
  );
}

function Ended({ s }: { s: ViewerState }) {
  const tabClosed = s.reason === "tab_closed" && s.remaining !== 0;
  let text = reasonText(s.reason);
  if (s.remaining === 0) text = `${text} ${t("web.viewer.no_session_left")}`;
  else if (tabClosed && s.remaining !== undefined) text = s.remaining === 1 ? t("web.viewer.one_tab_left") : t("web.viewer.tabs_left", { count: s.remaining });
  return (
    <Card icon="debug-disconnect" title={tabClosed ? t("web.viewer.the_browser_tab_was_closed") : t("web.viewer.the_live_view_ended")} text={text}>
      <Actions s={s} />
    </Card>
  );
}

/** The session and, when it has more than one, the tab being watched. */
function Toolbar({ s }: { s: ViewerState }) {
  const tabLabel = (id: string): string => t("web.viewer.tab_of", { index: s.tabs.indexOf(id) + 1, total: s.tabs.length });
  return (
    <header className="cc-viewer-toolbar">
      <Icon name="browser" className="cc-viewer-brand" />
      <h1 className="m-0 min-w-0 truncate text-sm font-semibold">{t("web.viewer.session_value", { value: s.sessionId })}</h1>
      <span className="text-muted-foreground">{s.mode === "headless" ? t("web.viewer.headless") : s.mode === "headed" ? t("web.viewer.headed") : t("web.viewer.unknown")}</span>
      {s.tabs.length > 1 && (
        <Select value={s.tab} onValueChange={(v) => { send({ type: "tab", tab: v }); }}>
          <SelectTrigger size="sm" className="ms-auto" aria-label={t("web.viewer.tab")}><SelectValue>{tabLabel(s.tab)}</SelectValue></SelectTrigger>
          <SelectContent align="end">
            {s.tabs.map((id) => <SelectItem key={id} value={id}>{`${tabLabel(id)} · ${id}`}</SelectItem>)}
          </SelectContent>
        </Select>
      )}
    </header>
  );
}

/** The live view: who controls the session, the button that changes it, and the picture. */
export function ViewerPage() {
  const s = useSyncExternalStore(subscribeState, getState);
  if (!s) return <p className="p-4 text-muted-foreground">{t("web.viewer.connecting_to_the_browser")}</p>;
  switch (s.phase) {
    case "starting": return <div className="flex h-screen flex-col"><Centered><Card icon="sync" title={t("web.viewer.connecting_to_the_browser")} text={t("web.viewer.the_picture_appears_in_a_moment")} /></Centered></div>;
    case "headed":
      return (
        <div className="flex h-screen flex-col">
          <Toolbar s={s} />
          <Centered>
            <Card icon="window" title={t("web.viewer.this_session_has_a_window_of_its_own")} text={t("web.viewer.a_browser_window_is_open_on_the_computer_that_runs_codemcp_focus_it_to_see_and_use_the_page_nothing_is_streamed_here")}>
              <Button onClick={() => { send({ type: "focus" }); }}><Icon name="window" />{t("web.viewer.focus_window")}</Button>
              {s.notice !== undefined && <p className="m-0 text-destructive" role="alert">{noticeText(s.notice)}</p>}
            </Card>
          </Centered>
        </div>
      );
    case "unavailable": {
      let text = s.notice !== undefined ? noticeText(s.notice) : t("web.viewer.this_session_cannot_be_watched");
      if (s.remaining === 0) text = t("web.viewer.no_session_left");
      return <div className="flex h-screen flex-col"><Centered><Card icon="warning" title={t("web.viewer.the_live_view_is_not_available")} text={text}><Actions s={s} /></Card></Centered></div>;
    }
    case "ended": return <div className="flex h-screen flex-col"><Centered><Ended s={s} /></Centered></div>;
    case "streaming":
      return (
        <div className="@container/viewer flex h-screen min-h-0 flex-col">
          <Toolbar s={s} />
          <div className="cc-viewer-body flex min-h-0 flex-1 flex-col gap-3">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <Icon name={s.controlling ? "account" : "eye"} className="cc-viewer-brand" />
              <div className="min-w-0 flex-1 basis-48" role="status">
                <p className="m-0 font-semibold">{s.controlling ? t("web.viewer.you_have_control") : t("web.viewer.you_are_watching")}</p>
                <p className="m-0 text-muted-foreground">{s.controlling ? t("web.viewer.the_agent_is_waiting") : t("web.viewer.the_agent_keeps_working")}</p>
              </div>
              <Button aria-pressed={s.controlling} onClick={() => { send({ type: "control", on: !s.controlling }); }}>
                {s.controlling ? t("web.viewer.release_control") : t("web.viewer.take_control")}
              </Button>
            </div>
            {s.notice !== undefined && (
              <Alert variant={s.notice === "frame_too_large" ? "default" : "destructive"}>
                <AlertTitle>{noticeText(s.notice)}</AlertTitle>
                {s.notice === "agent_busy" && <AlertDescription>{t("web.viewer.nothing_changed")}</AlertDescription>}
              </Alert>
            )}
            <div className="flex min-h-0 flex-1 items-start justify-center overflow-hidden">
              <FrameCanvas controlling={s.controlling} />
            </div>
            <p className="m-0 flex items-start gap-2 text-xs text-muted-foreground"><Icon name="lock" />{t("web.viewer.the_picture_can_show_anything_on_the_page_including_secrets_it_is_shown_only_in_this_tab_and_never_stored")}</p>
          </div>
        </div>
      );
  }
}
