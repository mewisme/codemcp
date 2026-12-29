import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { cancelRender, continueRender, delayRender } from "remotion";
import { color, font, PACE, ramp, settle, span, travel, type Tone } from "../lib/design";
import { Freeze, useT } from "../lib/clock";
import { fontsReady } from "../lib/fonts";
import { TouchContext } from "./pointer";

export type Rect = [x: number, y: number, w: number, h: number];
/** The name of an element that carries `data-a`, or a rectangle in the interface's own pixels. */
export type Target = string | Rect;
/**
 * A live interface from film frame `at` on. Keep one shot while a page only changes state: the interface reads `useT()` itself.
 * A new shot dissolves in; `view` is the framing it opens with, otherwise the camera stays where it was.
 */
export interface Shot { key: string; at: number; ui: ReactNode; view?: { to: Target | "full"; pad?: number; max?: number } }
/** A camera move that starts at `at`. `pad` is the margin around the target in interface pixels, `max` the largest scale. */
export interface CameraMove { at: number; to: Target | "full"; pad?: number; dur?: number; max?: number }
/** An outline around an element with an optional label beside it. `spot` darkens the rest. */
export interface Mark { at: number; until: number; to: Target; label?: string; side?: "top" | "bottom" | "left" | "right"; tone?: Tone; spot?: boolean; pad?: number }
/** The cursor rests on the target from `at` and presses at `click`, at least 20 frames later. `gone` hides it. */
export interface CursorMove { at: number; to: Target; click?: number; gone?: number; dur?: number }

interface View { cx: number; cy: number; z: number }
type Measured = Map<string, Map<string, Rect>>;

const known = new Map<string, Measured>();
const indexAt = (shots: Shot[], t: number): number => Math.max(0, shots.findLastIndex((s) => s.at <= t));
const spot = (index: number, t: number): string => `${index}@${Math.round(t)}`;

/** Every moment at which some element must be found: its place is read from the live interface at that moment. */
function momentsOf(shots: Shot[], camera: CameraMove[], marks: Mark[], cursor: CursorMove[]): { index: number; t: number }[] {
  const all = new Map<string, { index: number; t: number }>();
  const add = (t: number, index = indexAt(shots, t)) => all.set(spot(index, t), { index, t: Math.round(t) });
  shots.forEach((s, i) => s.view && typeof s.view.to === "string" && s.view.to !== "full" && add(s.at, i));
  for (const m of camera) if (typeof m.to === "string" && m.to !== "full") add(cameraMoment(m));
  for (const m of marks) if (typeof m.to === "string") add(m.at + 12);
  for (const m of cursor) if (typeof m.to === "string") add(cursorMoment(m));
  return [...all.values()];
}
const cameraMoment = (m: CameraMove): number => m.at + (m.dur ?? PACE.camera);
const cursorMoment = (m: CursorMove): number => (m.click !== undefined ? m.click - 1 : m.at);

