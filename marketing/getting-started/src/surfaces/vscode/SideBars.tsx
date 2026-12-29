import type { ReactNode } from "react";
import { font, themes, type ThemeName } from "../../lib/design";
import { Icon } from "../../ui/Icon";
import { Mark } from "../../ui/Mark";
import { useTouch } from "../../ui/pointer";
import { Badge, Button } from "./controls";

const Bar = ({ title, actions, theme, children }: { title: string; actions?: ReactNode; theme: ThemeName; children: ReactNode }) => (
  <div style={{ position: "absolute", inset: 0, display: "flex", flexDirection: "column", color: themes[theme].text, font: `450 13px/18px ${font.ui}` }}>
    <div style={{ display: "flex", alignItems: "center", height: 35, padding: "0 14px 0 18px", flex: "none", font: `600 12.5px/1 ${font.ui}`, color: themes[theme].text2 }}>{title}<span style={{ marginLeft: "auto", display: "flex", gap: 10 }}>{actions}</span></div>
    {children}
  </div>
);

// ---- Explorer -------------------------------------------------------------------------------------------------------------------

export const PROJECT = ["src/board.js", "src/filter.js", "src/style.css", "src/tasks.js", "test/board.test.js", "index.html", "package.json", "README.md", "serve.js"];

/** The coloured letters VS Code shows before a file name. */
export const FileIcon = ({ path, theme }: { path: string; theme: ThemeName }) => {
  const [text, light, dark] = path.endsWith(".js") ? ["JS", "#9A6B00", "#D9B75B"] : path.endsWith(".json") ? ["{}", "#9A6B00", "#D9B75B"] : path.endsWith(".css") ? ["#", "#2F66A8", "#85B3E8"] : path.endsWith(".html") ? ["<>", "#B4552D", "#E2997C"] : ["i", "#2F66A8", "#85B3E8"];
  return <span style={{ width: 17, flex: "none", textAlign: "center", font: `700 10.5px/18px ${font.mono}`, letterSpacing: "-0.04em", color: theme === "light" ? light : dark }}>{text}</span>;
};

export type Change = "M" | "U";
const TreeRow = ({ a, depth, name, icon, open, selected, change, theme }: { a: string; depth: number; name: string; icon?: ReactNode; open?: boolean; selected?: boolean; change?: Change; theme: ThemeName }) => {
  const c = themes[theme];
  const { hover } = useTouch(a);
  const tone = change === "U" ? c.success : change === "M" ? c.warning : undefined;
  return (
    <div data-a={a} style={{ display: "flex", alignItems: "center", gap: 6, height: 24, padding: `0 14px 0 ${10 + depth * 14}px`, color: tone, background: selected ? c.selection : hover ? c.raised : undefined }}>
      {icon ?? <Icon name={open ? "chevron-down" : "chevron-right"} size={14} color={c.text2} />}{name}{change && <span style={{ marginLeft: "auto", font: `600 12px/1 ${font.ui}` }}>{change}</span>}
    </div>
  );
};

/** The file tree. Anchors: `file.src/board.js`. `changes` are Git's letters; a new file must also be in `files`. */
export const Explorer = ({ folder, files = PROJECT, selected, changes = {}, theme }: { folder: string; files?: string[]; selected?: string; changes?: Record<string, Change>; theme: ThemeName }) => {
  const folders = [...new Set(files.filter((f) => f.includes("/")).map((f) => f.split("/")[0]!))];
  const file = (path: string, depth: number) => <TreeRow key={path} a={`file.${path}`} depth={depth} name={path.split("/").at(-1)!} icon={<FileIcon path={path} theme={theme} />} selected={selected === path} change={changes[path]} theme={theme} />;
  return (
    <Bar title="Explorer" actions={<Icon name="ellipsis" size={15} />} theme={theme}>
      <div data-a="file.root" style={{ display: "flex", alignItems: "center", gap: 6, height: 24, padding: "0 10px", fontWeight: 650 }}><Icon name="chevron-down" size={14} />{folder}</div>
      {folders.map((d) => <div key={d}><TreeRow a={`file.${d}`} depth={1} name={d} open theme={theme} />{files.filter((f) => f.startsWith(`${d}/`)).sort().map((f) => file(f, 2))}</div>)}
      {files.filter((f) => !f.includes("/")).map((f) => file(f, 1))}
    </Bar>
  );
};

// ---- Extensions -----------------------------------------------------------------------------------------------------------------

