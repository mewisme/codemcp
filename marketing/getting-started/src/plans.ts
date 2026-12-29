import { plan as intro } from "./chapters/intro/plan.ts";
import { plan as why } from "./chapters/why/plan.ts";
import { plan as trip } from "./chapters/trip/plan.ts";
import { plan as activate } from "./chapters/activate/plan.ts";
import { plan as pick } from "./chapters/pick/plan.ts";
import { plan as claude } from "./chapters/claude/plan.ts";
import { plan as decide } from "./chapters/decide/plan.ts";
import { plan as build } from "./chapters/build/plan.ts";
import { plan as chatgpt } from "./chapters/chatgpt/plan.ts";
import { plan as cloudflare } from "./chapters/cloudflare/plan.ts";
import { plan as other } from "./chapters/other/plan.ts";
import { plan as bearer } from "./chapters/bearer/plan.ts";
import { plan as recover } from "./chapters/recover/plan.ts";
import { plan as close } from "./chapters/close/plan.ts";
import type { Sound } from "./lib/timeline.ts";

/** Every audible event of the film. */
export const sounds: Sound[] = [intro, why, trip, activate, pick, claude, decide, build, chatgpt, cloudflare, other, bearer, recover, close].flatMap((p) => p.sounds).sort((a, b) => a.at - b.at);