/** Live interfaces seen through one camera, with marks and a cursor. `name` must be unique in the film; `size` is the interface's own size. */
export const Screen = ({ name, w, h, size = [1280, 760], shots, camera = [], marks = [], cursor = [], fade = 9, back = color.dark }: {
  name: string; w: number; h: number; size?: [number, number]; shots: Shot[]; camera?: CameraMove[]; marks?: Mark[]; cursor?: CursorMove[]; fade?: number; back?: string;
}) => {
  const t = useT();
  const [measured, setMeasured] = useState<Measured | undefined>(() => known.get(name));
  const [handle] = useState(() => (measured ? undefined : delayRender(`measure ${name}`)));
  const probe = useRef<HTMLDivElement>(null);
  const moments = measured ? [] : momentsOf(shots, camera, marks, cursor);

  useLayoutEffect(() => {
    if (measured || handle === undefined) return;
    void fontsReady.then(() => {
      const found: Measured = new Map();
      for (const root of probe.current?.children ?? []) {
        const base = root.getBoundingClientRect();
        const k = base.width / size[0];
        const rects = new Map<string, Rect>();
        for (const el of root.querySelectorAll<HTMLElement>("[data-a]")) {
          const r = el.getBoundingClientRect();
          rects.set(el.dataset.a!, [(r.left - base.left) / k, (r.top - base.top) / k, r.width / k, r.height / k]);
        }
        found.set((root as HTMLElement).dataset.moment!, rects);
      }
      known.set(name, found);
      setMeasured(found);
      continueRender(handle);
    }).catch((e: unknown) => cancelRender(e));
  }, [measured, handle, name, size]);

  if (!measured) {
    return (
      <div ref={probe} style={{ position: "absolute", left: 0, top: 0, visibility: "hidden" }}>
        {moments.map((m) => (
          <div key={spot(m.index, m.t)} data-moment={spot(m.index, m.t)} style={{ position: "absolute", left: 0, top: 0, width: size[0], height: size[1], overflow: "hidden" }}>
            <Freeze t={m.t}>{shots[m.index]!.ui}</Freeze>
          </div>
        ))}
      </div>
    );
  }

  const rect = (to: Target, at: number, i = indexAt(shots, at)): Rect => {
    if (typeof to !== "string") return to;
    const r = measured.get(spot(i, at))?.get(to);
    if (!r) throw new Error(`${name}: "${shots[i]!.key}" shows no "${to}" at film frame ${Math.round(at)}; it has ${[...(measured.get(spot(i, at))?.keys() ?? [])].join(", ")}`);
    return r;
  };
  const aim = (to: Target | "full", at: number, pad = 40, max = 2.6, i?: number): View => {
    const cover = Math.max(w / size[0], h / size[1]);
    if (to === "full") return { cx: size[0] / 2, cy: size[1] / 2, z: cover };
    const [x, y, rw, rh] = rect(to, at, i);
    const z = Math.min(Math.max(cover, Math.min(w / (rw + 2 * pad), h / (rh + 2 * pad))), Math.max(cover, max));
    const hold = (c: number, side: number, view: number) => Math.min(Math.max(c, view / z / 2), side - view / z / 2);
    return { z, cx: hold(x + rw / 2, size[0], w), cy: hold(y + rh / 2, size[1], h) };
  };
  /** A replaced shot follows only its own moves, so it leaves where it was; a shot with a `view` opens there. */
  const viewOf = (index: number): View => {
    const until = shots[index + 1]?.at ?? 1e9;
    const opened = shots.findLastIndex((s, i) => i <= index && s.view !== undefined);
    const o = shots[opened];
    let v = o ? aim(o.view!.to, o.at, o.view!.pad, o.view!.max, opened) : aim("full", 0);
    for (const m of camera) {
      if (m.at >= until || (o && m.at < o.at) || t < m.at) continue;
      const b = aim(m.to, cameraMoment(m), m.pad, m.max);
      const p = ramp(t, m.at, m.at + (m.dur ?? PACE.camera), 0, 1, travel);
      v = { cx: v.cx + (b.cx - v.cx) * p, cy: v.cy + (b.cy - v.cy) * p, z: Math.exp(Math.log(v.z) + (Math.log(b.z) - Math.log(v.z)) * p) };
    }
    return v;
  };

  const index = indexAt(shots, t);
  const v = viewOf(index);
  const place = ([x, y, rw, rh]: Rect) => ({ x: (x - v.cx) * v.z + w / 2, y: (y - v.cy) * v.z + h / 2, w: rw * v.z, h: rh * v.z });

  // The cursor: an easy arc to each target, then stillness before the click.
  let cur: { x: number; y: number; o: number; since: number } | undefined;
  let over: string | undefined;
  for (const [i, m] of cursor.entries()) {
    const dur = m.dur ?? PACE.pointer;
    if (t < m.at - dur) break;
    const r = place(rect(m.to, cursorMoment(m)));
    const fresh = !cur || (cursor[i - 1]?.gone ?? 1e9) < m.at - dur;
    const from = fresh ? { x: r.x + r.w / 2 + 170, y: r.y + r.h + 150 } : cur!;
    const to = { x: r.x + Math.min(r.w * 0.66, r.w - 6, 210), y: r.y + Math.min(r.h * 0.72, r.h - 3) };
    const p = ramp(t, m.at - dur, m.at, 0, 1, travel);
    const bow = Math.sin(Math.PI * p) * 0.07;
    const o = Math.min(fresh ? ramp(t, m.at - dur, m.at - dur + 9) : cur!.o, 1 - ramp(t, m.gone ?? 1e9, (m.gone ?? 1e9) + 9));
    cur = { x: from.x + (to.x - from.x) * p + (to.y - from.y) * bow, y: from.y + (to.y - from.y) * p - (to.x - from.x) * bow, o, since: m.click === undefined ? -1e3 : t - m.click };
    over = typeof m.to === "string" && t > m.at - 7 && o > 0.3 ? m.to : undefined;
  }
  const press = cur && cur.since > -5 && cur.since < 9 ? 1 - Math.abs(ramp(cur.since, -5, 9, -1, 1, (x) => x)) : 0;

  return (
    <div style={{ position: "absolute", inset: 0, width: w, height: h, overflow: "hidden", background: back }}>
      <TouchContext.Provider value={{ over, down: press > 0.25 }}>
        {[index - 1, index].map((i) => {
          const s = shots[i];
          if (!s || (i < index && t > shots[index]!.at + fade)) return null;
          const q = i === index ? v : viewOf(i);
          return (
            <div key={`${i}`} data-ui={s.key} style={{
              position: "absolute", left: 0, top: 0, width: size[0], height: size[1], transformOrigin: "0 0", opacity: i === index && i > 0 ? ramp(t, s.at, s.at + fade, 0, 1, (x) => x) : 1,
              transform: `translate(${w / 2 - q.cx * q.z}px, ${h / 2 - q.cy * q.z}px) scale(${q.z})`,
            }}>{s.ui}</div>
          );
        })}
      </TouchContext.Provider>
      {marks.filter((m) => t >= m.at && t < m.until).map((m) => {
        const r = place(rect(m.to, m.at + 12));
        const grow = (m.pad ?? 7) + (1 - ramp(t, m.at, m.at + 18)) * 12;
        const box = { left: r.x - grow, top: r.y - grow, width: r.w + 2 * grow, height: r.h + 2 * grow };
        const tone = color[m.tone ?? "clay"];
        const label = {
          bottom: { left: box.left, top: box.top + box.height + 14 }, top: { left: box.left, bottom: h - box.top + 14 },
          right: { left: box.left + box.width + 18, top: box.top + box.height / 2 - 26 }, left: { right: w - box.left + 18, top: box.top + box.height / 2 - 26 },
        }[m.side ?? "bottom"];
        return (
          <div key={`${m.at}-${String(m.to)}`} style={{ position: "absolute", inset: 0, opacity: span(t, m.at, m.until) }}>
            <div data-mark={typeof m.to === "string" ? m.to : ""} style={{ position: "absolute", ...box, borderRadius: 11, border: `3px solid ${tone}`, boxShadow: m.spot ? "0 0 0 4000px rgb(18 17 16 / 0.42)" : undefined }} />
            {m.label && <div style={{ position: "absolute", ...label, padding: "8px 17px 10px", borderRadius: 9, background: m.tone === "ink" ? color.ink : m.tone === undefined ? color.clayFill : tone, color: "#fff", font: `600 28px/34px ${font.ui}`, whiteSpace: "nowrap" }}>{m.label}</div>}
          </div>
        );
      })}
      {cur && cur.o > 0 && (
        <div style={{ position: "absolute", left: cur.x, top: cur.y, opacity: cur.o }}>
          {cur.since >= -8 && cur.since < 10 && <div style={{ position: "absolute", left: -30, top: -30, width: 60, height: 60, borderRadius: 30, border: `3px solid ${color.clay}`, transform: `scale(${ramp(cur.since, -8, 10, 0.3, 1.1, settle)})`, opacity: 1 - ramp(cur.since, 0, 10) }} />}
          <Pointer scale={1 - 0.13 * press} />
        </div>
      )}
    </div>
  );
};

export const Pointer = ({ scale = 1 }: { scale?: number }) => (
  <svg width={38} height={46} viewBox="0 0 19 23" style={{ position: "absolute", left: -3, top: -2, transform: `scale(${scale})`, transformOrigin: "3px 2px", filter: "drop-shadow(0 2px 4px rgb(0 0 0 / 0.35))" }}>
    <path d="M1.5 1.2 L1.5 17.2 L5.7 13.4 L8.5 20.2 L11.7 18.9 L8.9 12.2 L14.6 11.9 Z" fill="#fff" stroke={color.ink} strokeWidth="1.3" strokeLinejoin="round" />
  </svg>
);
