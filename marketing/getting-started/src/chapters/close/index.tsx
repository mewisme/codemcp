import { AbsoluteFill } from "remotion";
import { useT } from "../../lib/clock";
import { color, font, ramp, travel } from "../../lib/design";
import { at, beat } from "../../lib/timeline";
import { Board, BOARD } from "../../surfaces/board";
import { Icon } from "../../ui/Icon";
import { Wordmark } from "../../ui/Mark";
import { MONOGRAM, WORDMARK } from "../../ui/monogram";
import { Signal, way } from "../../ui/Signal";
import { Say, Words } from "../../ui/Type";
import { Window } from "../../ui/Window";
import { AWAY, DRAWN, INSTALL, JOY, LINE, LOCKUP, SEND, TRACE } from "./plan";

const REQUEST = "Add a “My tasks” filter.";
const SCALE = 1.3, HIGH = 452, VIEW = { x: 180, y: 380, w: BOARD.w * SCALE, h: HIGH };

const NOTE = { x: 96, y: 184, w: 412, h: 96 };

/** The mark is drawn large in the middle, then takes its place in the wordmark. Both are widths of the whole wordmark file. */
const BIG = 1500, REST = 780, TOP = 212;
const GRID = WORDMARK.mark.scale / WORDMARK.w;
const big = { left: 960 - (WORDMARK.mark.at + 45) * (BIG / WORDMARK.w), top: 540 - (WORDMARK.mark.at + 45) * (BIG / WORDMARK.w) };
/** The outline starts at (24, 18) of the brand grid and runs to the right, as the signal arrives. */
const START = [big.left + WORDMARK.mark.at * (BIG / WORDMARK.w) + 24 * GRID * BIG, big.top + WORDMARK.mark.at * (BIG / WORDMARK.w) + 18 * GRID * BIG] as const;
/** Down from the request, behind the board, up to the start of the outline. */
const line = way([[302, 232], [302, 640], [600, 640], [600, START[1]], START], 110);

export const Close = () => {
  const t = useT();
  const from = at("end.board"), end = beat("end.line");
  const drawn = ramp(t, TRACE, DRAWN, 0, 1, travel), tail = ramp(t, AWAY, TRACE + 14, 0, 1, travel);
  const go = ramp(t, DRAWN + 6, LOCKUP - 4, 0, 1, travel), fill = ramp(t, DRAWN - 12, DRAWN + 2, 0, 1, (k) => k);
  const w = BIG * (REST / BIG) ** go, m = (BIG - w) / (BIG - REST);
  const left = big.left + (960 - REST / 2 - big.left) * m, top = big.top + (TOP - big.top) * m;
  const centred = { position: "absolute", left: 0, width: 1920, textAlign: "center" } as const;
  return (
    <AbsoluteFill>
      <Say id="end.board" x={96} y={92} w={1500} from={from - 4} to={AWAY + 8} />
      {t < AWAY && <Signal way={line} moves={[{ at: SEND, dur: 46, to: 0.9999 }]} />}
      {t >= AWAY && t < DRAWN + 4 && (
        <svg width={1920} height={1080} style={{ position: "absolute" }} fill="none" stroke={color.clay} strokeLinecap="round" strokeLinejoin="round">
          {tail < 1 && <path d={line.part(tail, 1)} strokeWidth={6} />}
          <g transform={`translate(${big.left + (WORDMARK.mark.at * BIG) / WORDMARK.w} ${big.top + (WORDMARK.mark.at * BIG) / WORDMARK.w}) scale(${GRID * BIG})`}>
            <path d={MONOGRAM} pathLength={1} strokeDasharray={`${drawn} 2`} strokeWidth={(6 * (1 - fill)) / (GRID * BIG)} />
            {/* A dash without length and with round caps is the pulse at the tip of the line. */}
            <path d={MONOGRAM} pathLength={1} strokeDasharray="0 2" strokeDashoffset={-drawn} strokeWidth={(22.8 * (1 - fill)) / (GRID * BIG)} />
          </g>
        </svg>
      )}
      {fill > 0 && <Wordmark w={w} name={ramp(t, LOCKUP - 28, LOCKUP + 8, 0, 1, travel)} style={{ position: "absolute", left, top, opacity: fill }} />}
      <Window path={[{ at: 0, box: { ...VIEW, y: 1130 } }, { at: from - 13, box: VIEW, dur: 46 }, { at: AWAY, box: { ...VIEW, y: 1130 }, dur: 34 }]}>
        {/* The board was read when it was built. Here it is recognised. */}
        {() => <div data-small style={{ width: BOARD.w, height: HIGH / SCALE, position: "relative", transform: `scale(${SCALE})`, transformOrigin: "0 0" }}><Board feature mine joy={JOY} /></div>}
      </Window>
      <Window radius={20} path={[{ at: 0, box: { ...NOTE, x: -460 } }, { at: from + 2, box: NOTE, dur: 36 }, { at: AWAY, box: { ...NOTE, x: -460 }, dur: 30 }]}>
        {() => <div style={{ padding: "26px 34px", font: `500 30px/44px ${font.ui}`, color: color.ink }}>{REQUEST}</div>}
      </Window>
      <Words text={end.title} from={LINE} step={4} style={{ ...centred, top: 510, font: `600 116px/128px ${font.title}`, letterSpacing: "-0.034em", color: color.ink }} />
      <div style={{ ...centred, top: 720, display: "flex", justifyContent: "center", alignItems: "center", gap: 18, opacity: ramp(t, INSTALL, INSTALL + 20) }}>
        <Icon name="extensions" size={44} color={color.clay} />
        <span style={{ font: `600 46px/60px ${font.ui}`, letterSpacing: "-0.014em", color: color.ink }}>{end.note}</span>
      </div>
      <div style={{ ...centred, top: 806, font: `450 30px/42px ${font.ui}`, color: color.soft, opacity: ramp(t, INSTALL + 10, INSTALL + 30) }}>Check your plan for MCP support. Provider limits and costs still apply.</div>
    </AbsoluteFill>
  );
};
