// What the viewer page knows: the latest state the host sent, and the latest frame. Nothing is persisted: a reloaded page starts
// empty and asks for a fresh stream. A frame is held only until the next one replaces it.
import type { ViewerHostMessage, ViewerState } from "@/ui/browser-viewer";

type Frame = Extract<ViewerHostMessage, { type: "frame" }>;

let state: ViewerState | undefined;
let frame: Frame | undefined;
const stateListeners = new Set<() => void>();
const frameListeners = new Set<(f: Frame) => void>();

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** A message from the host; anything that is not one of the two shapes is ignored. */
export function receive(raw: unknown): void {
  if (!isObject(raw)) return;
  if (raw["type"] === "state" && isObject(raw["state"])) {
    state = raw["state"] as unknown as ViewerState;
    // A frame belongs to a stream: when the stream is not running the last picture is stale.
    if (state.phase !== "streaming") frame = undefined;
    for (const l of [...stateListeners]) l();
    return;
  }
  if (raw["type"] === "frame" && typeof raw["seq"] === "number" && typeof raw["width"] === "number" && typeof raw["height"] === "number" && typeof raw["data"] === "string") {
    frame = raw as unknown as Frame;
    for (const l of [...frameListeners]) l(frame);
  }
}

export const subscribeState = (fn: () => void): (() => void) => { stateListeners.add(fn); return () => { stateListeners.delete(fn); }; };
export const getState = (): ViewerState | undefined => state;
export const onFrame = (fn: (f: Frame) => void): (() => void) => { frameListeners.add(fn); return () => { frameListeners.delete(fn); }; };
export const lastFrame = (): Frame | undefined => frame;