export type InstallState = "none" | "found" | "installing" | "installed";
const ABOUT = "Let ChatGPT, Claude and other AI clients read, search, edit, test and debug your VS Code project, asking your approval before anything changes.";
const InstallButton = ({ a, state, small, theme }: { a: string; state: InstallState; small?: boolean; theme: ThemeName }) =>
  state === "found" ? <Blue a={a} label="Install" small={small} theme={theme} /> : <Button label={state === "installing" ? "Installing" : "Disable"} trail={state === "installed" && !small ? "chevron-down" : undefined} disabled={state === "installing"} small={small} theme={theme} />;

/** VS Code's own main button. CodeMCP's are clay, so the two are told apart. */
export const Blue = ({ a, label, small, focus, theme }: { a?: string; label: string; small?: boolean; focus?: boolean; theme: ThemeName }) => {
  const touch = useTouch(a);
  const blue = theme === "light" ? "#1F5FA8" : "#2A6FBD";
  return (
    <span data-a={a} style={{
      display: "inline-flex", alignItems: "center", justifyContent: "center", height: small ? 22 : 30, padding: small ? "0 9px" : "0 14px", borderRadius: 5, flex: "none", color: "#fff", font: `600 ${small ? 12 : 13}px/1 ${font.ui}`, whiteSpace: "nowrap",
      background: touch.hover ? "#17497F" : blue, transform: touch.down ? "scale(0.965)" : undefined, boxShadow: focus ? `0 0 0 2px ${themes[theme].elevated}, 0 0 0 4px ${blue}` : undefined,
    }}>{label}</span>
  );
};

/** The Extensions view with a Marketplace search. Anchors: `ext.search`, `ext.item`, `ext.itemInstall`. */
export const ExtensionsView = ({ query, focus, state, theme }: { query: string; focus?: boolean; state: InstallState; theme: ThemeName }) => {
  const c = themes[theme];
  return (
    <Bar title="Extensions: Marketplace" actions={<><Icon name="refresh" size={15} /><Icon name="ellipsis" size={15} /></>} theme={theme}>
      <div data-a="ext.search" style={{ display: "flex", alignItems: "center", height: 28, margin: "0 12px 8px", padding: "0 9px", borderRadius: 5, background: c.elevated, boxShadow: `inset 0 0 0 ${focus ? 1.5 : 1}px ${focus ? c.info : c.lineStrong}`, color: query ? c.text : c.text3, whiteSpace: "pre" }}>
        {query || (!focus && "Search Extensions in Marketplace")}{focus && <span style={{ width: 1.5, height: 16, background: c.text }} />}<span style={{ marginLeft: "auto" }}><Icon name="filter" size={14} color={c.text3} /></span>
      </div>
      {state !== "none" && (
        <div data-a="ext.item" style={{ display: "flex", gap: 11, padding: "9px 12px", background: c.selection }}>
          <div style={{ width: 42, height: 42, display: "grid", placeItems: "center", flex: "none" }}><Mark size={42} /></div>
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ fontWeight: 650 }}>CodeMCP</div>
            <div data-crop style={{ color: c.text2, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{ABOUT}</div>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", height: 24, fontWeight: 600, color: c.text2 }}>Mew{state === "installed" ? <Icon name="settings-gear" size={15} /> : <InstallButton a="ext.itemInstall" state={state} small theme={theme} />}</div>
          </div>
        </div>
      )}
    </Bar>
  );
};

/** The Marketplace page of CodeMCP, an editor tab. Anchors: `ext.title`, `ext.install`. */
export const ExtensionPage = ({ state, theme }: { state: InstallState; theme: ThemeName }) => {
  const c = themes[theme];
  return (
    <div style={{ position: "absolute", inset: 0, padding: "30px 40px", background: c.editor, color: c.text, font: `450 14px/21px ${font.ui}` }}>
      <div style={{ display: "flex", gap: 28 }}>
        <Mark size={124} />
        <div style={{ flex: 1 }}>
          <div data-a="ext.title" style={{ width: "fit-content", font: `650 28px/34px ${font.ui}` }}>CodeMCP</div>
          <div style={{ color: c.text2, margin: "3px 0 8px" }}>Mew</div>
          <div style={{ maxWidth: 540 }}>{ABOUT}</div>
          <div style={{ display: "flex", gap: 8, marginTop: 14 }}><InstallButton a="ext.install" state={state} theme={theme} />{state === "installed" && <Button label="Uninstall" trail="chevron-down" theme={theme} />}</div>
        </div>
      </div>
      <div style={{ display: "flex", gap: 24, margin: "28px 0 24px", borderBottom: `1px solid ${c.line}`, font: `600 12.5px/34px ${font.ui}`, color: c.text3 }}><span style={{ color: c.text, boxShadow: `inset 0 -2px ${c.info}` }}>Details</span><span>Features</span><span>Changelog</span></div>
      <div style={{ maxWidth: 680, font: `450 15px/24px ${font.ui}` }}>Connect ChatGPT, Claude or any other AI client to the project you have open in VS Code. It can read and search your code, make edits, run commands and tests, use Git and debug, all through your editor, and every change waits for your approval first.</div>
    </div>
  );
};

