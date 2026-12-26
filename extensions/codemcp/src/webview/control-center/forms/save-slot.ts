import { createContext } from "react";

/** The page heading's place for the Save and Cancel of a Settings form with changes. */
export const SaveSlot = createContext<HTMLElement | null>(null);
