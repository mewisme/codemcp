/** Serves plates/ to the Remotion renderer: node scripts/plates.ts [port] */
import { createReadStream, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../plates");

export function servePlates(port: number): Promise<Server> {
  const server = createServer((req, res) => {
    const file = join(root, normalize(decodeURIComponent((req.url ?? "/").split("?")[0] ?? "/")));
    try {
      if (!file.startsWith(root) || !/\.(jpg|png)$/.test(file)) throw new Error("not a plate");
      res.writeHead(200, {
        "content-type": file.endsWith("png") ? "image/png" : "image/jpeg",
        "content-length": statSync(file).size,
        "access-control-allow-origin": "*",
        "cache-control": "no-store",
      });
      createReadStream(file).pipe(res);
    } catch {
      res.writeHead(404, { "access-control-allow-origin": "*" }).end();
    }
  });
  return new Promise((ok, no) => {
    server.once("error", no);
    server.listen(port, "127.0.0.1", () => ok(server));
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.argv[2] ?? 4680);
  await servePlates(port);
  process.stdout.write(`plates on http://127.0.0.1:${port}\n`);
}
