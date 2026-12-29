import { Audio } from "@remotion/media";
import type { ComponentType } from "react";
import { AbsoluteFill, staticFile } from "remotion";
import { Intro } from "./chapters/intro/index";
import { Why } from "./chapters/why/index";
import { Trip } from "./chapters/trip/index";
import { Activate } from "./chapters/activate/index";
import { Pick } from "./chapters/pick/index";
import { Claude } from "./chapters/claude/index";
import { Decide } from "./chapters/decide/index";
import { Build } from "./chapters/build/index";
import { Chatgpt } from "./chapters/chatgpt/index";
import { Cloudflare } from "./chapters/cloudflare/index";
import { Other } from "./chapters/other/index";
import { Bearer } from "./chapters/bearer/index";
import { Recover } from "./chapters/recover/index";
import { Close } from "./chapters/close/index";
import { color } from "./lib/design";
import { FilmClock, useT } from "./lib/clock";
import { chapter, timeline, type ChapterId } from "./lib/timeline";

const scenes: Record<ChapterId, ComponentType> = { intro: Intro, why: Why, trip: Trip, activate: Activate, pick: Pick, claude: Claude, decide: Decide, build: Build, chatgpt: Chatgpt, cloudflare: Cloudflare, other: Other, bearer: Bearer, recover: Recover, close: Close };

/** One chapter at a time. Every chapter starts and ends on the plain bone stage, so the cut between two is not seen. */
const Stage = () => {
  const t = useT();
  const now = timeline.chapters.findLast((c) => c.from <= t) ?? timeline.chapters[0]!;
  const Scene = scenes[now.id];
  return <AbsoluteFill style={{ background: color.bone }}><Scene key={now.id} /></AbsoluteFill>;
};

export interface FilmProps { [key: string]: unknown; chapter?: ChapterId; silent?: boolean; fps?: number }

export const Film = ({ chapter: only, silent }: FilmProps) => (
  <FilmClock from={only ? chapter(only).from : 0}>
    <Stage />
    {!silent && !only && <Audio src={staticFile("audio/mix.wav")} />}
  </FilmClock>
);
