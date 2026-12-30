# CodeMCP films

The launch film (`launch/`, one package per revision) and the getting-started tutorial. Each is its own [Remotion](https://remotion.dev) package in the root pnpm workspace. The product build
uses none of them.

| Folder | Package | What |
|---|---|---|
| [`launch/revision-01/`](launch/revision-01/README.md) | `codemcp-film-revision-01` | "Keep the keys", the 75-second launch film. Published earlier: <https://youtu.be/bZFc7Q0v4Qk> |
| [`launch/revision-02/`](launch/revision-02/README.md) | `codemcp-film-revision-02` | "Once", a 75.6-second film: Blender world, live interface, recorded instruments. Published: <https://youtu.be/71zWcGyt2Cw> (the video the READMEs link) |
| [`getting-started/`](getting-started/README.md) | `codemcp-getting-started` | "From chat to a working feature", the tutorial of about eight and a half minutes, rendered with music only and with a voice-over. Published: <https://youtu.be/dvyUQpAX8Hc> |
| `shared/` | none | `qa.mts`, the technical check of a rendered film |

## Rendering

Install once at the repository root with `pnpm install --frozen-lockfile`. `ffmpeg` and `ffprobe` must be on `PATH`.

**Revision 01**

```sh
cd marketing/launch/revision-01
pnpm render:preview    # out/codemcp-launch-1080p60.mp4
pnpm render:master     # out/codemcp-launch-4k60.mp4
pnpm qa                # checks both files
```

**Revision 02** renders its plates in Blender first; its [README](launch/revision-02/README.md) has every step.

```sh
cd marketing/launch/revision-02
pnpm render:preview    # out/codemcp-once-1080p60.mp4
pnpm render:master     # out/codemcp-once-4k60.mp4
pnpm qa
```

**Getting started** builds its sound in Python first; its [README](getting-started/README.md) has every step.

```sh
cd marketing/getting-started
pnpm render:master     # out/codemcp-getting-started-1080p60.mp4
pnpm qa
```

Rendered videos go to each package's `out/` folder, which is not committed.
