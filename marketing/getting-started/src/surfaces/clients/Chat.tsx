import type { CSSProperties, ReactNode } from "react";
import { font, ramp } from "../../lib/design";
import { useT } from "../../lib/clock";
import { Icon } from "../../ui/Icon";
import { useTouch } from "../../ui/pointer";
import { Btn, Item, Pop, skins, Surface, Toggle, useSkin, type Skin } from "./kit";

/** A state of a tool call. `run` works, `wait` needs a person, `ok` came back, `no` was refused or failed. */
export interface ToolState { at: number; label: string; look: "run" | "wait" | "ok" | "no" }
/** `a` names the message as a target for camera, marks and cursor. */
export type ChatItem = { at: number; a?: string } & (
  | { kind: "user"; text: string }
  /** `speed`: film frames per word. `code` and **bold** are drawn as such. */
  | { kind: "say"; text: string; speed?: number }
  /** In the chat the tool is `execute`; `detail` names the real tool inside, e.g. "edit_file · src/board.js". */
  | { kind: "tool"; detail: string; tool?: string; states: ToolState[] }
  /** The provider's own question before a tool runs. `answer` is the frame of the click on Allow once; its anchor is "provider-allow". */
  | { kind: "ask"; detail: string; answer?: number }
  /** Anchor "copy"; `copied` is the frame of the click. */
  | { kind: "code"; file: string; code: string; copied?: number }
  | { kind: "note"; text: string; icon?: string }
);

export interface ChatProps {
  app: "Claude" | "ChatGPT" | "Practice client" | "Your MCP client" | "Local LLM app" | "AI chat";
  theme?: "light" | "dark";
  /** The line in the title bar, beside the name of the app. */
  title?: string;
  items: ChatItem[];
  /** Text typed into the message box from `from` to `to` and sent at `send`. */
  typed?: { from: number; to: number; send: number; text: string }[];
  /** CodeMCP is on in this chat from this frame. */
  connector?: number;
  /** The + menu: opened, Connectors opened, CodeMCP switched on, closed. Anchors "plus", "m-connectors", "m-codemcp". */
  menu?: { open: number; connectors: number; toggle: number; close: number };
  /** Size of the text; 17 for a window 620 to 760 wide. */
  size?: number;
}

const SKIN: Record<ChatProps["app"], Skin> = { Claude: skins.claude, ChatGPT: skins.chatgpt, "Practice client": skins.practice, "Your MCP client": skins.neutral, "Local LLM app": skins.practice, "AI chat": skins.claude };

/** Inline `code`, **bold** and @mentions, word by word from `at`. */
export const Rich = ({ text, at, speed, end }: { text: string; at: number; speed: number; end?: ReactNode }) => {
  const t = useT(), s = useSkin();
  let n = 0;
  return text.split("\n").map((line, l, all) => (
    <div key={l} style={{ minHeight: line ? undefined : "0.6em" }}>
      {line.split(/(`[^`]+`|\*\*[^*]+\*\*|@CodeMCP)/).filter(Boolean).map((part, i) => {
        const code = part.startsWith("`"), bold = part.startsWith("**") || part === "@CodeMCP";
        const words = code ? [part.slice(1, -1)] : (part.startsWith("**") ? part.slice(2, -2) : part).split(/(?<=\s)/);
        return words.map((w, k) => {
          const look: CSSProperties = code ? { font: `500 0.9em ${font.mono}`, background: s.tint, boxShadow: `0 0 0 1px ${s.line}`, padding: "1px 5px", borderRadius: 5, whiteSpace: "nowrap" } : bold ? { fontWeight: 660 } : {};
          return <span key={`${i}-${k}`} style={{ opacity: ramp(t, at + n * speed, at + n++ * speed + 9), ...look }}>{w}</span>;
        });
      })}{l === all.length - 1 && end}
    </div>
  ));
};

/** A new message opens its own room, so the messages above glide. */
const Grow = ({ at, end, children }: { at: number; end?: boolean; children: ReactNode }) => {
  const t = useT();
  if (t < at) return null;
  const p = ramp(t, at, at + 22);
  return (
    <div style={{ display: "grid", gridTemplateRows: `${p}fr`, justifyItems: end ? "end" : "stretch" }}>
      <div style={{ minHeight: 0, overflow: p < 1 ? "hidden" : undefined, opacity: p }}><div style={{ paddingBottom: "1.15em" }}>{children}</div></div>
    </div>
  );
};

const LOOK = { run: "sync", wait: "clock", ok: "pass", no: "error" } as const;

