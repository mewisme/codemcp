import { color, font, ramp, span } from "../../lib/design";
import { useT } from "../../lib/clock";
import { Icon } from "../../ui/Icon";
import { T } from "./plan";

const ROWS = [{ say: "Looks" }, { say: "Changes files" }, { say: "Runs commands", risk: true }, { say: "Uses the web" }, { say: "Grants everything", risk: true }];

/** Beside each permission what it means, in two words. At the end only Read stays. Drawn in the pixels of the consent page. */
export const Meanings = ({ x = 757, y = 358 }: { x?: number; y?: number }) => {
  const t = useT(), S = T.scope;
  const only = ramp(t, S.only, S.only + 18), out = 1 - ramp(t, S.approve, S.approve + 10);
  return (
    <>
      <div data-a="grant-area" style={{ position: "absolute", left: 36, width: 912, height: 443, bottom: 0, pointerEvents: "none" }} />
      <div style={{ position: "absolute", left: 540, top: y - 110, height: 27, padding: "0 11px", borderRadius: 7, display: "flex", alignItems: "center", gap: 7, background: color.ink, color: "#fff", opacity: span(t, S.redirect + 6, S.words[0]!), font: `600 14.5px/21px ${font.ui}` }}><Icon name="arrow-left" size={15} />Leads back to Claude</div>
      {t >= S.words[0]! && ROWS.map((r, i) => {
        const p = ramp(t, S.words[i]!, S.words[i]! + 20), kept = i === 0 && only > 0.5;
        return (
          <div key={r.say} style={{ position: "absolute", left: x + (1 - p) * 12, top: y + i * 33 + 3, height: 27, boxSizing: "border-box", padding: "0 9px", borderRadius: 7, display: "flex", alignItems: "center", gap: 7, whiteSpace: "nowrap", opacity: Math.min(p, out) * (i ? 1 - 0.75 * only : 1), background: kept ? color.green : color.ink, color: "#fff", font: `600 14.5px/21px ${font.ui}` }}>
            {kept && <Icon name="check" size={16} color="#fff" />}{r.risk && <Icon name="warning" size={15} color="#F2B49C" />}{kept ? "Keep only Read" : r.say}
          </div>
        );
      })}
    </>
  );
};