// ---- CodeMCP --------------------------------------------------------------------------------------------------------------------

const InfoRow = ({ a, label, value, ready, waiting, theme }: { a: string; label: string; value: string; ready?: boolean; waiting?: boolean; theme: ThemeName }) => {
  const { hover } = useTouch(a);
  const c = themes[theme];
  return (
    <div data-a={a} style={{ display: "flex", flexWrap: waiting ? "wrap" : "nowrap", columnGap: 12, whiteSpace: "nowrap", alignItems: "center", justifyContent: "space-between", minHeight: 32, boxSizing: "border-box", margin: "0 12px", padding: waiting ? "5px 4px" : "0 4px", borderBottom: `1px solid ${c.line}`, background: hover ? c.raised : undefined }}>
      <span style={{ width: waiting ? "100%" : undefined }}>{label}</span>
      <span style={{ marginLeft: "auto" }}>{waiting ? <Badge tone="warn" icon="bell" label={`${value} · 1 approval waiting`} theme={theme} /> : <Badge tone={ready ? "ok" : "neutral"} icon={ready ? "pass" : undefined} label={value} theme={theme} />}</span>
    </div>
  );
};

/**
 * CodeMCP's own view. `state`: this window is active, no window is, or `other` is the active workspace.
 * `asking` says where an approval waits. Anchors: `side.workspace`, `side.state`, `side.activate`, `side.deactivate`, `side.openCc`,
 * `side.gateway`, `side.authentication`, `side.permissions`, `side.operations`. The rows Subagent and Camoufox are left out.
 */
export const CodeMcpSidebar = ({ folder, state, other, auth = "Bearer", asking, focusActivate, theme }: {
  folder: string; state: "inactive" | "active" | "elsewhere"; other?: string; auth?: "Bearer" | "OAuth + Bearer"; asking?: "operations" | "authentication"; focusActivate?: boolean; theme: ThemeName;
}) => {
  const c = themes[theme];
  const open = useTouch("side.openCc");
  return (
    <Bar title="CodeMCP" theme={theme}>
      <div style={{ display: "flex", alignItems: "center", gap: 9, height: 32, margin: "0 12px", padding: "0 4px", borderBottom: `1px solid ${c.line}`, fontWeight: 650 }}>
        <Mark size={22} />CodeMCP
        <span data-a="side.openCc" style={{ marginLeft: "auto", display: "grid", placeItems: "center", width: 24, height: 24, borderRadius: 5, background: open.hover ? c.raised : undefined, transform: open.down ? "scale(0.9)" : undefined }}><Icon name="layout" size={16} /></span>
        <Icon name="ellipsis" size={16} color={c.text2} />
      </div>
      <div style={{ padding: "11px 16px 5px", font: `600 11.5px/16px ${font.ui}`, color: c.text3 }}>Workspace</div>
      <div data-a="side.workspace" style={{ margin: "0 12px", padding: "2px 4px 6px" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, font: `650 14.5px/22px ${font.ui}` }}><Icon name="folder" size={16} color={c.text2} />{folder}{state === "active" && <span data-a="side.deactivate" style={{ marginLeft: "auto", display: "flex" }}><Icon name="circle-slash" size={15} color={c.text3} /></span>}</div>
        <div data-a="side.state" style={{ width: "fit-content", marginLeft: 24 }}>
          {state === "active" ? <Badge tone="ok" icon="pass" label="Active in this window" theme={theme} /> : <Badge tone="neutral" label={state === "elsewhere" ? `Active in ${other}` : "Not active"} theme={theme} />}
        </div>
      </div>
      {state !== "active" && <div style={{ display: "grid", padding: "0 14px 8px" }}><Button a="side.activate" label="Activate here" look="primary" focus={focusActivate} theme={theme} /></div>}
      <InfoRow a="side.gateway" label="Gateway" value="Ready" ready theme={theme} />
      <InfoRow a="side.authentication" label="Authentication" value={auth} waiting={asking === "authentication"} theme={theme} />
      <InfoRow a="side.permissions" label="Permissions" value="Ask for Approval" theme={theme} />
      <InfoRow a="side.operations" label="Operations" value="0 running" waiting={asking === "operations"} theme={theme} />
    </Bar>
  );
};
