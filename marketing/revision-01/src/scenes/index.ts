/** One component per scene; scripts/audio.ts reads the cue files directly. */
import type { FC } from "react";
import type { SceneId } from "../timeline/timeline.ts";
import Middleware from "./middleware/index.tsx";
import ThreadScene from "./thread/index.tsx";
import Ask from "./ask/index.tsx";
import Investigate from "./investigate/index.tsx";
import TwoTools from "./two-tools/index.tsx";
import Gate from "./gate/index.tsx";
import Green from "./green/index.tsx";
import Anywhere from "./anywhere/index.tsx";
import Lockup from "./lockup/index.tsx";

export const scenes: Record<SceneId, FC> = {
  middleware: Middleware, thread: ThreadScene, ask: Ask, investigate: Investigate, "two-tools": TwoTools, gate: Gate, green: Green, anywhere: Anywhere, lockup: Lockup,
};
