import type { ReactNode } from "react";
import { color, font, ramp, span, travel } from "../../lib/design";
import { useT } from "../../lib/clock";
import { Icon } from "../../ui/Icon";
import { type, Words } from "../../ui/Type";
import { Board } from "../../surfaces/board/index";
import { T } from "./plan";

const X = 872, W = 952;
/** The head of the app before and after the change: the same component that the reward shows. */
const Head = ({ y, word, from, feature, children }: { y: number; word: string; from: number; feature: boolean; children?: ReactNode }) => {
  const t = useT(), p = ramp(t, from, from + 34);
  if (p <= 0) return null;
  const z = 1.56;
  return (
    <div style={{ position: "absolute", left: X, top: y + (1 - p) * 40, width: W, opacity: ramp(t, from, from + 10) }}>
      <div style={{ font: `600 33px/44px ${font.ui}`, color: feature ? color.green : color.soft }}>{word}</div>
      <div style={{ position: "relative", marginTop: 10, width: W, height: 176, borderRadius: 16, overflow: "hidden", boxShadow: `0 0 0 1.5px ${color.lineStrong}, 0 22px 44px -28px rgb(80 56 36 / 0.5)` }}>
        <div style={{ position: "absolute", left: -60, top: 0, width: 1200, height: 616, transform: `scale(${z})`, transformOrigin: "60px 0" }}><Board feature={feature} /></div>
      </div>
      {children}
    </div>
  );
};

const Chip = ({ at, icon, children }: { at: number; icon: string; children: string }) => {
  const t = useT(), p = ramp(t, at, at + 26);
  return <div style={{ display: "flex", alignItems: "center", gap: 12, height: 80, padding: "0 20px", borderRadius: 16, background: color.paper, boxShadow: `0 0 0 1.5px ${color.lineStrong}`, font: `600 28px/38px ${font.ui}`, color: color.ink, whiteSpace: "nowrap", opacity: p, transform: `translateY(${(1 - p) * 18}px)` }}><Icon name={icon} size={30} color={color.clay} />{children}</div>;
};
const Arrow = ({ at }: { at: number }) => {
  const t = useT(), p = ramp(t, at, at + 24, 0, 1, travel);
  return <svg width={62} height={24} style={{ flex: "none" }}><path d="M3 12 H56 M46 3 L57 12 L46 21" fill="none" stroke={color.clay} strokeWidth={5} strokeLinecap="round" strokeLinejoin="round" pathLength={1} strokeDasharray="1 1" strokeDashoffset={1 - p} /></svg>;
};

/** What the edit means, drawn beside the decision page. It is an illustration, and says so: the page itself shows no picture. */
export const Meaning = () => {
  const t = useT(), from = T.explain + 6, end = T.back + 4;
  if (t < from || t >= end) return null;
  return (
    <div style={{ position: "absolute", inset: 0, opacity: span(t, from, end, 12) }}>
      <div style={{ position: "absolute", left: 96, top: 92, display: "flex", alignItems: "center", gap: 20 }}>
        <Words text="What this edit changes" from={from} style={{ ...type.say, whiteSpace: "nowrap" }} />
        <span style={{ opacity: ramp(t, from + 10, from + 24), marginTop: 8, padding: "4px 16px 6px", borderRadius: 20, boxShadow: `inset 0 0 0 2px ${color.soft}`, font: `560 26px/34px ${font.ui}`, color: color.soft }}>Illustration</span>
      </div>
      <Head y={210} word="Before" from={T.before} feature={false} />
      <Head y={474} word="After: a button" from={T.after} feature />
      <div style={{ position: "absolute", left: X, top: 760, width: W }}>
        <div style={{ font: `600 33px/44px ${font.ui}`, color: color.green, opacity: ramp(t, T.kept, T.kept + 14) }}>And a choice the browser keeps</div>
        <div style={{ marginTop: 14, display: "flex", alignItems: "center", gap: 14 }}>
          <Chip at={T.kept + 6} icon="inspect">Click</Chip><Arrow at={T.kept + 22} /><Chip at={T.kept + 30} icon="save">Saved</Chip><Arrow at={T.kept + 46} /><Chip at={T.kept + 54} icon="refresh">Still on after a refresh</Chip>
        </div>
      </div>
    </div>
  );
};
