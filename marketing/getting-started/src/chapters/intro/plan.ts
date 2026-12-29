import type { Plan } from "../../lib/timeline.ts";
import { LEAVE, MEET, REST } from "./motion.ts";

export const plan: Plan = { sounds: [{ at: MEET, kind: "join" }, { at: REST - 16, kind: "brand" }, { at: LEAVE, kind: "move" }] };
