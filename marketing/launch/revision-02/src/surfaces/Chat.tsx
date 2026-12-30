/** A generic AI client of our own design: one conversation from the first question to the commit. 760 x 1080, light theme. */
import type { ReactNode } from "react";
import { T } from "../lib/timeline.ts";
import { font, ramp, travel } from "../lib/tokens.ts";
import { CONNECTED, DONE, FADE, FLOOR, FOUND, HEADER, INSET, layoutOf, LINE, OFFER, REPLY, START, streamed, streamHeight, W, type Block, type Stream } from "./desk/chat-layout.ts";
import { Icon } from "./desk/icons.tsx";
import { ui } from "./desk/theme.ts";
import { cardHeight, Dot, FIXING, LOOKING, ToolCard } from "./desk/ToolCard.tsx";
import { QUESTION, typedAt } from "./desk/typing.ts";

const TEXT = 28;
const ASKED = ["A customer was charged twice", "for one order. Find out why."];

/** The composer waits in the middle of an empty chat and moves to the bottom with the first message. */
const HOME = { top: 446, h: 188 };
const DOCKED = { top: 962, h: 86 };
/** Text leaves under the header without a cut line. */
const UNDER_HEADER = `linear-gradient(transparent, #000 ${FADE}px)`;
const docked = (f: number): number => ramp(f, T.send, T.send + 16, 0, 1, travel);
const mix = (a: number, b: number, t: number): number => a + (b - a) * t;

/** Spans in which the assistant is busy: the composer offers Stop. */
const BUSY = [[T.send, T.replyEnd], [CONNECTED, OFFER.to], [T.callEdit, DONE.to]] as const;

function Said({ s, f }: { s: Stream; f: number }) {
  const lines = streamed(s, f);
  const writing = f < s.to;
  const last = Math.max(0, lines.length - 1);
  return (
    <div style={{ fontSize: TEXT, lineHeight: `${LINE}px`, color: ui.ink, whiteSpace: "pre" }}>
      {(lines.length > 0 ? lines : [""]).map((text, i) => (
        <div key={i} style={{ height: LINE, display: "flex", alignItems: "center" }}>
          {text}
          {writing && i === last && <span style={{ width: 11, height: 26, marginLeft: text ? 2 : 0, background: ui.clay }} />}
        </div>
      ))}
    </div>
  );
}

function Asked({ f }: { f: number }) {
  // It leaves the composer and settles at its place in the conversation.
  const rise = 1 - ramp(f, T.send, T.send + 14);
  return (
    <div style={{ display: "flex", justifyContent: "flex-end", transform: `translateY(${rise * 128}px)` }}>
      <div style={{ padding: "20px 28px", borderRadius: "22px 22px 6px 22px", background: ui.select, fontSize: TEXT, lineHeight: "40px", whiteSpace: "pre" }}>
        {ASKED.map((l) => <div key={l}>{l}</div>)}
      </div>
    </div>
  );
}

function Connected() {
  const rule = <span style={{ flex: 1, height: 1.5, background: ui.line }} />;
  return (
    <div style={{ height: 32, display: "flex", alignItems: "center", gap: 18, fontSize: 22, color: ui.soft }}>
      {rule}
      <span style={{ display: "flex", alignItems: "center", gap: 9 }}>
        <Icon name="plug" size={22} style={{ color: ui.clay }} />
        <span>CodeMCP connected<Dot />checkout</span>
      </span>
      {rule}
    </div>
  );
}

