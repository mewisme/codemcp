/**
 * Scene 7, green: the allowed edit lands, the test passes, the commit is planned and, after one more approval, sealed.
 * Approvals follow the gateway: test_run is execute (asks), git_commit_plan is read (no prompt), git_commit_apply is write
 * (asks every time; a commit plan can only be allowed in VS Code).
 */
import type { ReactNode } from "react";
import { AbsoluteFill } from "remotion";
import { Thread } from "../../brand/Brand.tsx";
import { useSceneFrame } from "../../design/scene.tsx";
import { ease, lerp, springAt, tween, typed } from "../../design/motion.ts";
import { color, font, shadow } from "../../design/tokens.ts";
import { COMMIT_MESSAGE, DIFF, FILE, TEST_NAME } from "../../story.ts";
import { Backdrop, Code, Cursor, Icon, ToolChip, Window, type CodeLine } from "../../ui/kit.tsx";
import { Reveal } from "../../ui/Type.tsx";

const HEADLINE_AT = 292;
const CURSOR_AT = 256;

/** An entrance: rise and fade. */
function Rise({ f, at, y = 40, children }: { f: number; at: number; y?: number; children: ReactNode }) {
  const t = tween(f, at, 30);
  return <div style={{ opacity: t, transform: `translateY(${(1 - t) * y}px)` }}>{children}</div>;
}

/** The approval the gateway asked for, after the answer. `at` is when "Allow once" is pressed. */
function Allowed({ f, at, label }: { f: number; at: number; label: string }) {
  const press = Math.sin(Math.PI * tween(f, at, 12, 0, 1, ease.soft));
  const done = f >= at + 8;
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 14, fontSize: 21, fontWeight: 650, color: color.text2 }}>
      <Icon name={done ? "pass-filled" : "shield"} size={24} style={{ color: done ? color.success : color.warning }} />
      <span>{done ? `Allowed once · ${label}` : `Approval needed · ${label}`}</span>
      <span style={{ marginLeft: "auto", padding: "10px 24px", borderRadius: 10, fontSize: 20, fontWeight: 750, background: done ? "rgba(123,192,143,0.18)" : color.accentText, color: done ? color.success : "#1c1c1c", transform: `scale(${1 - 0.07 * press})` }}>
        {done ? "Allowed" : "Allow once"}
      </span>
    </div>
  );
}

function diffLines(f: number): CodeLine[] {
  const add = tween(f, 34, 26, 0, 1, ease.swift);
  const del = tween(f, 70, 26, 0, 1, ease.swift);
  return DIFF.map((l): CodeLine => {
    if (l.mark === "add") return { ...l, grow: add, opacity: add, strength: 1 };
    if (l.mark === "del") return { ...l, n: f < 70 ? 6 : undefined, mark: f < 46 ? undefined : "del", strength: tween(f, 46, 14), grow: 1 - del, opacity: 1 - del };
    const shift = l.n === 6 && f < 34 ? { n: 5 } : {};
    return { ...l, ...shift };
  });
}

const OUTPUT: readonly { at: number; text: string; tone: "pass" | "info" }[] = [
  { at: 150, text: `✔ ${TEST_NAME}`, tone: "pass" },
  { at: 164, text: "ℹ tests 1", tone: "info" },
  { at: 170, text: "ℹ pass 1", tone: "pass" },
  { at: 176, text: "ℹ fail 0", tone: "info" },
];

