import { Audio } from "@remotion/media";
import { AbsoluteFill, Img, staticFile, useCurrentFrame } from "remotion";
import { Lockup } from "./Lockup.tsx";
import { Plate } from "./Plate.tsx";
import { Titles } from "./Titles.tsx";
import { useTracks } from "./lib/tracks.ts";

export function Film({ sound = true }: { sound?: boolean }) {
  const f = useCurrentFrame();
  const tracks = useTracks();
  if (!tracks) return null;
  return (
    <AbsoluteFill style={{ background: "#000" }}>
      <Plate f={f} tracks={tracks} />
      <Titles f={f} tracks={tracks} />
      <Lockup f={f} tracks={tracks} />
      {/* Noise of 0 to 3 levels: long dark gradients span only a few 8-bit steps and would show as rings. */}
      <Img src={staticFile("dither.png")} style={{ position: "absolute", inset: 0, width: "100%", height: "100%", mixBlendMode: "plus-lighter" }} />
      {sound && <Audio src={staticFile("audio/mix.wav")} />}
    </AbsoluteFill>
  );
}
