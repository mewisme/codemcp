import { useVideoConfig } from "remotion";
import { T, shot } from "./lib/timeline.ts";
import type { Tracks } from "./lib/tracks.ts";
import { Line } from "./type/Line.tsx";

const LAMP = "#F6E6CF";

/** Every word the film itself says. A title that ends with its shot is cut with it. */
export function Titles({ f, tracks }: { f: number; tracks: Tracks }) {
  const { width: W, height: H } = useVideoConfig();
  const row = tracks.homes?.[f];
  return (
    <>
      <Line f={f} from={T.titleOrder} to={T.titleTwice + 8} x={1010} y={250} size={104} ink={LAMP} rows={["One order."]} />
      <Line f={f} from={T.titleTwice} cut={shot("twice").to} x={1010} y={250} size={104} ink={LAMP} rows={["Charged twice."]} />

      <Line f={f} from={666} to={786} x={520} y={96} size={60} rows={["Your project"]} ink={LAMP} />
      <Line f={f} from={690} to={786} x={1240} y={96} size={60} rows={["Your AI"]} ink={LAMP} />
      <Line
        f={f} from={T.titleConnect} to={1006} x={960} y={62} size={66} align="center"
        rows={["CodeMCP connects your AI to the", "project you have open in VS Code."]}
      />

      <Line f={f} from={T.titleEditor} to={T.titleEditorOut} x={960} y={92} size={76} align="center" rows={["It reads your editor, unsaved changes included."]} />

      <Line f={f} from={T.titleKey} cut={shot("stamp").to} x={960} y={840} size={104} align="center" rows={["A new key on every retry."]} />

      <Line f={f} from={T.titleSay} to={T.titleSayOut} x={900} y={300} size={104} rows={["Nothing changes", "until you say so."]} />
      <Line f={f} from={T.titleSay + 22} to={T.titleSayOut} x={904} y={560} size={48} style={{ letterSpacing: "-0.01em" }} rows={["Ask for Approval is the default mode."]} />

      <Line f={f} from={T.titleOnce} cut={shot("once").to} x={960} y={300} size={230} ink={LAMP} rows={["Once."]} />

      {(["ChatGPT", "Claude", "Any MCP client"] as const).map((name, i) => {
        const from = [T.client1, T.client2, T.client3][i] as number;
        const next = [T.client2, T.client3][i];
        return <Line key={name} f={f} from={from} to={next} cut={next ? undefined : shot("any").to} x={960} y={90} size={92} align="center" rows={[name]} />;
      })}

      {(["Local", "WSL", "SSH", "Dev Containers"] as const).map((name, i) => {
        const at = row?.[`home${i as 0 | 1 | 2 | 3}`];
        if (!at) return null;
        const [[x0], [x1], , [, y]] = at.quad;
        const from = [T.home1 - 24, T.home2, T.home3, T.home4][i] as number;
        return <Line key={name} f={f} from={from} cut={shot("homes").to} x={((x0 + x1) / 2) * W} y={y * H} size={50} align="center" rows={[name]} ink={LAMP} />;
      })}
      <Line f={f} from={T.titleWorkspace} cut={shot("homes").to} x={960} y={190} size={104} align="center" ink={LAMP} rows={["Only the workspace you choose."]} />
    </>
  );
}
