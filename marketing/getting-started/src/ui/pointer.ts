import { createContext, useContext } from "react";

/** What the film's cursor touches now, by anchor name. */
export interface Touch { over: string | undefined; down: boolean }
export const TouchContext = createContext<Touch>({ over: undefined, down: false });

/** Hover and press of a control, driven by the cursor of the surrounding Screen. `a` is the control's anchor name. */
export function useTouch(a: string | undefined): { hover: boolean; down: boolean } {
  const touch = useContext(TouchContext);
  const hover = a !== undefined && touch.over === a;
  return { hover, down: hover && touch.down };
}
