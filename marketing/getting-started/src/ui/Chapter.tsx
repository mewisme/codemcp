import { color, font, ramp, travel } from "../lib/design";
import { useT } from "../lib/clock";
import { chapter, type ChapterId } from "../lib/timeline";
import { Words } from "./Type";

const LARGE = 96, SMALL = 30;

/**
 * The name of a chapter: large on an empty stage for `hold` frames, then it becomes the breadcrumb at the top left, where it stays.
 * The stage belongs to the scene from `chapter.from + hold` on.
 */
export const ChapterTitle = ({ id, hold = 72, dark }: { id: ChapterId; hold?: number; dark?: boolean }) => {
  const t = useT();
  const c = chapter(id);
  const p = ramp(t, c.from + hold - 18, c.from + hold + 20, 0, 1, travel);
  const size = LARGE + (SMALL - LARGE) * p;
  return (
    <div style={{ position: "absolute", left: 160 + (96 - 160) * p, top: 470 + (40 - 470) * p, display: "flex", alignItems: "center", gap: size * 0.36, opacity: 1 - ramp(t, c.to - 12, c.to) }}>
      <div style={{ width: size * 0.13, height: size * 0.8, borderRadius: size, background: color.clay, transform: `scaleY(${ramp(t, c.from - 1, c.from + 14)})` }} />
      <Words text={c.title} from={c.from} step={2.5} style={{ font: `600 ${size}px/${size * 1.1}px ${font.title}`, letterSpacing: "-0.028em", whiteSpace: "nowrap", color: dark ? "#ECEBE6" : p > 0.5 ? color.soft : color.ink }} />
    </div>
  );
};
