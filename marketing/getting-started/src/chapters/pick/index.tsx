import { color, font, ramp, settle, travel } from "../../lib/design";
import { useT } from "../../lib/clock";
import { chapter, clock } from "../../lib/timeline";
import { ChapterTitle } from "../../ui/Chapter";
import { Icon } from "../../ui/Icon";
import { Callout, Say } from "../../ui/Type";
import { T } from "./plan";

interface Route { client: string; where: string; from: number; facts: [string, string[]][] }

const ROUTES: Route[] = [
  { client: "Claude", where: "on the web", from: chapter("claude").from, facts: [["Plan", ["Free currently allows", "one custom connector"]], ["You need", ["Quick: no domain", "Named: your own domain"]]] },
  { client: "ChatGPT", where: "on the web", from: chapter("chatgpt").from, facts: [["Plan", ["Add from Plugins → +"]], ["You need", ["Cloudflare: as for Claude", "OpenAI: Platform access"]]] },
  { client: "Other MCP clients", where: "", from: chapter("other").from, facts: [["Plan", ["The client's own rules"]], ["You need", ["A client that accepts", "a custom MCP server"]]] },
  { client: "Local LLM", where: "on this computer", from: chapter("bearer").from, facts: [["Plan", ["None, it is your own model"]], ["You need", ["An app with MCP support"]]] },
];

/** Closed height of each row; ChatGPT has a second way in. */
const SLIM = [112, 168, 112, 168], OPEN = 198, GAP = 14, TOP = 206;
/** Where the way in begins, and the lane that ties the rows with the same way together. */
const WAY = 744, LANE = WAY + 31;
const COLUMNS = [44, 816];
/** Top and height of the pill that names the way in. */
const PILL = { y: 25, h: 62 };

const Lane = ({ top, height, p }: { top: number; height: number; p: number }) => <div style={{ position: "absolute", left: LANE - 3, top, width: 6, height, background: color.clay, opacity: p }} />;

const Pill = ({ x, y, icon, text, look }: { x: number; y: number; icon: string; text: string; look: "shared" | "own" }) => (
  <span style={{
    position: "absolute", left: x, top: y, height: PILL.h, boxSizing: "border-box", display: "flex", alignItems: "center", gap: 12, padding: "0 26px 2px 15px", borderRadius: PILL.h / 2, whiteSpace: "nowrap", font: `640 35px/60px ${font.ui}`, letterSpacing: "-0.012em",
    ...(look === "shared" ? { background: color.clay, color: "#fff" } : { color: color.ink, boxShadow: `inset 0 0 0 2.5px ${color.lineStrong}` }),
  }}><Icon name={icon} size={32} />{text}</span>
);

