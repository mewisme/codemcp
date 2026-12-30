import { Composition, useCurrentFrame } from "remotion";
import "../lib/fonts.ts";
import { FPS, FRAMES } from "../lib/timeline.ts";
import { Chat } from "../surfaces/Chat.tsx";
import { Editor } from "../surfaces/Editor.tsx";

/** Both slabs flat, side by side. */
function Desk() {
  const f = useCurrentFrame();
  return (
    <div style={{ width: 2568, height: 1140, background: "#D9CFC0", display: "flex", gap: 20, padding: 30, boxSizing: "border-box" }}>
      <Editor f={f} />
      <Chat f={f} />
    </div>
  );
}

const only = { fps: FPS, durationInFrames: FRAMES, height: 1080 };

export const Root = () => (
  <>
    <Composition id="desk" component={Desk} {...only} width={2568} height={1140} />
    <Composition id="chat" component={() => <Chat f={useCurrentFrame()} />} {...only} width={760} />
    <Composition id="editor" component={() => <Editor f={useCurrentFrame()} />} {...only} width={1728} />
  </>
);
