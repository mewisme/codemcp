import { createContext, useContext, type ReactNode } from "react";
import { useCurrentFrame } from "remotion";

/** Frames the enclosing sequence starts before the scene's nominal start. */
const Lead = createContext(0);

export function SceneClock({ lead, children }: { lead: number; children: ReactNode }) {
  return <Lead.Provider value={lead}>{children}</Lead.Provider>;
}

/** Scene-local frame: 0 is the scene's nominal start; negative during the incoming transition. */
export function useSceneFrame(): number {
  return useCurrentFrame() - useContext(Lead);
}
