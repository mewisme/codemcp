import { ramp, settle, travel, color, font, span } from "../../lib/design";
import { useT } from "../../lib/clock";
import { beat } from "../../lib/timeline";
import { Icon } from "../../ui/Icon";
import { Screen } from "../../ui/Screen";
import { Say, Words } from "../../ui/Type";
import { Window, type Glide } from "../../ui/Window";
import { Board, BOARD } from "../../surfaces/board/index";
import { Browser } from "../../surfaces/clients/index";
import { T } from "./plan";

/** Browser bar and page together, in the page's own pixels. */
const W = BOARD.w, BAR = 46, Z = 1920 / W;
const THREE = Math.round((BAR + BOARD.mineH) * Z);
/** The page stands under the instruction. The click makes it as wide as the picture and as low as what is left on it; then it stands over the answer. */
const FIRST = { x: 96, y: 232, w: 1728, h: 848 }, OVER = { x: 96, y: 180, w: 1728, h: Math.round((1728 / W) * (BAR + BOARD.mineH)) };
const path: Glide[] = [
  { at: 0, box: { ...FIRST, y: 1100 } }, { at: T.browser, box: FIRST, dur: 48 }, { at: T.mine + 8, box: { x: 0, y: 0, w: 1920, h: THREE }, dur: 46 },
  { at: T.result, box: OVER, dur: 44 }, { at: T.leave, box: { ...OVER, y: -640 }, dur: 34 },
];

const Page = () => {
  const t = useT();
  const away = t >= T.blank && t < T.loaded;
  return (
    <Browser address="http://localhost:4173" reload={T.reload}>
      {!away && <Board feature mine={t < T.blank ? T.mine : true} joy={T.joy} />}
      {t >= T.reload && t < T.loaded && <div style={{ position: "absolute", left: 0, top: 0, height: 3, width: `${ramp(t, T.reload, T.loaded, 4, 100, travel)}%`, background: color.clay }} />}
    </Browser>
  );
};

/** The cheer: no confetti, a green check that is drawn, and four words. */
const Works = () => {
  const t = useT(), end = beat("bld.refresh").to;
  if (t < T.joy || t >= end) return null;
  const disc = ramp(t, T.joy, T.joy + 26), draw = ramp(t, T.joy + 8, T.joy + 36, 0, 1, travel);
  return (
    <div style={{ position: "absolute", left: 0, width: 1920, top: 748, display: "flex", justifyContent: "center", alignItems: "center", gap: 40, opacity: 1 - ramp(t, end - 12, end) }}>
      <svg width={138} height={138} viewBox="0 0 112 112" style={{ transform: `scale(${0.7 + 0.3 * disc})`, opacity: disc }}>
        <circle cx={56} cy={56} r={54} fill={color.green} />
        <path d="M33 58 L49 74 L80 41" fill="none" stroke="#fff" strokeWidth={9} strokeLinecap="round" strokeLinejoin="round" pathLength={1} strokeDasharray="1 1" strokeDashoffset={1 - draw} />
      </svg>
      <Words text="You asked. It works." from={T.joy + 10} step={6} style={{ font: `600 124px/140px ${font.title}`, letterSpacing: "-0.034em", color: color.ink }} />
    </div>
  );
};

/** Beside the count, where the page is empty. */
const X_COUNT = 706;
const Pointed = () => {
  const t = useT(), from = T.browser + 100, to = T.mine - 6;
  return t < from || t >= to ? null : (
    <div style={{ position: "absolute", left: X_COUNT, top: 370, display: "flex", alignItems: "center", gap: 14, opacity: span(t, from, to), font: `600 34px/44px ${font.ui}`, color: color.clayFill }}>
      <Icon name="arrow-left" size={34} color={color.clayFill} />The new button
    </div>
  );
};

/** Nine tasks turn into three under one large number. */
const Count = () => {
  const t = useT(), end = beat("bld.use").to;
  if (t < T.three || t >= end) return null;
  return (
    <div style={{ position: "absolute", left: 0, width: 1920, top: 748, display: "flex", justifyContent: "center", alignItems: "center", gap: 44, opacity: span(t, T.three, end), font: `600 124px/140px ${font.title}`, letterSpacing: "-0.034em", color: color.ink }}>
      <span style={{ color: color.soft }}>9 tasks</span>
      <span style={{ display: "grid", transform: `translateX(${(1 - ramp(t, T.three + 10, T.three + 34, 0, 1, settle)) * -30}px)`, opacity: ramp(t, T.three + 10, T.three + 26) }}><Icon name="arrow-right" size={92} color={color.clay} /></span>
      <span style={{ opacity: ramp(t, T.three + 22, T.three + 40) }}>3, all Maya's</span>
    </div>
  );
};

const HUGE = { font: `600 124px/140px ${font.title}`, letterSpacing: "-0.034em", color: color.ink } as const;
/** The claim comes only after the page is back. */
const Proof = () => (
  <div style={{ position: "absolute", left: 0, width: 1920, top: 748, height: 140 }}>
    <Words text="Refresh." from={beat("bld.refresh").from + 4} to={T.joy} style={{ ...HUGE, position: "absolute", left: 318 }} />
    <Words text="Still selected." from={T.still} to={T.joy} step={5} style={{ ...HUGE, position: "absolute", left: 888, whiteSpace: "nowrap", color: color.green }} />
  </div>
);

export const Reward = () => {
  const t = useT();
  if (t < beat("bld.use").from) return null;
  return (
    <>
      <Say id="bld.use" x={96} y={92} w={1728} from={T.browser} to={T.mine + 6} noteFrom={T.browser + 12} />
      <Window path={path} radius={t > T.mine + 50 && t < T.result ? 0 : 14}>{(w, h) => (
        <Screen name="build-reward" w={w} h={h} size={[W, BAR + 640]} back="#F8F4EB"
          shots={[{ key: "app", at: 0, ui: <Page />, view: { to: [0, 0, W, (h / w) * W], pad: 0 } }]}
          marks={[{ at: T.browser + 96, until: T.mine - 6, to: "myTasks", pad: 9 }, { at: T.still, until: T.joy, to: "myTasks", tone: "green" }]}
          cursor={[{ at: T.mine - 26, to: "myTasks", click: T.mine, gone: T.mine + 40 }, { at: T.reload - 26, to: "reload", click: T.reload, gone: T.reload + 14 }]} />
      )}</Window>
      <Pointed />
      <Count />
      <Proof />
      <Works />
    </>
  );
};
