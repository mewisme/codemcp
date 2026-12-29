/** Writes audio/build/sounds.json: every audible event of the film, for audio/mix.py. */
import { registerHooks } from "node:module";
import { emit } from "./emit.ts";

// The chapter plans import each other without an extension, as the bundler allows.
registerHooks({ resolve: (id, context, next) => { try { return next(id, context); } catch (e) { if (id.startsWith(".")) return next(`${id}.ts`, context); throw e; } } });
const { sounds } = await import("../src/plans.ts");
emit({ "audio/build/sounds.json": `${JSON.stringify(sounds, null, 1)}\n` });
process.stdout.write(`${sounds.length} sounds\n`);