/** Four answers to one question. Each opens once to show what it takes; then the first opens again, because the film goes there. */
export const Pick = () => {
  const t = useT();
  const opened = ROUTES.map((_, i) => {
    const from = T.open[i]!, to = T.open[i + 1] ?? T.start;
    const once = ramp(t, from, from + 30, 0, 1, travel) - ramp(t, to, to + 30, 0, 1, travel);
    return i === 0 ? Math.max(once, ramp(t, T.start, T.start + 30, 0, 1, travel)) : once;
  });
  const start = ramp(t, T.start, T.start + 24);
  let y = TOP;
  const tops: number[] = [];
  return (
    <>
      <ChapterTitle id="pick" />
      <Say id="pick.routes" x={96} y={92} w={1728} from={T.say} to={T.leave + 10} />
      {ROUTES.map((r, i) => {
        const slim = SLIM[i]!, o = opened[i]!, h = slim + OPEN * o, top = y, first = i === 0;
        y += h + GAP;
        tops.push(y);
        const come = ramp(t, T.rows + i * 6, T.rows + i * 6 + 34), go = ramp(t, T.leave, T.leave + 16, 0, 1, travel);
        const seen = ramp(t, T.open[i]!, T.open[i]! + 26, 0, 1, settle);
        if (t < T.rows + i * 6) return null;
        return (
          <div key={r.client} style={{
            position: "absolute", left: 96 - 1900 * go, top: top + (1 - come) * 900, width: 1728, height: h, borderRadius: 18, overflow: "hidden", background: color.paper,
            boxShadow: first && start > 0 ? `0 0 0 ${2 + 2 * start}px ${color.clay}, 0 30px 60px -34px rgb(80 56 36 / 0.5)` : `0 0 0 1px ${color.line}, 0 ${26 * o}px ${60 * o}px -32px rgb(80 56 36 / 0.5)`,
          }}>
            <div style={{ position: "absolute", left: 44, top: 0, height: SLIM[0], display: "flex", alignItems: "center", gap: 18, whiteSpace: "nowrap", font: `620 48px/56px ${font.title}`, letterSpacing: "-0.024em", color: color.ink }}>
              {r.client}{r.where && <span style={{ font: `450 29px/40px ${font.ui}`, letterSpacing: 0, color: color.soft, paddingTop: 8 }}>{r.where}</span>}
            </div>
            {i > 0 && i < 3 && <Lane top={0} height={PILL.y + 4} p={seen} />}
            {i < 2 && <Lane top={PILL.y + PILL.h - 4} height={h} p={ramp(t, T.open[i + 1]!, T.open[i + 1]! + 26)} />}
            <div style={{ opacity: seen }}>
              {i < 3 ? <Pill x={WAY} y={PILL.y} icon="cloud" text="Cloudflare" look="shared" /> : <Pill x={WAY} y={PILL.y} icon="vm" text="Local MCP" look="own" />}
              <span style={{ position: "absolute", left: 1030, top: PILL.y, font: `560 33px/60px ${font.ui}`, letterSpacing: "-0.012em", color: color.ink, whiteSpace: "nowrap" }}>{i < 3 ? "Quick or Named, OAuth" : "Bearer token"}</span>
              {i === 1 && <Pill x={COLUMNS[1]!} y={PILL.y + PILL.h + 9} icon="add" text="or OpenAI Secure MCP Tunnel" look="own" />}
              {i === 3 && <Pill x={COLUMNS[1]!} y={PILL.y + PILL.h + 9} icon="add" text="or Cloudflare, with OAuth" look="own" />}
            </div>
            <div style={{ position: "absolute", right: 44, top: 0, height: SLIM[0], display: "flex", alignItems: "center", gap: 14, opacity: ramp(t, T.open[i]! + 14, T.open[i]! + 34), whiteSpace: "nowrap" }}>
              {first && start > 0
                ? <span style={{ display: "flex", alignItems: "center", gap: 12, height: 62, padding: "0 26px", borderRadius: 31, background: color.clayFill, color: "#fff", font: `640 33px/62px ${font.ui}`, opacity: start }}>Start here<Icon name="arrow-right" size={30} /></span>
                : <><Icon name="play-circle" size={34} color={color.soft} /><span style={{ font: `620 42px/56px ${font.title}`, color: color.ink }}>{clock(r.from)}</span></>}
            </div>
            {r.facts.map(([k, lines], c) => (
              <div key={k} style={{ position: "absolute", left: COLUMNS[c], top: slim - 4, opacity: Math.min(o * 1.4 - 0.4, first && t >= T.start ? 1 : ramp(t, T.open[i]! + 16 + c * 12, T.open[i]! + 40 + c * 12)), whiteSpace: "nowrap" }}>
                <div style={{ font: `600 27px/36px ${font.ui}`, color: color.soft }}>{k}</div>
                {lines.map((l) => <div key={l} style={{ font: `560 35px/46px ${font.ui}`, letterSpacing: "-0.012em", color: color.ink }}>{l}</div>)}
              </div>
            ))}
          </div>
        );
      })}
      {tops.slice(0, 2).map((bottom, i) => <Lane key={i} top={bottom - GAP - 1} height={GAP + 2} p={Math.min(ramp(t, T.open[i + 1]!, T.open[i + 1]! + 26), t >= T.leave ? 0 : 1)} />).map((lane, i) => <div key={i} style={{ position: "absolute", left: 96, top: 0 }}>{lane}</div>)}
      <Callout x={96 + WAY} y={TOP + 814} from={T.open[2]! + 20} to={T.leave}><span style={{ display: "flex", alignItems: "center", gap: 12, fontWeight: 540, color: color.soft }}><Icon name="globe" size={28} />Permanent address: Named, at {clock(chapter("cloudflare").from)}</span></Callout>
    </>
  );
};
