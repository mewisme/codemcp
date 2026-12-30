/** The side bar: the Explorer while the bug is searched and fixed, Source Control for the commit. */
import type { ReactNode } from "react";
import { shot, T } from "../../lib/timeline.ts";
import { Icon, type IconName } from "./icons.tsx";
import { COMMIT, FIRST_COMMIT } from "./project.ts";
import { ui } from "./theme.ts";

const ROW = 38;

function Head({ children }: { children: ReactNode }) {
  return <div style={{ height: 56, padding: "0 26px", display: "flex", alignItems: "center", fontSize: 21, color: ui.text }}>{children}</div>;
}

function Section({ open = true, label, end }: { open?: boolean; label: ReactNode; end?: ReactNode }) {
  return (
    <div style={{ height: ROW, display: "flex", alignItems: "center", gap: 6, padding: "0 20px 0 12px", fontSize: 21, fontWeight: 650, color: ui.ink }}>
      <Icon name={open ? "chevron-down" : "chevron-right"} size={22} style={{ color: ui.soft }} />
      <span style={{ flex: 1 }}>{label}</span>
      {end}
    </div>
  );
}

const Count = ({ children }: { children: ReactNode }) => (
  <span style={{ minWidth: 28, height: 28, borderRadius: 14, background: ui.lineStrong, color: ui.ink, fontSize: 19, fontWeight: 600, lineHeight: "28px", textAlign: "center" }}>{children}</span>
);

interface Entry {
  name: string;
  depth: number;
  folder?: "open" | "closed";
}

/** The developer opens the folder, then the file. */
const UNFOLD = T.fileOpen - 26;
const file = (name: string, depth: number): Entry => ({ name, depth });
const folder = (name: string, depth: number, open: boolean): Entry => ({ name, depth, folder: open ? "open" : "closed" });

function tree(f: number): Entry[] {
  const open = f >= UNFOLD;
  return [
    folder("src", 0, true),
    folder("orders", 1, true),
    file("collect-unpaid.ts", 2),
    file("order.ts", 2),
    file("place-order.ts", 2),
    file("receipt.ts", 2),
    folder("payments", 1, open),
    ...(open ? [file("charge.ts", 2), file("gateway.ts", 2), file("refund.ts", 2)] : []),
    folder("test", 0, true),
    folder("support", 1, false),
    file("charge.test.ts", 1),
    file("place-order.test.ts", 1),
    file("package.json", 0),
  ];
}

function Explorer({ f }: { f: number }) {
  const active = f >= T.fileOpen ? "charge.ts" : f >= UNFOLD ? "payments" : "place-order.ts";
  const changed = f >= T.diffLand;
  return (
    <>
      <Head>Explorer</Head>
      <Section label="checkout" />
      {tree(f).map((e) => {
        const modified = changed && e.name === "charge.ts";
        const above = changed && (e.name === "src" || e.name === "payments");
        const icon: IconName = e.folder === "open" ? "chevron-down" : e.folder ? "chevron-right" : e.name.endsWith(".json") ? "json" : "file-code";
        return (
          <div key={e.name} style={{ position: "relative", height: ROW, display: "flex", alignItems: "center", gap: 9, paddingLeft: 34 + e.depth * 24, paddingRight: 24, fontSize: 22, color: modified || above ? ui.amber : ui.ink, background: active === e.name ? ui.select : undefined }}>
            {Array.from({ length: e.depth }, (_, i) => <span key={i} style={{ position: "absolute", left: 45 + i * 24, top: 0, bottom: 0, width: 1, background: ui.line }} />)}
            <Icon name={icon} size={22} style={{ color: e.folder ? ui.soft : icon === "json" ? ui.amber : ui.clay, opacity: e.folder ? 1 : 0.85 }} />
            <span style={{ flex: 1 }}>{e.name}</span>
            {modified && <span style={{ fontWeight: 600 }}>M</span>}
            {above && <Icon name="circle-filled" size={14} style={{ width: 18, opacity: 0.7 }} />}
          </div>
        );
      })}
    </>
  );
}

function Commit({ subject, head, last }: { subject: string; head?: boolean; last?: boolean }) {
  return (
    <div style={{ position: "relative", height: 74, paddingLeft: 58, paddingRight: 20, fontSize: 21, lineHeight: "28px", color: head ? ui.ink : ui.soft, paddingTop: 5, whiteSpace: "normal", textWrap: "balance" }}>
      <span style={{ position: "absolute", left: 32, top: head ? 18 : 0, height: last ? 18 : 74, width: 3, background: ui.clay }} />
      <span style={{ position: "absolute", left: 25, top: 10, width: 17, height: 17, borderRadius: 9, background: head ? ui.paper : ui.clay, border: `4px solid ${ui.clay}`, boxSizing: "border-box" }} />
      {subject}
    </div>
  );
}

function SourceControl({ f }: { f: number }) {
  const done = f >= T.commitDone;
  return (
    <>
      <Head>Source Control</Head>
      <Section label="Changes" />
      <div style={{ margin: "4px 22px 0", height: 48, border: `1.5px solid ${ui.lineStrong}`, borderRadius: 6, background: ui.field, padding: "0 14px", fontSize: 21, lineHeight: "46px", color: ui.faint, boxSizing: "border-box" }}>Message</div>
      <div style={{ margin: "12px 22px 18px", height: 46, borderRadius: 6, background: done ? "#DDB4A4" : ui.clay, color: "#fff", display: "flex", alignItems: "center", justifyContent: "center", gap: 10, fontSize: 21, fontWeight: 600 }}>
        <Icon name="check" size={23} />
        Commit
      </div>
      {!done && (
        <>
          <Section label="Changes" end={<Count>1</Count>} />
          <div style={{ height: ROW, display: "flex", alignItems: "center", gap: 9, padding: "0 24px 0 40px", fontSize: 22, color: ui.ink, background: ui.select }}>
            <Icon name="file-code" size={22} style={{ color: ui.clay }} />
            charge.ts
            <span style={{ flex: 1, fontSize: 20, color: ui.soft }}>src/payments</span>
            <span style={{ color: ui.amber, fontWeight: 600 }}>M</span>
          </div>
        </>
      )}
      <div style={{ position: "absolute", left: 0, right: 0, top: 434, borderTop: `1.5px solid ${ui.line}`, paddingTop: 8 }}>
        <Section label="Graph" end={<span style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 20, fontWeight: 500, color: ui.text }}><Icon name="git-branch" size={20} />main</span>} />
        <div style={{ height: 8 }} />
        {done && <Commit subject={COMMIT} head />}
        <Commit subject={FIRST_COMMIT} head={!done} last />
      </div>
    </>
  );
}

/** The view changes with the cut to the commit. */
export const inSourceControl = (f: number): boolean => f >= shot("commit").from;

export const SideBar = ({ f }: { f: number }) => (inSourceControl(f) ? <SourceControl f={f} /> : <Explorer f={f} />);
