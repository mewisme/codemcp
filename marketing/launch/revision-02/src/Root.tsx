import { Composition } from "remotion";
import { Film } from "./Film.tsx";
import { FPS, FRAMES } from "./lib/timeline.ts";

export function Root() {
  return (
    <>
      <Composition id="film" component={Film} width={1920} height={1080} fps={FPS} durationInFrames={FRAMES} defaultProps={{ sound: true }} />
      <Composition id="picture" component={Film} width={1920} height={1080} fps={FPS} durationInFrames={FRAMES} defaultProps={{ sound: false }} />
    </>
  );
}
