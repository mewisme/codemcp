/** The film with an inspector: after every frame it posts the text problems it sees to scripts/text.ts. Not part of the film. */
import { useLayoutEffect } from "react";
import { Composition, continueRender, delayRender, registerRoot, useCurrentFrame, useVideoConfig } from "remotion";
import { Film } from "../src/Film";
import { fontsReady } from "../src/lib/fonts";
import { timeline } from "../src/lib/timeline";

interface Props { [key: string]: unknown; fps?: number; port?: number }
export interface Finding { kind: "clipped" | "outside its box" | "over the edge of the picture" | "small"; detail: string; text: string; where: string }

const MIN = 22, STAGE = { left: 0, top: 0, right: 1920, bottom: 1080 };
interface Box { left: number; top: number; right: number; bottom: number }
const px = (n: number) => Math.round(n * 10) / 10;

/** Scale and opacity of an element with everything around it. */
function inherited(el: Element): { scale: number; opacity: number } {
  let scale = 1, opacity = 1;
  for (let e: Element | null = el; e; e = e.parentElement) {
    const s = getComputedStyle(e);
    if (s.transform !== "none") { const m = new DOMMatrix(s.transform); scale *= Math.hypot(m.c, m.d); }
    if (s.scale !== "none") scale *= Number(s.scale.split(" ").at(-1));
    if (e instanceof SVGSVGElement && e.viewBox.baseVal?.width) scale *= e.getBoundingClientRect().width / e.viewBox.baseVal.width / scale;
    opacity *= Number(s.opacity);
  }
  return { scale: scale * (Number((el as HTMLElement).currentCSSZoom) || 1), opacity };
}

function nameOf(el: Element): string {
  const anchor = el.closest<HTMLElement>("[data-a]")?.dataset.a, shot = el.closest<HTMLElement>("[data-ui]")?.dataset.ui;
  return [shot === undefined ? "stage" : `shot ${shot}`, anchor && `data-a ${anchor}`].filter(Boolean).join(", ");
}

function inspect(): Finding[] {
  const found: Finding[] = [];
  const marks = [...document.querySelectorAll("[data-mark]")].map((m) => m.getBoundingClientRect());
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent!.trim(), el = node.parentElement;
    if (!el || !/[\p{L}\p{N}]/u.test(text) || el.closest("script, style")) continue;
    const style = getComputedStyle(el);
    if (style.visibility !== "visible") continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    const r = range.getBoundingClientRect();
    if (!r.width || r.right <= STAGE.left || r.left >= STAGE.right || r.bottom <= STAGE.top || r.top >= STAGE.bottom) continue;
    const { scale, opacity } = inherited(el);
    // Text that arrives or leaves is looked at while it stands.
    if (opacity < 0.6) continue;
    const add = (kind: Finding["kind"], detail: string) => found.push({ kind, detail, text: text.slice(0, 60), where: nameOf(el) });
    const ui = el.closest("[data-ui]");
    // Line boxes are taller than the letters, so a little may be cut above and below without harm.
    const slack = 2 * scale, tall = Number.parseFloat(style.fontSize) * scale * 0.25 + 1;
    const beyond = (b: Box, x = true, y = true) => {
      const side = x ? Math.max(b.left - r.left, r.right - b.right) : 0, end = y ? Math.max(b.top - r.top, r.bottom - b.bottom) : 0;
      return side > slack ? `${px(side)} px at the side` : end > tall ? `${px(end)} px above or below` : undefined;
    };

    const cropped = el.closest("[data-crop]") !== null;
    let gone = false, problem = false, boxed = false, out: string | undefined;
    for (let e: Element | null = el; e && e !== document.body && !gone && !problem; e = e.parentElement) {
      // The camera of a Screen cuts its interface on purpose.
      if (ui && !ui.contains(e)) break;
      const s = getComputedStyle(e), b = e.getBoundingClientRect();
      if (e.hasAttribute("data-crop")) break;
      const cutsX = s.overflowX !== "visible", cutsY = s.overflowY !== "visible";
      if (cutsX || cutsY) {
        gone = (cutsX && (r.right <= b.left || r.left >= b.right)) || (cutsY && (r.bottom <= b.top || r.top >= b.bottom));
        const cut = beyond(b, cutsX, cutsY);
        if (!gone && cut) {
          // Cut on purpose: what lies further out does not see the rest of it.
          if (cropped) { out = undefined; break; }
          add("clipped", cut);
          problem = true;
        }
      } else if (!boxed && e instanceof HTMLElement && s.display !== "inline" && (s.borderTopWidth !== "0px" || !/^rgba\(.*, 0\)$|^transparent$/.test(s.backgroundColor))) {
        boxed = true;
        out = beyond(b);
      }
      // What is placed freely, a menu or a label, may leave the box around it.
      if (s.position === "absolute" || s.position === "fixed") boxed = true;
    }
    if (gone) continue;
    if (out && !problem) { add("outside its box", out); problem = true; }
    if (!ui && !problem) { const cut = beyond(STAGE); if (cut && !cropped) add("over the edge of the picture", cut); }

    const size = Number.parseFloat(style.fontSize) * scale;
    const shown = !ui || marks.some((m) => r.left >= m.left - 2 && r.right <= m.right + 2 && r.top >= m.top - 2 && r.bottom <= m.bottom + 2);
    if (shown && size < MIN - 0.5 && !el.closest("[data-small]")) add("small", `${px(size)} px`);
  }
  return found;
}

const Probe = ({ fps, port }: Props) => {
  const frame = useCurrentFrame(), config = useVideoConfig();
  useLayoutEffect(() => {
    const handle = delayRender(`inspect frame ${frame}`);
    let live = true;
    const look = async () => {
      await fontsReady;
      // The scenes hold the render until they have measured themselves; ours must be the only hold left, twice in a row.
      for (let calm = 0; calm < 2;) {
        await new Promise((next) => { requestAnimationFrame(next); });
        calm = (window as unknown as { remotion_delayRenderHandles: number[] }).remotion_delayRenderHandles.length <= 1 ? calm + 1 : 0;
      }
      if (live) await fetch(`http://127.0.0.1:${port}/`, { method: "POST", body: JSON.stringify({ frame: Math.round((frame * timeline.fps) / config.fps), found: inspect() }) });
    };
    void look().finally(() => { continueRender(handle); });
    return () => { live = false; };
  }, [frame, config.fps, port, fps]);
  return <Film silent />;
};

registerRoot(() => (
  <Composition id="text" component={Probe} width={1920} height={1080} fps={1} durationInFrames={1} defaultProps={{} as Props}
    calculateMetadata={({ props }: { props: Props }) => ({ fps: props.fps ?? 1, durationInFrames: Math.ceil((timeline.frames / timeline.fps) * (props.fps ?? 1)) })} />
));
