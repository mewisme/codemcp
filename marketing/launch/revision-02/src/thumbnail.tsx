import { AbsoluteFill, Img, registerRoot, staticFile, Still } from "remotion";
import "./lib/fonts.ts";

/** The YouTube cover: the two charges beside the bell, and the one button that ends the film. */
function Thumbnail({ play }: { play: boolean }) {
  const display = "'Funnel Display Variable', sans-serif";
  return (
    <AbsoluteFill style={{ background: "#121110" }}>
      <Img src={staticFile("thumbnail/bell.jpg")} style={{ width: "100%", height: "100%", filter: "brightness(1.22) saturate(1.08)" }} />
      <Img src={staticFile("brand/codemcp-wordmark-dark.svg")} style={{ position: "absolute", left: 96, top: 76, width: 460 }} />
      <div style={{ position: "absolute", right: 90, top: 210, textAlign: "right", color: "#F6EFE3", font: `700 190px/0.98 ${display}`, letterSpacing: "-0.035em" }}>
        Charged
        <br />
        twice.
      </div>
      <div style={{ position: "absolute", right: 96, top: 650, display: "flex", alignItems: "center", gap: 36 }}>
        <span style={{ color: "#F6EFE3", font: `500 58px/1 'Instrument Sans Variable', sans-serif` }}>Your AI fixes it.</span>
        <span style={{ background: "#A94626", color: "#FFFFFF", font: `650 62px/1 'Instrument Sans Variable', sans-serif`, padding: "34px 48px", borderRadius: 22, boxShadow: "0 24px 60px rgb(0 0 0 / 0.5)" }}>Allow once</span>
      </div>
      {play && (
        <div style={{ position: "absolute", left: 960 - 100, top: 540 - 100, width: 200, height: 200, borderRadius: "50%", background: "rgb(18 17 16 / 0.82)", border: "6px solid #F6EFE3", boxSizing: "border-box" }}>
          <div style={{ position: "absolute", left: 74, top: 56, borderLeft: "68px solid #F6EFE3", borderTop: "44px solid transparent", borderBottom: "44px solid transparent" }} />
        </div>
      )}
    </AbsoluteFill>
  );
}

/** `play` marks the image as a link to the film, for the READMEs. */
registerRoot(() => (
  <>
    <Still id="thumbnail" component={Thumbnail} width={1920} height={1080} defaultProps={{ play: false }} />
    <Still id="readme-cover" component={Thumbnail} width={1920} height={1080} defaultProps={{ play: true }} />
  </>
));
