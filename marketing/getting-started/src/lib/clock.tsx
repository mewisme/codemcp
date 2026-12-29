import { createContext, useContext, type ReactNode } from "react";
import { useCurrentFrame, useVideoConfig } from "remotion";

/** The film is written in frames of 1/60 s. Every render profile samples this one clock, whatever its own frame rate. */
export const CLOCK = 60;

const Origin = createContext(0);
const Frozen = createContext<number | undefined>(undefined);

/** Everything inside counts from film frame `from`: used to render one chapter by itself. */
export const FilmClock = ({ from, children }: { from: number; children: ReactNode }) => <Origin.Provider value={from}>{children}</Origin.Provider>;

/** Everything inside sees film frame `t`: used to measure an interface at another moment. */
export const Freeze = ({ t, children }: { t: number; children: ReactNode }) => <Frozen.Provider value={t}>{children}</Frozen.Provider>;

/** The film frame (1/60 s) on screen. Never use Remotion's own frame, and never nest a <Sequence>. */
export function useT(): number {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const origin = useContext(Origin);
  return useContext(Frozen) ?? origin + (frame * CLOCK) / fps;
}
