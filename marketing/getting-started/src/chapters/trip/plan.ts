import { at, type Plan } from "../../lib/timeline.ts";

/** Everything that travels in this chapter, in film frames. */
export const T = {
  enter: at("trip.out", 0.95), ask: at("trip.out", 1.7), leave: at("trip.out", 2.4), signin: at("trip.out", 4.1), known: at("trip.out", 4.4),
  hub: at("trip.out", 5), place: at("trip.out", 5.4),
  read: at("trip.read", 0.55), readIn: at("trip.read", 1.7), readBack: at("trip.read", 2.6), readHome: at("trip.read", 3.6),
  write: at("trip.write", 0.2), stop: at("trip.write", 1.3), page: at("trip.write", 1.55), allow: at("trip.write", 4.6), away: at("trip.write", 4.95),
  on: at("trip.write", 5.15), changed: at("trip.write", 5.9),
  far: at("trip.back", 0), back: at("trip.back", 0.45), home: at("trip.back", 2.3),
  costs: at("trip.costs", 0), leaveStage: at("trip.costs", -0.3),
};

export const plan: Plan = {
  sounds: [
    { at: T.enter + 6, kind: "move" }, { at: T.ask, kind: "send" }, { at: T.known, kind: "auth" }, { at: T.place, kind: "tick" },
    { at: T.readIn, kind: "tick" }, { at: T.stop, kind: "request" }, { at: T.page, kind: "open" }, { at: T.allow, kind: "allow" }, { at: T.changed, kind: "edit" },
    { at: T.home, kind: "success" }, { at: T.leaveStage, kind: "move" },
  ],
};