export default function Green() {
  const f = useSceneFrame();

  /* Camera: settle on the editor, travel to the commit, then give the frame to the headline. */
  const settle = tween(f, 82, 44, 0, 1, ease.swift);
  const toRight = tween(f, 188, 60, 0, 1, ease.swift);
  const recede = tween(f, HEADLINE_AT - 6, 36, 0, 1, ease.swift);
  /* The editor fills the frame first, then makes room for the terminal, then the camera travels to the commit. */
  const camX = lerp(324, 0, toRight);
  const camZ = lerp(1.04, 1, tween(f, -14, 90, 0, 1, ease.settle)) * lerp(1, 0.9, recede);
  const editorScale = lerp(1.55, 1, settle);
  const editorY = lerp(249, 0, settle);
  const dim = 1 - recede;

  const seal = springAt(f, 278, "pop");
  const flash = f >= 278 ? 1 - tween(f, 278, 40) : 0;
  const historyY = lerp(900, 800, recede);
  const sweep = tween(f, 180, 90, 0, 1, ease.swift);

  return (
    <AbsoluteFill style={{ fontFamily: font.sans, color: color.text, overflow: "hidden" }}>
      <Backdrop frame={f + 700} glow={1 + flash} />

      <AbsoluteFill style={{ opacity: dim, transformOrigin: "960px 460px", transform: `translateX(${camX}px) scale(${camZ})` }}>
        <div style={{ position: "absolute", inset: 0, transformOrigin: "636px 281px", transform: `translateY(${editorY}px) scale(${editorScale})` }}>
          <Window x={96} y={96} w={1080} h={370} title={FILE} icon="file-code">
            <div style={{ padding: "22px 0 0" }}>
              <Code lines={diffLines(f)} size={19.5} />
            </div>
            <div style={{ position: "absolute", left: 26, bottom: 16 }}>
              <Rise f={f} at={14} y={20}><ToolChip tool="edit_file" detail="allowed once" size={19} /></Rise>
            </div>
          </Window>
        </div>

        <div style={{ position: "absolute", left: 96, top: 492, opacity: tween(f, 98, 24), transform: `translateY(${(1 - tween(f, 98, 34)) * 60}px)` }}>
          <Window x={0} y={0} w={1080} h={352} title="Terminal" icon="terminal">
            <div style={{ padding: "18px 28px", display: "flex", flexDirection: "column", gap: 16 }}>
              <Allowed f={f} at={116} label="test_run" />
              <div style={{ fontFamily: font.mono, fontSize: 22, lineHeight: "36px", whiteSpace: "pre" }}>
                <div style={{ color: color.text3 }}>$ {typed("node --test test/charge.test.ts", f, 126, 90)}</div>
                {OUTPUT.map((o) => (
                  <div key={o.text} style={{ color: o.tone === "pass" ? color.success : color.text3, fontWeight: o.tone === "pass" ? 700 : 400, opacity: tween(f, o.at, 10), transform: `translateX(${(1 - tween(f, o.at, 18)) * -14}px)` }}>
                    {o.text}
                  </div>
                ))}
              </div>
            </div>
          </Window>
        </div>

        <div style={{ position: "absolute", left: 1210, top: 96, width: 614, display: "flex", flexDirection: "column", gap: 24 }}>
          <Rise f={f} at={196}>
            <div style={{ borderRadius: 16, background: color.bg, boxShadow: shadow.window, padding: 28, display: "flex", flexDirection: "column", gap: 20 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
                <ToolChip tool="git_commit_plan" size={22} />
                <span style={{ fontSize: 20, color: color.text3, fontWeight: 650 }}>read · no prompt</span>
              </div>
              <div style={{ fontFamily: font.mono, fontSize: 24, fontWeight: 700, lineHeight: "36px" }}>{COMMIT_MESSAGE}</div>
              <div style={{ display: "flex", alignItems: "center", gap: 12, fontFamily: font.mono, fontSize: 20, color: color.text2 }}>
                <Icon name="diff" size={20} />{FILE}<span style={{ color: color.success, marginLeft: 8 }}>+1</span><span style={{ color: color.danger }}>−1</span>
              </div>
            </div>
          </Rise>
          <Rise f={f} at={226}>
            <div style={{ borderRadius: 16, background: color.bg, boxShadow: shadow.window, padding: 28, display: "flex", flexDirection: "column", gap: 20 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
                <ToolChip tool="git_commit_apply" state={f >= 278 ? "done" : "waiting"} size={22} />
                <span style={{ fontSize: 20, color: color.text3, fontWeight: 650 }}>write · asks every time</span>
              </div>
              <Allowed f={f} at={CURSOR_AT} label="in VS Code" />
              <div style={{ fontSize: 19, color: color.text3 }}>Your repository hooks run. Nothing is pushed.</div>
            </div>
          </Rise>
        </div>
      </AbsoluteFill>

      {/* History line: the commit seals into it. */}
      <div style={{ position: "absolute", left: lerp(0, -230, recede), top: historyY, width: 1920, height: 130 }}>
        <div style={{ position: "absolute", left: 0, top: -540 }}>
          <Thread d="M -40 540 L 2200 540" progress={sweep} width={4} head={f < 270} />
        </div>
        {[330, 620, 910].map((x, i) => (
          <span key={x} style={{ position: "absolute", left: x - 9, top: -9, width: 18, height: 18, borderRadius: 12, background: color.bg, border: `4px solid ${color.accent}`, opacity: tween(f, 200 + i * 12, 16) * 0.7 }} />
        ))}
        {f >= 278 && (
          <>
            <span style={{ position: "absolute", left: 1190 - 60, top: -60, width: 120, height: 120, borderRadius: 80, border: `3px solid ${color.success}`, transform: `scale(${0.3 + tween(f, 278, 34)})`, opacity: flash }} />
            <span style={{ position: "absolute", left: 1190 - 26, top: -26, width: 52, height: 52, borderRadius: 30, background: color.success, color: "#14201a", display: "flex", alignItems: "center", justifyContent: "center", transform: `scale(${lerp(2.2, 1, Math.min(1, seal))})`, boxShadow: "0 0 40px rgba(123,192,143,0.55)" }}>
              <Icon name="git-commit" size={32} />
            </span>
            <div style={{ position: "absolute", left: 1190 - 400, width: 800, top: 46, textAlign: "center", fontFamily: font.mono, fontSize: 24, fontWeight: 700, opacity: tween(f, 286, 20) }}>{COMMIT_MESSAGE}</div>
          </>
        )}
      </div>

      {f >= 244 && f < 282 && <Cursor x={lerp(1900, 1722, tween(f, 244, 14, 0, 1, ease.swift))} y={lerp(660, 492, tween(f, 244, 14, 0, 1, ease.swift))} press={tween(f, CURSOR_AT, 18)} scale={1.3} />}

      {f >= HEADLINE_AT && (
        <div style={{ position: "absolute", left: 0, right: 0, top: 310, display: "flex", flexDirection: "column", alignItems: "center", gap: 36 }}>
          <div style={{ display: "flex", gap: 36 }}>
            {["Fixed.", "Tested.", "Committed."].map((w, i) => (
              <Reveal key={w} text={w} frame={f} start={HEADLINE_AT + 6 + i * 19} size={146} />
            ))}
          </div>
          <Reveal text="You approved every change." frame={f} start={372} size={76} stagger={4} accent={["approved"]} style={{ color: color.text2 }} />
        </div>
      )}
    </AbsoluteFill>
  );
}
