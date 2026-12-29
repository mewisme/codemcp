import { Composition, useCurrentFrame } from "remotion";
import "../lib/fonts";
import { FPS, FRAMES } from "../lib/timeline";
import { Approval } from "../surfaces/Approval";

const Still = () => <Approval f={useCurrentFrame()} />;

export const Root = () => <Composition id="approval" component={Still} width={1440} height={1080} fps={FPS} durationInFrames={FRAMES} />;
