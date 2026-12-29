import { color, font, ramp, span } from "../../lib/design";
import { useT } from "../../lib/clock";
import { beat, chapter, clock } from "../../lib/timeline";
import { Icon } from "../../ui/Icon";
import { Say } from "../../ui/Type";
import { T } from "./plan";

/** `small`: not a way to connect. */
const WAYS: { icon: string; name: string; at: Parameters<typeof chapter>[0]; small?: boolean }[] = [
  { icon: "comment-discussion", name: "ChatGPT", at: "chatgpt" }, { icon: "globe", name: "A permanent address", at: "cloudflare" },
  { icon: "plug", name: "Other MCP clients", at: "other" }, { icon: "chip", name: "Local LLM", at: "bearer" },
  { icon: "debug-disconnect", name: "Disconnect", at: "recover", small: true },
];

/** The feature works. What else there is, and when it comes. */
export const Explore = () => {
  const t = useT(), { from, to } = beat("bld.explore");
  if (t < from) return null;
  return (
    <>
      <Say id="bld.explore" x={96} y={92} w={1728} from={from} noteFrom={from + 12} />
      <div style={{ opacity: span(t, from, to, 14) }}>
        {WAYS.map((w, i) => {
          const p = ramp(t, T.ways[i]!, T.ways[i]! + 26);
          return (
            <div key={w.name} style={{ position: "absolute", left: 96, top: 300 + i * 154, width: 1728, height: w.small ? 104 : 154, borderTop: `2px solid ${color.lineStrong}`, display: "grid", gridTemplateColumns: "140px 1fr auto", alignItems: "center", opacity: p, transform: `translateY(${(1 - p) * 22}px)`, color: color.ink, font: `620 ${w.small ? "44px/56px" : "72px/86px"} ${font.ui}`, letterSpacing: "-0.018em" }}>
              <Icon name={w.icon} size={w.small ? 46 : 72} color={color.clay} />{w.name}<span style={{ font: `600 ${w.small ? "42px/54px" : "66px/78px"} ${font.mono}`, color: color.clayFill }}>{clock(chapter(w.at).from)}</span>
            </div>
          );
        })}
      </div>
    </>
  );
};
