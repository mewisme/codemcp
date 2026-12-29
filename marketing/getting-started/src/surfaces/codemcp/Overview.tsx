import { themes, type ThemeName } from "../../lib/design";
import { Icon } from "../../ui/Icon";
import { Button } from "../vscode/controls";
import { Head, Heading, Row, StateCard, Status, text } from "./kit";

/** Control Center → Overview. Without an active workspace it opens with the card that says so. Anchors: `card`, `activate`, `mode`, `operations`. */
export const Overview = ({ theme, workspace = "task-board", active }: { theme: ThemeName; workspace?: string; active: boolean }) => {
  const c = themes[theme], more = <Icon name="chevron-right" size={15} color={c.text3} />;
  return (
    <>
      <Head theme={theme} title="Overview" aside={<Button theme={theme} label="Workspace actions" trail="chevron-down" />} />
      {!active && (
        <StateCard a="card" theme={theme} icon="folder" tone="warn" title={workspace} detail="No workspace is active, so MCP clients cannot use tools yet.">
          <Button a="activate" theme={theme} look="primary" icon="target" label="Activate here" />
        </StateCard>
      )}
      <Heading theme={theme} aside={<Button theme={theme} look="link" icon="arrow-right" label="All operations" />}>In progress</Heading>
      <Row a="operations" theme={theme} first icon="pulse" title="Operations"><Status theme={theme} tone="neutral" icon="circle-large-outline" label="Nothing running" />{more}</Row>
      <Heading theme={theme}>Workspace access</Heading>
      <Row a="mode" theme={theme} first icon="shield" title="Ask for Approval" detail="Reads run. Every change, command, web action and control asks you first."><span style={{ ...text.small, color: c.text3 }}>Permissions</span>{more}</Row>
      <Row theme={theme} icon="link" title="Local MCP" detail="No listening socket and no token. Turn it on for local MCP clients; the tunnels and OAuth do not need it."><Status theme={theme} tone="neutral" icon="circle-large-outline" label="Off" />{more}</Row>
      <Heading theme={theme}>Environment</Heading>
      <Row theme={theme} first icon="terminal" title="Runtimes" detail="Python 3.14.7, Bun 1.5.0 available."><Status theme={theme} tone="ok" icon="pass" label="Ready" />{more}</Row>
      <Row theme={theme} icon="browser" title="Browser" detail="Camoufox · No active sessions"><Status theme={theme} tone="ok" icon="browser" label="Available" />{more}</Row>
    </>
  );
};
