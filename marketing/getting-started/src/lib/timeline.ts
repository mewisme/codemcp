import data from "../timeline.json" with { type: "json" };

export const CHAPTERS = ["intro", "why", "trip", "activate", "pick", "claude", "decide", "build", "chatgpt", "cloudflare", "other", "bearer", "recover", "close"] as const;
export type ChapterId = (typeof CHAPTERS)[number];
export interface Chapter { id: ChapterId; title: string; from: number; to: number }
/** One instruction; `captions` replaces its caption text where the stage says more than title and note. */
export interface Beat { id: string; chapter: ChapterId; from: number; to: number; title: string; note: string | null; captions: string[] | null }

/** Frames are film frames of 1/60 s, in every render profile. */
export const timeline = data as unknown as { title: string; fps: number; frames: number; chapters: Chapter[]; beats: Beat[] };

export function beat(id: string): Beat {
  const b = timeline.beats.find((x) => x.id === id);
  if (!b) throw new Error(`no beat ${id}`);
  return b;
}

/** The film frame `seconds` after a beat starts; negative seconds count back from its end. */
export function at(id: string, seconds = 0): number {
  const b = beat(id);
  const f = Math.round(seconds < 0 ? b.to + seconds * timeline.fps : b.from + seconds * timeline.fps);
  if (f < b.from || f > b.to) throw new Error(`${seconds} s is outside beat ${id} (${(b.to - b.from) / timeline.fps} s)`);
  return f;
}

export function chapter(id: ChapterId): Chapter {
  const c = timeline.chapters.find((x) => x.id === id);
  if (!c) throw new Error(`no chapter ${id}`);
  return c;
}

/** m:ss of a film frame, for navigation shown on screen. */
export const clock = (frame: number): string => {
  const s = Math.floor(frame / timeline.fps);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/**
 * One audible event at a film frame.
 * click, key, toggle: the hand. open: a dialog or page appears. send: a chat message leaves. connect: a connection stands.
 * auth: a sign-in is confirmed. request: a decision is asked. allow, deny: the decision. edit: a change lands in a file.
 * success, error: an outcome. refresh: the page reloads. move: windows change place. turn: a chapter starts. tick: something small
 * arrives. join: the two halves of the mark meet. brand: the signature.
 */
export type SoundKind = "click" | "key" | "toggle" | "open" | "send" | "connect" | "auth" | "request" | "allow" | "deny" | "edit" | "success" | "error" | "refresh" | "move" | "turn" | "tick" | "join" | "brand";
export interface Sound { at: number; kind: SoundKind }
/** The part of a chapter that other tools read. */
export interface Plan { sounds: Sound[] }

/** Key taps for text typed from `from` to `to`. */
export const typing = (from: number, to: number): Sound[] =>
  Array.from({ length: Math.max(1, Math.floor((to - from) / 6)) }, (_, i) => ({ at: from + i * 6, kind: "key" as const }));
