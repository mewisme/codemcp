import { useLayoutEffect, useState } from "react";
import { cancelRender, continueRender, delayRender, getInputProps } from "remotion";
import { shotAt } from "./timeline.ts";

const props = getInputProps() as { plates?: number; server?: string };
/** Plates are tens of gigabytes, so a small local server (scripts/plates.ts) hands them out instead of the bundle. */
const server = props.server ?? "http://127.0.0.1:4680";
const height = props.plates ?? 1080;

export const plateUrl = (f: number, ext = "jpg"): string =>
  `${server}/${height}/${shotAt(f).id}/${String(f).padStart(4, "0")}.${ext}`;

/** The matte of a frame as a decoded data URL: CSS masks are not awaited by the renderer, so it is loaded by hand. */
export function useMatte(f: number, wanted: boolean): string | null {
  const [matte, setMatte] = useState<{ f: number; url: string } | null>(null);
  useLayoutEffect(() => {
    if (!wanted) return;
    const handle = delayRender(`matte ${f}`);
    void (async () => {
      const r = await fetch(plateUrl(f, "matte.png"));
      if (!r.ok) throw new Error(`no matte for frame ${f}`);
      const blob = await r.blob();
      const url = await new Promise<string>((ok, no) => {
        const reader = new FileReader();
        reader.onload = () => ok(String(reader.result));
        reader.onerror = no;
        reader.readAsDataURL(blob);
      });
      const img = new Image();
      img.src = url;
      await img.decode();
      setMatte({ f, url });
      requestAnimationFrame(() => requestAnimationFrame(() => continueRender(handle)));
    })().catch(cancelRender);
  }, [f, wanted]);
  return wanted && matte?.f === f ? matte.url : null;
}
