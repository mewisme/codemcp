import { at, type Plan } from "../../lib/timeline.ts";

/** The request goes out, the board answers. */
export const SEND = at("end.board", 0.75);
export const JOY = at("end.board", 1.45);
/** The board leaves and uncovers the signal, which draws the outline of the mark until `DRAWN`. */
export const AWAY = at("end.board", 3.05);
export const TRACE = at("end.line", 0.2);
export const DRAWN = at("end.line", 1.2);
/** Mark and name are in their place. */
export const LOCKUP = at("end.line", 1.95);
export const LINE = at("end.line", 1.55);
export const INSTALL = at("end.line", 1.95);

export const plan: Plan = {
  sounds: [
    { at: at("end.board", 0.1), kind: "move" }, { at: SEND, kind: "send" }, { at: JOY, kind: "success" }, { at: AWAY, kind: "move" },
    { at: DRAWN, kind: "join" }, { at: LINE + 6, kind: "brand" },
  ],
};
