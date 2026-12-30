/** 140+ tool names rush into two: `search` and `execute`, then `execute` opens on a real Python cell. */
import { AbsoluteFill } from "remotion";
import { useSceneFrame } from "../../design/scene.tsx";
import { ease, lerp, springAt, tween, typed } from "../../design/motion.ts";
import { color, font, shadow } from "../../design/tokens.ts";
import { Thread } from "../../brand/Brand.tsx";
import { Backdrop, Code, Icon, ToolChip } from "../../ui/kit.tsx";
import { Reveal } from "../../ui/Type.tsx";
import { FILE } from "../../story.ts";
import { EXECUTE_AT, SEARCH_AT, Wall } from "./Wall.tsx";

const LAND = 170;
const OPEN = 282;
const TYPE = 312;
const CPS = 130;

const CELL = [
  'hits = await tool.search_text(query="idempotencyKey")',
  `src = await tool.read_file(path="${FILE}")`,
  "print(hits.text, src.text)",
] as const;

function Tile({ cx, w, h, born, children }: { cx: number; w: number; h: number; born: number; children: React.ReactNode }) {
  return (
    <div
      style={{
        position: "absolute",
        left: cx - w / 2,
        top: SEARCH_AT.y - h / 2,
        width: w,
        height: h,
        borderRadius: 32,
        background: `linear-gradient(180deg, ${color.elevated}, ${color.bg})`,
        boxShadow: `${shadow.window}, 0 0 ${60 + (1 - Math.min(1, born)) * 160}px rgba(217,119,87,${0.16 + Math.max(0, 1 - born) * 0.5})`,
        transform: `scale(${0.55 + born * 0.45})`,
        opacity: Math.min(1, born * 2),
        overflow: "hidden",
        fontFamily: font.sans,
      }}
    >
      {children}
    </div>
  );
}

function Title({ icon, name, note, style }: { icon: "search" | "play"; name: string; note: string; style?: React.CSSProperties }) {
  return (
    <div style={{ position: "absolute", inset: 0, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 24, ...style }}>
      <Icon name={icon} size={68} style={{ color: color.accent }} />
      <span style={{ fontFamily: font.mono, fontWeight: 700, fontSize: 92, letterSpacing: "-0.04em", color: color.text, lineHeight: 1 }}>{name}</span>
      <span style={{ fontSize: 28, fontWeight: 550, color: color.text2, whiteSpace: "nowrap" }}>{note}</span>
    </div>
  );
}

function Cell({ frame }: { frame: number }) {
  let start = TYPE;
  const lines = CELL.map((line, i) => {
    const at = start;
    start += Math.ceil((line.length * 60) / CPS);
    return { n: i + 1, text: typed(line, frame, at, CPS), opacity: frame < at ? 0 : 1 };
  });
  const done = start;
  return (
    <>
      <Code lines={lines} size={26} style={{ position: "absolute", left: 24, top: 144 }} />
      <div style={{ position: "absolute", left: 56, bottom: 44, display: "flex", gap: 18 }}>
        {["search_text", "read_file"].map((tool, i) => {
          const born = springAt(frame, done + 4 + i * 10, "pop");
          return <ToolChip key={tool} tool={tool} size={22} style={{ opacity: Math.min(1, born * 2), transform: `translateY(${(1 - born) * 22}px)` }} />;
        })}
      </div>
    </>
  );
}

export default function TwoTools() {
  const frame = useSceneFrame();
  const born = springAt(frame, LAND, "pop");
  const open = tween(frame, OPEN, 46, 0, 1, ease.swift);
  const searchX = lerp(SEARCH_AT.x, 340, open);
  const searchW = lerp(560, 380, open);
  const execX = lerp(EXECUTE_AT.x, 1180, open);
  const execW = lerp(560, 1150, open);
  const execH = lerp(400, 440, open);
  const threadIn = tween(frame, 196, 56, 0, 1, ease.swift);
  const threadOut = tween(frame, 420, 32, 0, 1, ease.exit);
  const threadEnd = lerp(lerp(0, execX - execW / 2, threadIn), 2000, threadOut);
  // A slow push keeps the hold alive.
  const push = 1 + tween(frame, LAND, 270, 0, 0.025, ease.soft);
  const ring = tween(frame, LAND, 34);
  return (
    <AbsoluteFill>
      <Backdrop frame={frame} />
      <Wall frame={frame} />
      <AbsoluteFill style={{ transform: `scale(${push})`, transformOrigin: "960px 620px" }}>
        {frame >= 196 && <Thread d={`M -20 ${SEARCH_AT.y} L ${Math.max(1, threadEnd)} ${SEARCH_AT.y}`} progress={0.999} width={4} head={threadEnd < 1930} />}
        {frame >= LAND && ring < 1 && [SEARCH_AT, EXECUTE_AT].map((at) => (
          <span key={at.x} style={{ position: "absolute", left: at.x - 300, top: at.y - 300, width: 600, height: 600, borderRadius: 600, border: `2px solid ${color.accent}`, transform: `scale(${0.4 + ring})`, opacity: (1 - ring) * 0.7 }} />
        ))}
        {frame >= LAND && (
          <>
            <Tile cx={searchX} w={searchW} h={400} born={born}>
              <Title icon="search" name="search" note="Find the right tool" />
            </Tile>
            <Tile cx={execX} w={execW} h={execH} born={springAt(frame, LAND + 4, "pop")}>
              <Title icon="play" name="execute" note="Call it, or run code" style={{ opacity: 1 - tween(frame, OPEN, 18), transform: `translateY(${-open * 40}px)` }} />
              {frame > OPEN && (
                <div style={{ opacity: tween(frame, OPEN + 8, 18) }}>
                  <div style={{ position: "absolute", left: 0, right: 0, top: 0, height: 92, display: "flex", alignItems: "center", gap: 18, padding: "0 44px", borderBottom: `1px solid ${color.line}`, background: color.surface1 }}>
                    <Icon name="play" size={30} style={{ color: color.accent }} />
                    <span style={{ fontFamily: font.mono, fontWeight: 700, fontSize: 40, color: color.text }}>execute</span>
                    <span style={{ marginLeft: "auto", fontFamily: font.mono, fontSize: 22, color: color.text3 }}>language: "py"</span>
                  </div>
                  <Cell frame={frame} />
                </div>
              )}
            </Tile>
          </>
        )}
      </AbsoluteFill>
      <div style={{ position: "absolute", left: 0, right: 0, top: 156 }}>
        <Reveal text="140+ tools. Your model sees two." frame={frame} start={194} stagger={5} size={96} accent={["two."]} />
      </div>
      <div style={{ position: "absolute", left: 0, right: 0, top: 920, textAlign: "center", fontFamily: font.sans, fontSize: 30, fontWeight: 550, color: color.text2 }}>
        <span style={{ position: "absolute", left: 0, right: 0, opacity: tween(frame, 238, 24) - tween(frame, 370, 14), transform: `translateY(${(1 - tween(frame, 238, 30)) * 18}px)` }}>Code mode, the default.</span>
        <span style={{ position: "absolute", left: 0, right: 0, opacity: tween(frame, 386, 22), transform: `translateY(${(1 - tween(frame, 386, 30)) * 18}px)` }}>Every nested call is still checked on its own.</span>
      </div>
    </AbsoluteFill>
  );
}
