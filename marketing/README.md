# CodeMCP product film

Each revision of the film is its own [Remotion](https://remotion.dev) package in the root pnpm workspace. The product build
uses none of them.

| Folder | Package | What |
|---|---|---|
| [`revision-01/`](revision-01/README.md) | `codemcp-film-revision-01` | "Keep the keys", the 75-second launch film. Published: <https://youtu.be/bZFc7Q0v4Qk> |
| [`revision-02/`](revision-02/README.md) | `codemcp-film-revision-02` | "Once", a 75.6-second film: Blender world, live interface, recorded instruments. Not published |
| `shared/` | none | `qa.mts`, the technical check of a rendered film |

## Rendering

Install once at the repository root with `pnpm install --frozen-lockfile`. `ffmpeg` and `ffprobe` must be on `PATH`.

**Revision 01**

```sh
cd marketing/revision-01
pnpm render:preview    # out/codemcp-launch-1080p60.mp4
pnpm render:master     # out/codemcp-launch-4k60.mp4
pnpm qa                # checks both files
```

**Revision 02** renders its plates in Blender first; its [README](revision-02/README.md) has every step.

```sh
cd marketing/revision-02
pnpm render:preview    # out/codemcp-once-1080p60.mp4
pnpm render:master     # out/codemcp-once-4k60.mp4
pnpm qa
```

Rendered videos go to each revision's `out/` folder, which is not committed.
