import { Composition } from "remotion";
import { Film, type FilmProps } from "./Film";
import { CLOCK } from "./lib/clock";
import "./lib/fonts";
import { chapter, CHAPTERS, timeline } from "./lib/timeline";

/** `fps` is a render profile: 60 for the master, 30 for draft and preview. The scenes keep their own clock of 60. */
const metadata = ({ props }: { props: FilmProps }) => {
  const fps = props.fps ?? CLOCK;
  const c = props.chapter ? chapter(props.chapter) : { from: 0, to: timeline.frames };
  return { fps, durationInFrames: Math.round(((c.to - c.from) * fps) / CLOCK) };
};
const size = { width: 1920, height: 1080, fps: CLOCK, durationInFrames: 1 };

export const Root = () => (
  <>
    <Composition id="film" component={Film} defaultProps={{} as FilmProps} calculateMetadata={metadata} {...size} />
    {CHAPTERS.map((id) => <Composition key={id} id={`chapter-${id}`} component={Film} defaultProps={{ chapter: id } as FilmProps} calculateMetadata={metadata} {...size} />)}
  </>
);
