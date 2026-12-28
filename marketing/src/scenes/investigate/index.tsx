/** Inside VS Code, in 3D: search, read, references, diagnostics, test, then a macro dive to the bug on line 6. */
import { AbsoluteFill } from "remotion";
import { Camera, cameraAt } from "../../design/camera.tsx";
import { ease, tween } from "../../design/motion.ts";
import { useSceneFrame } from "../../design/scene.tsx";
import { color, font, shadow } from "../../design/tokens.ts";
import { Thread } from "../../brand/Brand.tsx";
import { Backdrop, Icon } from "../../ui/kit.tsx";
import { Reveal } from "../../ui/Type.tsx";
import { CHAR } from "./content.ts";
import { BUG, EditorWindow, RetryLoop, rowY, TEXT_X } from "./EditorWindow.tsx";
import { Planes } from "./planes.tsx";
import { Rail } from "./Rail.tsx";
import { ATTEMPTS, DIVE, DOCK, HEAD_OUT, IGNITE, NOTE, PANEL, READ, REFS, SEARCH } from "./timing.ts";

const BUG_Y = rowY(5);
const BUG_X = TEXT_X + (BUG.col + BUG.len / 2 - 6) * CHAR;

/** The thread arrives from the previous scene at y = 540, passes under the headline and enters the editor. */
function Arrival({ f }: { f: number }) {
  if (f > 112) return null;
  const progress = tween(f, -14, 74, 0.45, 1, ease.soft);
  return <Thread d="M -60 540 L 1120 540 C 1300 540 1330 600 1330 720" progress={progress} width={5} tail={Math.max(0.001, 1 - tween(f, 62, 48, 0, 1, ease.swift))} head={f < 108} />;
}

/** The editor steps back while the matching files fan out in front of it. */
function Stage({ f }: { f: number }) {
  const back = tween(f, SEARCH, 34, 0, 1, ease.swift) * (1 - tween(f, READ, 36, 0, 1, ease.swift));
  const connect = tween(f, -8, 36);
  return (
    <>
      <div style={{ position: "absolute", inset: 0, opacity: (0.45 + 0.55 * connect) * (1 - back * 0.82), transform: `translateZ(${-back * 520}px)` }}>
        <EditorWindow f={f} />
        <RetryLoop f={f} />
      </div>
      <Planes f={f} />
    </>
  );
}

function Unsaved({ f }: { f: number }) {
  const show = tween(f, DOCK + 26, 18) * (1 - tween(f, REFS - 6, 14, 0, 1, ease.exit));
  if (show <= 0) return null;
  return (
    <div style={{ position: "absolute", left: 560, right: 0, bottom: 108, display: "flex", justifyContent: "center", opacity: show, transform: `translateY(${(1 - show) * 24}px)` }}>
      <div style={{ display: "flex", alignItems: "center", gap: 24, padding: "22px 44px", borderRadius: 60, background: color.elevated, boxShadow: shadow.float, fontFamily: font.sans, fontWeight: 750, fontSize: 56, letterSpacing: "-0.03em", color: color.text, whiteSpace: "nowrap" }}>
        <span style={{ width: 20, height: 20, borderRadius: 20, background: color.accent }} />
        Unsaved edits included.
      </div>
    </div>
  );
}

/** The verdict over the macro shot: the sentence, then the two attempts and their two keys. */
function Verdict({ f }: { f: number }) {
  if (f < NOTE) return null;
  const scrim = tween(f, NOTE - 8, 28);
  return (
    <AbsoluteFill>
      <AbsoluteFill style={{ opacity: scrim, background: "linear-gradient(180deg, rgba(18,17,16,0) 58%, rgba(18,17,16,0.94) 69%, rgba(18,17,16,0.98))" }} />
      <Reveal text="A new key on every retry." frame={f} start={NOTE} size={100} accent={["new", "key"]} style={{ position: "absolute", left: 0, right: 0, top: 724 }} />
      <div style={{ position: "absolute", left: 0, right: 0, top: 884, display: "flex", justifyContent: "center", gap: 36 }}>
        {[["attempt 1", "9f3c…a1"], ["attempt 2", "4be7…0d"]].map(([attempt, key], i) => {
          const at = ATTEMPTS[i]!;
          const show = tween(f, at, 20);
          return (
            <div key={attempt} style={{ display: "flex", alignItems: "center", gap: 20, padding: "22px 34px", borderRadius: 18, background: color.surface1, boxShadow: `0 0 0 1.5px ${color.lineStrong}`, fontFamily: font.mono, fontSize: 30, color: color.text, opacity: show, transform: `translateY(${(1 - show) * 30}px)`, whiteSpace: "nowrap" }}>
              <span style={{ color: color.text3 }}>{attempt}</span>
              <Icon name="key" size={30} style={{ color: color.accent }} />
              <span>{key}</span>
              <Icon name="arrow-right" size={26} style={{ color: color.text3 }} />
              <span style={{ color: color.danger, fontWeight: 700 }}>charge {i + 1}</span>
            </div>
          );
        })}
      </div>
    </AbsoluteFill>
  );
}

export default function Investigate() {
  const f = useSceneFrame();
  const camera = cameraAt(f, [
    { f: -14, x: 720, y: 215, z: 0.9, rx: 17, ry: -14 },
    { f: 52, x: 960, y: 213, z: 0.92, rx: 15, ry: -9 },
    { f: HEAD_OUT + 14, y: 219, ry: -6 },
    { f: SEARCH + 24, y: 540, z: 0.95, rx: 4, ry: -7 },
    { f: READ, z: 0.97, ry: -3 },
    { f: DOCK + 46, x: 955, z: 1.0, rx: 2, ry: -5 },
    { f: PANEL - 8, z: 1.03, ry: -2 },
    { f: PANEL + 40, x: 1130, y: 640, z: 1.2, rx: 0, ry: -3 },
    { f: DIVE, x: 1145, y: 650, z: 1.24, ry: -1 },
    { f: IGNITE - 2, x: BUG_X, y: BUG_Y + 62, z: 2.45, ry: 0 },
    { f: 764, z: 2.66, y: BUG_Y + 58 },
  ]);
  const shake = f < IGNITE ? 0 : Math.sin((f - IGNITE) * 1.3) * 5 * Math.max(0, 1 - (f - IGNITE) / 20);
  return (
    <AbsoluteFill>
      <Backdrop frame={f} />
      <Camera state={{ ...camera, y: camera.y + shake }}>
        <Stage f={f} />
      </Camera>
      <Arrival f={f} />
      <div style={{ position: "absolute", left: 0, right: 0, top: 92 }}>
        <Reveal text="It reads the code." frame={f} start={14} size={118} out={HEAD_OUT} />
        <Reveal text="Not your clipboard." frame={f} start={32} size={118} out={HEAD_OUT + 3} accent={["clipboard."]} />
      </div>
      <Rail f={f} />
      <Unsaved f={f} />
      <Verdict f={f} />
    </AbsoluteFill>
  );
}
