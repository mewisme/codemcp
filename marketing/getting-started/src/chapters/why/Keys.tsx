import { color, font, ramp } from "../../lib/design";
import { useT } from "../../lib/clock";

/** 0 to 1 and back around each press. */
const held = (t: number, presses: readonly number[]): number => presses.reduce((v, p) => Math.max(v, Math.min(ramp(t, p - 6, p, 0, 1, (x) => x), 1 - ramp(t, p + 3, p + 12))), 0);

/** A key whose letter wears off with every press. */
const Key = ({ label, w, presses }: { label: string; w: number; presses: readonly number[] }) => {
  const t = useT();
  const down = held(t, presses), worn = presses.reduce((n, p) => n + ramp(t, p, p + 10), 0) / presses.length;
  return (
    <div style={{ position: "relative", width: w, height: 146 }}>
      <div style={{ position: "absolute", left: 0, right: 0, top: 16, height: 130, borderRadius: 24, background: "#C9BEAC", boxShadow: "0 24px 34px -14px rgb(80 56 36 / 0.5)" }} />
      <div style={{ position: "absolute", left: 0, right: 0, top: 13 * down, height: 128, borderRadius: 24, background: "linear-gradient(180deg, #FFFFFF, #F4EFE5)", boxShadow: `inset 0 0 0 ${1 + 3 * down}px ${down > 0.4 ? color.clay : "rgb(36 31 27 / 0.14)"}`, display: "grid", placeItems: "center" }}>
        <div style={{ position: "absolute", inset: "16px 14px 20px", borderRadius: 40, background: "radial-gradient(closest-side, rgb(228 221 210 / 0.95), transparent)", opacity: worn }} />
        <span style={{ position: "relative", font: `650 46px/56px ${font.ui}`, color: color.ink, opacity: 1 - 0.86 * worn }}>{label}</span>
      </div>
    </div>
  );
};

/** The keys of "Keep the keys": copy and paste, by hand. */
export const Keys = ({ copies, pastes }: { copies: number[]; pastes: number[] }) => (
  <div style={{ display: "flex", gap: 12 }}>
    <Key label="Ctrl" w={150} presses={[...copies, ...pastes].sort((a, b) => a - b)} /><Key label="C" w={111} presses={copies} /><Key label="V" w={111} presses={pastes} />
  </div>
);
