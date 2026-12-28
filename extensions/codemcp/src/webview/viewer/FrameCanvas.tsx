import { useEffect, useRef, useState } from "react";
import { t } from "@/lib/i18n";
import { cn } from "cn";
import type { PageInput } from "@/ui/browser-viewer";
import { HeldInput } from "./held-input";
import { lastFrame, onFrame } from "./viewer-state";
import { send } from "./viewer-bridge";

/** Draws the frames of the stream and, while the person controls, carries their pointer and keyboard to the host in frame pixels. */
export function FrameCanvas({ controlling }: { controlling: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [held] = useState(() => new HeldInput());

  useEffect(() => { if (!controlling) held.clear(); }, [controlling, held]);

  useEffect(() => {
    const draw = (f: { seq: number; data: string }): void => {
      const img = new Image();
      // The host sends the next frame only after this acknowledgement, so it is sent whether the picture decoded or not.
      const done = (): void => { send({ type: "ack", seq: f.seq }); };
      img.onload = () => {
        const c = canvas.current;
        if (c) {
          if (c.width !== img.naturalWidth || c.height !== img.naturalHeight) { c.width = img.naturalWidth; c.height = img.naturalHeight; }
          c.getContext("2d")?.drawImage(img, 0, 0);
        }
        done();
      };
      img.onerror = done;
      img.src = `data:image/jpeg;base64,${f.data}`;
    };
    const first = lastFrame();
    if (first) draw(first);
    return onFrame(draw);
  }, []);

  /** A point of the pointer in frame pixels (the canvas is scaled by CSS), with the modifier keys held there. */
  const point = (e: { clientX: number; clientY: number; altKey: boolean; ctrlKey: boolean; shiftKey: boolean; metaKey: boolean }): { x: number; y: number; modifiers?: number } | undefined => {
    const c = canvas.current;
    if (!c) return undefined;
    const r = c.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return undefined;
    const modifiers = (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.shiftKey ? 4 : 0) | (e.metaKey ? 8 : 0);
    return { x: Math.round(((e.clientX - r.left) * c.width) / r.width), y: Math.round(((e.clientY - r.top) * c.height) / r.height), ...(modifiers !== 0 ? { modifiers } : {}) };
  };
  const emit = (inputs: PageInput[]): void => { for (const input of inputs) send({ type: "input", input }); };
  const keyOf = (e: { key: string; code: string; keyCode: number }) => ({ key: e.key.slice(0, 32), code: e.code.slice(0, 32), keyCode: e.keyCode });

  return (
    <canvas
      ref={canvas}
      role="img"
      aria-label={t("web.viewer.live_picture_of_the_browser_page")}
      tabIndex={controlling ? 0 : -1}
      className={cn("block max-h-full max-w-full rounded-md border bg-muted object-contain", controlling ? "cursor-crosshair border-ring" : "cursor-default")}
      onPointerMove={(e) => { if (!controlling) return; const p = point(e); if (p) emit(held.move(p, e.buttons)); }}
      onPointerDown={(e) => { if (!controlling) return; const p = point(e); if (p) { e.currentTarget.focus(); e.currentTarget.setPointerCapture(e.pointerId); emit(held.pointer(p, e.buttons)); } }}
      onPointerUp={(e) => { if (!controlling) return; const p = point(e); if (p) emit(held.pointer(p, e.buttons)); }}
      onPointerCancel={() => { if (controlling) emit(held.cancelPointer()); }}
      onBlur={() => { if (controlling) emit(held.releaseKeys()); }}
      onWheel={(e) => { if (!controlling) return; const p = point(e); if (p) emit([{ type: "wheel", ...p, dx: e.deltaX, dy: e.deltaY }]); }}
      onContextMenu={(e) => { if (controlling) e.preventDefault(); }}
      onKeyDown={(e) => {
        if (!controlling || e.nativeEvent.isComposing) return;
        // The way out of the page for a keyboard user: the page itself never receives this key.
        if (e.key === "Escape" && e.shiftKey) { e.preventDefault(); send({ type: "control", on: false }); return; }
        // Shortcuts of the editor that are not meant for the page (Ctrl+W and the like) stay with the editor unless the page needs them as typing.
        e.preventDefault();
        emit(held.keyDown(keyOf(e), e.key.length === 1 && !e.ctrlKey && !e.metaKey ? e.key : undefined));
      }}
      onKeyUp={(e) => { if (!controlling) return; e.preventDefault(); emit(held.keyUp(keyOf(e))); }}
      onPaste={(e) => { if (!controlling) return; e.preventDefault(); const text = e.clipboardData.getData("text"); if (text !== "") emit([{ type: "text", text }]); }}
    />
  );
}
