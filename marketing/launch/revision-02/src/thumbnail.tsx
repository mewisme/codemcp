import { AbsoluteFill, Img, registerRoot, staticFile, Still } from "remotion";
import "./lib/fonts.ts";

/** The YouTube cover: the two charges beside the bell, and the one button that ends the film. */
function Thumbnail() {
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
    </AbsoluteFill>
  );
}

registerRoot(() => <Still id="thumbnail" component={Thumbnail} width={1920} height={1080} />);
