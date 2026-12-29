import type { ReactNode } from "react";
import { font } from "../../lib/design";
import { useT } from "../../lib/clock";
import { Icon } from "../../ui/Icon";
import { useTouch } from "../../ui/pointer";
import { face, skins, Surface } from "./kit";

/** Height of the browser's own bar; the page fills the rest. */
export const BAR = 46;

/** A web browser around a page. `reload` is the frame of the click on the reload button (anchor "reload"); the address has the anchor "address". */
export const Browser = ({ address, theme = "light", reload, children }: { address: string; theme?: "light" | "dark"; reload?: number; children: ReactNode }) => {
  const t = useT(), { hover, down } = useTouch("reload");
  const s = theme === "dark" ? skins.dark : skins.claude;
  const turning = reload !== undefined && t >= reload && t < reload + 36;
  const [, host = address, path = ""] = /^(?:https?:\/\/)?([^/]+)(.*)$/.exec(address) ?? [];
  return (
    <Surface skin={s}>
      <div style={{ position: "absolute", left: 0, right: 0, top: 0, height: BAR, boxSizing: "border-box", display: "flex", alignItems: "center", gap: 14, padding: "0 16px", background: s.side, borderBottom: `1px solid ${s.line}` }}>
        <Icon name="arrow-left" size={18} color={s.soft} /><Icon name="arrow-right" size={18} color={s.strong} />
        <span data-a="reload" style={{ width: 30, height: 30, borderRadius: 8, display: "grid", placeItems: "center", background: hover ? s.bubble : undefined, transform: down ? "scale(0.92)" : undefined }}><span style={{ display: "grid", transform: turning ? `rotate(${(t - reload) * 10}deg)` : undefined }}><Icon name="refresh" size={18} color={s.text} /></span></span>
        <div data-a="address" style={{ flex: 1, maxWidth: 660, height: 30, borderRadius: 15, display: "flex", alignItems: "center", gap: 8, padding: "0 14px", background: s.raised, boxShadow: `inset 0 0 0 1px ${s.line}`, whiteSpace: "nowrap", ...face(15, 480, s.soft) }}>
          <Icon name={host.startsWith("localhost") ? "info" : "lock"} size={14} color={s.soft} /><span><span style={{ color: s.text }}>{host}</span>{path}</span>
        </div>
      </div>
      <div style={{ position: "absolute", left: 0, right: 0, top: BAR, bottom: 0, overflow: "hidden", background: theme === "dark" ? s.bg : "#fff" }}>{children}</div>
    </Surface>
  );
};

/** The page a client opens while CodeMCP waits for the decision in VS Code. Anchors: "wait-title", "wait-code". */
export const SignInWaiting = ({ code }: { code: string }) => (
  <div style={{ position: "absolute", inset: 0, padding: "56px 64px", boxSizing: "border-box", background: "#fff", color: "#111" }}>
    <div data-a="wait-title" style={{ width: "fit-content", font: `700 32px/42px ${font.ui}`, letterSpacing: "-0.015em", whiteSpace: "nowrap" }}>Waiting for approval in VS Code</div>
    <div style={{ marginTop: 14, maxWidth: 540, font: `430 19px/29px ${font.ui}` }}>Approve this connection in your VS Code window, and only if it shows the same code. This page continues automatically.</div>
    <div data-a="wait-code" style={{ marginTop: 28, width: "fit-content", font: `700 38px/48px ${font.mono}`, letterSpacing: "0.08em" }}>{code}</div>
  </div>
);
