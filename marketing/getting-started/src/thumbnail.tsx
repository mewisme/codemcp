import { AbsoluteFill, registerRoot, Still } from "remotion";
import "./lib/fonts";
import { color } from "./lib/design";
import { Wordmark } from "./ui/Mark";

const display = "'Funnel Display Variable', sans-serif";
const body = "'Instrument Sans Variable', sans-serif";
const card = { position: "absolute", background: color.paper, borderRadius: 28, boxShadow: "0 30px 70px rgb(36 31 27 / 0.16)" } as const;
const TASKS = ["Write the welcome email", "Redraw the empty state", "Choose the new typeface"];

/** The YouTube cover of the tutorial: the request from the chat, and the feature it became. */
const Thumbnail = ({ play }: { play: boolean }) => (
  <AbsoluteFill style={{ background: color.bone, color: color.ink }}>
    <Wordmark w={480} style={{ position: "absolute", left: 100, top: 90 }} />
    <div style={{ position: "absolute", left: 96, top: 300, font: `700 176px/0.98 ${display}`, letterSpacing: "-0.035em" }}>
      Getting
      <br />
      Started
    </div>
    <div style={{ position: "absolute", left: 104, top: 700, width: 800, font: `500 56px/1.28 ${body}`, color: color.soft }}>Your AI chat, working in your VS Code project</div>

    <div style={{ ...card, left: 960, top: 110, width: 860, padding: "38px 46px", font: `550 52px/1.3 ${body}` }}>Add a “My tasks” filter.</div>

    <div style={{ ...card, left: 960, top: 350, width: 860, padding: 46 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <span style={{ font: `700 56px/1 ${display}` }}>Task board</span>
        <span style={{ background: color.green, color: color.paper, borderRadius: 99, padding: "20px 36px", font: `650 44px/1 ${body}` }}>My tasks</span>
      </div>
      {TASKS.map((t) => (
        <div key={t} style={{ marginTop: 28, border: `3px solid ${color.line}`, borderRadius: 18, padding: "30px 34px", display: "flex", alignItems: "center", gap: 26, font: `550 42px/1 ${body}` }}>
          <span style={{ width: 30, height: 30, borderRadius: 99, background: color.clay }} />
          {t}
        </div>
      ))}
    </div>

    <div style={{ position: "absolute", left: 1140, top: 900, background: color.clayFill, color: color.paper, borderRadius: 22, padding: "34px 52px", font: `650 58px/1 ${body}`, boxShadow: "0 24px 50px rgb(169 70 38 / 0.35)" }}>Allow once</div>
    {play && (
      <div style={{ position: "absolute", left: 960 - 100, top: 540 - 100, width: 200, height: 200, borderRadius: "50%", background: "rgb(18 17 16 / 0.82)", border: `6px solid ${color.paper}`, boxSizing: "border-box" }}>
        <div style={{ position: "absolute", left: 74, top: 56, borderLeft: `68px solid ${color.paper}`, borderTop: "44px solid transparent", borderBottom: "44px solid transparent" }} />
      </div>
    )}
  </AbsoluteFill>
);

/** `play` marks the image as a link to the tutorial, for the READMEs. */
registerRoot(() => (
  <>
    <Still id="thumbnail" component={Thumbnail} width={1920} height={1080} defaultProps={{ play: false }} />
    <Still id="readme-cover" component={Thumbnail} width={1920} height={1080} defaultProps={{ play: true }} />
  </>
));