const Tool = ({ m }: { m: Extract<ChatItem, { kind: "tool" }> }) => {
  const t = useT(), s = useSkin();
  const state = m.states.findLast((x) => x.at <= t);
  const tone = state && { run: s.soft, wait: s.wait, ok: s.ok, no: s.no }[state.look];
  return (
    <div style={{ borderRadius: s.radius, background: s.raised, boxShadow: `inset 0 0 0 1.5px ${state?.look === "wait" ? s.wait : s.line}`, padding: "0.65em 0.9em", display: "grid", gap: "0.2em" }}>
      <div style={{ display: "flex", alignItems: "center", gap: "0.5em", fontWeight: 600 }}>
        <Icon name="tools" size={17} color={s.soft} />CodeMCP<span style={{ font: `500 0.92em ${font.mono}`, color: s.soft }}>{m.tool ?? "execute"}</span>
        <span style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: "0.4em", fontWeight: 600, fontSize: "0.94em", color: tone, minHeight: "1.5em", whiteSpace: "nowrap" }}>
          {state && <><span style={{ display: "grid", transform: state.look === "run" ? `rotate(${t * 5}deg)` : undefined }}><Icon name={LOOK[state.look]} size={17} /></span>{state.label}</>}
        </span>
      </div>
      <div style={{ font: `450 0.9em/1.5 ${font.mono}`, letterSpacing: "-0.02em", color: s.text, overflowWrap: "anywhere" }}>{m.detail}</div>
    </div>
  );
};

const Ask = ({ m, app }: { m: Extract<ChatItem, { kind: "ask" }>; app: string }) => {
  const t = useT(), s = useSkin();
  const p = m.answer === undefined ? 0 : ramp(t, m.answer + 5, m.answer + 23);
  if (p >= 1) return null;
  return (
    <div style={{ display: "grid", gridTemplateRows: `${1 - p}fr` }}><div style={{ minHeight: 0, overflow: "hidden", opacity: 1 - p }}>
      <div style={{ borderRadius: s.radius, background: s.tint, padding: "0.85em 1em 0.95em" }}>
        <div style={{ fontWeight: 600 }}>{app} wants to use CodeMCP</div>
        <div style={{ font: `450 0.9em/1.6 ${font.mono}`, color: s.soft }}>{m.detail}</div>
        <div style={{ display: "flex", gap: 10, marginTop: 10 }}><Btn a="provider-allow" label="Allow once" /><Btn a="provider-always" label="Always allow" look="quiet" /></div>
      </div>
    </div></div>
  );
};

const Code = ({ m }: { m: Extract<ChatItem, { kind: "code" }> }) => {
  const t = useT(), s = useSkin(), { hover } = useTouch("copy"), done = m.copied !== undefined && t >= m.copied;
  return (
    <div style={{ borderRadius: s.radius, overflow: "hidden", background: s === skins.dark ? "#141412" : "#262421", color: "#ECEBE6" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "0.5em 0.9em", borderBottom: "1px solid rgb(236 234 225 / 0.13)", font: `500 0.88em/1.7 ${font.mono}`, color: "#BBB8AE" }}>
        {m.file}<span data-a="copy" style={{ display: "flex", alignItems: "center", gap: 6, padding: "1px 8px", borderRadius: 6, background: hover ? "rgb(236 234 225 / 0.14)" : undefined, color: hover || done ? "#ECEBE6" : undefined }}><Icon name={done ? "check" : "copy"} size={15} />{done ? "Copied" : "Copy"}</span>
      </div>
      <pre style={{ margin: 0, padding: "0.75em 0.9em 0.9em", font: `450 0.9em/1.55 ${font.mono}`, whiteSpace: "pre-wrap" }}>{m.code}</pre>
    </div>
  );
};

const Message = ({ m, app }: { m: ChatItem; app: string }) => {
  const s = useSkin();
  if (m.kind === "user") return <div data-a={m.a} style={{ maxWidth: "30em", padding: "0.62em 1em 0.7em", borderRadius: s.radius + 6, background: s.bubble }}><Rich text={m.text} at={-1e6} speed={0} /></div>;
  if (m.kind === "note") return <div data-a={m.a} style={{ display: "flex", alignItems: "center", gap: 10, color: s.soft, fontSize: "0.92em" }}><Icon name={m.icon ?? "plug"} size={16} color={s.focus} />{m.text}</div>;
  return (
    <div data-a={m.a}>
      {m.kind === "say" && <Rich text={m.text} at={m.at + 5} speed={m.speed ?? 2.4} />}
      {m.kind === "tool" && <Tool m={m} />}
      {m.kind === "ask" && <Ask m={m} app={app} />}
      {m.kind === "code" && <Code m={m} />}
    </div>
  );
};

