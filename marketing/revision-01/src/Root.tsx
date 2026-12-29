import { useEffect, useState } from "react";
import { Composition, Folder, Still, useDelayRender } from "remotion";
import { Cover } from "./cover/Cover.tsx";
import { fontsReady } from "./design/fonts.ts";
import { FPS, HEIGHT, WIDTH } from "./design/tokens.ts";
import { Film, SoloScene } from "./Film.tsx";
import { SCENES, TOTAL } from "./timeline/timeline.ts";

/** Holds every frame until the typefaces are ready. */
function useFonts() {
  const { delayRender, continueRender } = useDelayRender();
  const [handle] = useState(() => delayRender("fonts"));
  useEffect(() => {
    void fontsReady.then(() => continueRender(handle));
  }, [continueRender, handle]);
}

export function Root() {
  useFonts();
  const size = { width: WIDTH, height: HEIGHT, fps: FPS };
  return (
    <>
      <Composition id="film" component={Film} durationInFrames={TOTAL} defaultProps={{ soundtrack: true }} {...size} />
      <Still id="cover" component={Cover} defaultProps={{ play: false }} width={WIDTH} height={HEIGHT} />
      <Still id="cover-play" component={Cover} defaultProps={{ play: true }} width={WIDTH} height={HEIGHT} />
      <Folder name="scenes">
        {SCENES.map((s) => (
          <Composition key={s.id} id={`scene-${s.id}`} component={SoloScene} durationInFrames={s.duration} defaultProps={{ id: s.id }} {...size} />
        ))}
      </Folder>
    </>
  );
}