const BLOCKS: readonly (Block & { view: (f: number) => ReactNode })[] = [
  { id: "asked", at: T.send, gap: 0, height: () => 120, view: (f) => <Asked f={f} /> },
  { id: "reply", at: T.send + 10, gap: 38, height: streamHeight(REPLY), view: (f) => <Said s={REPLY} f={f} /> },
  { id: "connected", at: CONNECTED, gap: 40, height: () => 32, view: () => <Connected /> },
  { id: "start", at: CONNECTED + 6, gap: 34, height: streamHeight(START), view: (f) => <Said s={START} f={f} /> },
  { id: "looking", at: T.callSearch, gap: 24, height: cardHeight(LOOKING), view: (f) => <ToolCard calls={LOOKING} f={f} /> },
  { id: "found", at: T.foundReply - 8, gap: 30, height: streamHeight(FOUND), view: (f) => <Said s={FOUND} f={f} /> },
  { id: "offer", at: OFFER.from, gap: 18, height: streamHeight(OFFER), view: (f) => <Said s={OFFER} f={f} /> },
  { id: "fixing", at: T.callEdit, gap: 26, height: cardHeight(FIXING), view: (f) => <ToolCard calls={FIXING} f={f} /> },
  { id: "done", at: DONE.from, gap: 30, height: streamHeight(DONE), view: (f) => <Said s={DONE} f={f} /> },
];

const layout = layoutOf(BLOCKS);

function Composer({ f }: { f: number }) {
  const p = docked(f);
  const typed = f < T.send ? QUESTION.slice(0, typedAt(f)) : "";
  const busy = BUSY.some(([a, b]) => f >= a && f < b);
  const typing = f >= T.typeStart - 4 && f < T.typeEnd + 4;
  const caret = f < T.send && (typing || f % 64 < 34);
  const live = busy || typed !== "";
  return (
    <div style={{ position: "absolute", left: mix(44, 32, p), right: mix(44, 32, p), top: mix(HOME.top, DOCKED.top, p), height: mix(HOME.h, DOCKED.h, p), borderRadius: 26, background: ui.paper, border: `2px solid ${ui.lineStrong}`, boxSizing: "border-box" }}>
      <div style={{ position: "absolute", left: mix(28, 72, p), right: 28, top: mix(22, 21, p), fontSize: TEXT, lineHeight: "40px", whiteSpace: "pre-wrap", color: ui.ink }}>
        {typed}
        {caret && <span style={{ display: "inline-block", width: 3, height: 32, margin: "0 -3px 0 0", verticalAlign: -6, background: ui.clay }} />}
        {typed === "" && <span style={{ color: ui.faint, marginLeft: caret ? 5 : 0 }}>Message</span>}
      </div>
      <Icon name="add" size={30} style={{ position: "absolute", left: 24, bottom: 26, color: ui.soft }} />
      <span style={{ position: "absolute", right: 14, bottom: 14, width: 54, height: 54, borderRadius: 27, display: "flex", alignItems: "center", justifyContent: "center", background: live ? ui.clay : ui.line, color: live ? "#fff" : ui.soft }}>
        {busy ? <span style={{ width: 18, height: 18, borderRadius: 4, background: "currentColor" }} /> : <Icon name="arrow-up" size={30} />}
      </span>
    </div>
  );
}

export function Chat({ f }: { f: number }) {
  const tops = new Map(layout(f).map((p) => [p.id, p.top]));
  return (
    <div style={{ position: "relative", width: W, height: 1080, overflow: "hidden", borderRadius: 22, background: ui.paper, fontFamily: font.ui, color: ui.ink }}>
      <div style={{ position: "absolute", left: 0, right: 0, top: HEADER, height: FLOOR - HEADER, overflow: "hidden", maskImage: UNDER_HEADER }}>
        {BLOCKS.map((b) => {
          const top = tops.get(b.id);
          return top !== undefined && <div key={b.id} style={{ position: "absolute", left: INSET, right: INSET, top: top - HEADER }}>{b.view(f)}</div>;
        })}
      </div>
      <div style={{ position: "absolute", left: 0, right: 0, top: 0, height: HEADER, boxSizing: "border-box", borderBottom: `1.5px solid ${ui.line}`, padding: `0 ${INSET}px`, display: "flex", alignItems: "center", fontSize: 25, fontWeight: 600 }}>
        New chat
      </div>
      <Composer f={f} />
    </div>
  );
}