/** A chat with an AI client. It fills its parent and keeps the newest message in view. Anchors: "plus", "composer", "send", "chip" and every `a`. */
export const Chat = ({ app, theme = "light", title, items, typed = [], connector, menu, size = 17 }: ChatProps) => {
  const t = useT();
  const s = theme === "dark" ? skins.dark : SKIN[app];
  const live = typed.find((x) => t >= x.from - 50 && t < x.send);
  const text = live ? live.text.slice(0, Math.round(ramp(t, live.from, live.to, 0, live.text.length, (x) => x))) : "";
  const caret = live && (t % 60 < 34 || (t > live.from && t < live.to));
  const on = connector !== undefined && t >= connector;
  return (
    <Surface skin={s}>
      <div style={{ position: "absolute", inset: 0, display: "flex", flexDirection: "column", fontSize: size, lineHeight: 1.5 }}>
        <div style={{ height: 48, flex: "none", display: "flex", alignItems: "center", gap: 10, padding: "0 22px", borderBottom: `1px solid ${s.line}`, background: s.side }}>
          <span style={{ fontWeight: 660 }}>{app}</span>{title && <span style={{ color: s.soft }}>{title}</span>}
        </div>
        <div style={{ flex: 1, minHeight: 0, overflow: "hidden", display: "flex", flexDirection: "column-reverse", padding: "0 22px" }}>
          <div style={{ flexShrink: 0, minHeight: "100%", width: "100%", maxWidth: 760, margin: "0 auto", paddingTop: 20, boxSizing: "border-box" }}>
            {items.map((m, i) => <Grow key={i} at={m.at} end={m.kind === "user"}><Message m={m} app={app} /></Grow>)}
          </div>
        </div>
        <div style={{ flex: "none", padding: "4px 22px 18px" }}>
          <div data-a="composer" style={{ position: "relative", maxWidth: 760, margin: "0 auto", minHeight: 92, boxSizing: "border-box", display: "flex", flexDirection: "column", justifyContent: "space-between", gap: 8, padding: "11px 12px 10px 16px", borderRadius: s.radius + 6, background: s.raised, boxShadow: `inset 0 0 0 1.5px ${live ? s.faint : s.strong}, 0 6px 18px -12px rgb(36 31 27 / 0.3)` }}>
            <div style={{ color: text ? s.text : s.faint }}>{text ? <Rich text={text} at={-1e6} speed={0} end={caret && <Caret />} /> : <>{caret && <Caret />}Message</>}</div>
            <div style={{ display: "flex", alignItems: "center", gap: 10, height: 32 }}>
              <Round a="plus" icon="add" />
              {on && <span data-a="chip" style={{ display: "flex", alignItems: "center", gap: 6, height: 28, padding: "0 11px", borderRadius: 14, background: s.tint, color: s.text, fontSize: "0.9em", fontWeight: 580, opacity: ramp(t, connector!, connector! + 12) }}><Icon name="plug" size={15} color={s.focus} />CodeMCP</span>}
              <span style={{ marginLeft: "auto" }}><Round a="send" icon="arrow-up" full={text !== ""} /></span>
            </div>
            {menu && (
              <>
                <Pop from={menu.open} to={menu.close} origin="0 100%" style={{ left: 8, bottom: 52, width: 230, padding: 6 }}>
                  <Item a="m-files" icon="file-add" label="Add files" />
                  <Item a="m-connectors" icon="plug" label="Connectors" end={<Icon name="chevron-right" size={17} color={s.soft} />} />
                </Pop>
                <Pop from={menu.connectors} to={menu.close} origin="0 80%" style={{ left: 246, bottom: 52, width: 230, padding: 6 }}>
                  <Item a="m-codemcp" icon="tools" label="CodeMCP" end={<Toggle at={menu.toggle} />} />
                </Pop>
              </>
            )}
          </div>
        </div>
      </div>
    </Surface>
  );
};

const Caret = () => <span style={{ display: "inline-block", width: 2, height: "1.15em", verticalAlign: "-0.2em", margin: "0 1px", background: useSkin().focus }} />;

const Round = ({ a, icon, full }: { a: string; icon: string; full?: boolean }) => {
  const s = useSkin(), { hover, down } = useTouch(a);
  const send = full !== undefined;
  return <span data-a={a} style={{ width: 32, height: 32, borderRadius: 16, display: "grid", placeItems: "center", transform: down ? "scale(0.92)" : undefined, background: send ? (full ? s.main : s.tint) : hover ? s.tint : undefined }}><Icon name={icon} size={19} color={full ? s.onMain : s.soft} /></span>;
};
