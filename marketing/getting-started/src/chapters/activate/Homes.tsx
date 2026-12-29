import type { ReactNode } from "react";
import { useT } from "../../lib/clock";
import { color, font, ramp, travel } from "../../lib/design";
import { Mark } from "../../ui/Mark";
import { T } from "./plan";

const line = { fill: color.paper, stroke: color.ink, strokeWidth: 5, strokeLinejoin: "round", strokeLinecap: "round" } as const;
const thin = { ...line, fill: "none", strokeWidth: 4, stroke: color.lineStrong } as const;

/** Where a project can live. CodeMCP is drawn inside, because it runs there. Every drawing is 360 x 280 with room for the mark at `mark`. */
const HOMES: { name: string; mark: [number, number]; drawing: ReactNode }[] = [
  { name: "Local", mark: [180, 104], drawing: <><rect {...line} x="50" y="20" width="260" height="170" rx="14" /><path {...line} d="M20 236 H340 L322 254 H38 Z" /><path {...line} d="M150 192 V234 M210 192 V234" /></> },
  { name: "WSL", mark: [204, 148], drawing: <><rect {...line} x="20" y="14" width="290" height="190" rx="14" /><path {...thin} d="M42 38 H92 M42 62 H72" /><rect {...line} x="70" y="66" width="268" height="190" rx="14" /><path {...thin} d="M92 90 H142 M92 230 H190" /></> },
  { name: "SSH", mark: [180, 137], drawing: <>{[[14, 58], [82, 110], [202, 58]].map(([y, high]) => <g key={y}><rect {...line} x="40" y={y} width="280" height={high} rx="12" /><path {...thin} d={`M62 ${y! + high! / 2} H92`} /><circle cx="294" cy={y! + high! / 2} r="6" fill={color.green} /></g>)}</> },
  { name: "Dev Container", mark: [180, 142], drawing: <><path {...line} d="M22 74 L62 30 H298 L338 74 V244 H22 Z" /><path {...line} d="M22 74 H338" /><path {...thin} d="M52 96 V222 M82 96 V222 M112 96 V222 M248 96 V222 M278 96 V222 M308 96 V222" /></> },
];

/** Four homes for a project. Each has its own CodeMCP: the mark never jumps from one to the other. */
export const Homes = () => {
  const t = useT();
  return HOMES.map(({ name, mark, drawing }, i) => {
    const from = T.homes[i]!;
    const p = ramp(t, from, from + 30), out = ramp(t, T.leave + i * 2, T.leave + i * 2 + 14, 0, 1, travel);
    if (t < from || out === 1) return null;
    const seated = ramp(t, from + 14, from + 36);
    return (
      <div key={name} style={{ position: "absolute", left: 96 + i * 444, top: 420 + (1 - p) * 130 + out * 720, width: 396, textAlign: "center", opacity: p }}>
        <svg width={396} height={308} viewBox="0 0 360 280" style={{ overflow: "visible" }}>{drawing}</svg>
        <div style={{ position: "absolute", left: mark[0] * 1.1 - 62, top: mark[1] * 1.1 - 62, transform: `scale(${seated})` }}><Mark size={124} /></div>
        <div style={{ marginTop: 26, font: `600 38px/46px ${font.title}`, letterSpacing: "-0.015em", color: color.ink }}>{name}</div>
      </div>
    );
  });
};
