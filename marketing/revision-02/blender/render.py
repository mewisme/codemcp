"""Renders shots: blender -b --python blender/render.py -- <shot|all> [options]

--height 1080|2160   plate height (default 1080)
--frames a,b,c       only these film frames; a-b for a range
--samples n          EEVEE samples per pixel (default 48)
--engine cycles      path-traced plates instead of EEVEE
--tracks             only write the camera tracks (no rendering)
--save               write the editable scene to blender/scenes/<shot>.blend
--force              render frames that exist already

Every animated value is baked to keyframes, so the saved scenes are ordinary, editable Blender files and motion blur is real.
Plates go to plates/<height>/<shot>/<frame>.jpg, mattes of the interface slabs to <frame>.matte.png, tracks to public/tracks.
"""

import argparse
import gzip
import json
import re
import sys
import time
from pathlib import Path

import bpy
from bpy_extras.object_utils import world_to_camera_view
from mathutils import Vector

sys.path.insert(0, str(Path(__file__).resolve().parent))
import shots as S  # noqa: E402
import world as W  # noqa: E402

args = argparse.ArgumentParser()
args.add_argument("shot")
args.add_argument("--height", type=int, default=1080)
args.add_argument("--frames")
args.add_argument("--samples", type=int, default=48)
args.add_argument("--engine", default="eevee")
args.add_argument("--tracks", action="store_true")
args.add_argument("--save", action="store_true")
args.add_argument("--force", action="store_true")
args.add_argument("--out")
args.add_argument("--view", default="Khronos PBR Neutral")
args.add_argument("--exposure", type=float, default=0.0)
A = args.parse_args(sys.argv[sys.argv.index("--") + 1 :])


def reset():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    sc = bpy.context.scene
    r = sc.render
    r.fps = W.FPS
    r.resolution_x, r.resolution_y, r.resolution_percentage = A.height * 16 // 9, A.height, 100
    r.use_motion_blur = True
    r.motion_blur_shutter = 0.5
    r.dither_intensity = 1.0
    sc.view_settings.view_transform = A.view
    sc.view_settings.exposure = A.exposure
    if A.engine == "cycles":
        r.engine = "CYCLES"
        p = bpy.context.preferences.addons["cycles"].preferences
        p.compute_device_type = "OPTIX"
        p.get_devices()
        for d in p.devices:
            d.use = d.type == "OPTIX"
        sc.cycles.device = "GPU"
        sc.cycles.samples = A.samples
        sc.cycles.use_denoising = True
        r.use_persistent_data = True
    else:
        r.engine = "BLENDER_EEVEE"
        e = sc.eevee
        e.taa_render_samples = A.samples
        e.use_raytracing = True
        e.ray_tracing_options.resolution_scale = "1"
        e.use_fast_gi = True
        e.fast_gi_method = "GLOBAL_ILLUMINATION"
        e.fast_gi_ray_count = 3
        e.fast_gi_step_count = 12
        e.motion_blur_steps = 1
        e.shadow_ray_count = 2
        e.shadow_step_count = 8
        e.shadow_pool_size = "2048"  # MB; at 4K the default drops shadows of the lamp-lit row
    return sc


def animated():
    """(owner, property) pairs that a shot may drive."""
    for o in bpy.context.scene.objects:
        yield from ((o, "location"), (o, "rotation_euler"), (o, "hide_render"))
        if o.type == "LIGHT":
            yield from ((o.data, "energy"), (o.data, "color"))
        if o.type == "CAMERA":
            yield from ((o.data, "lens"), (o.data.dof, "focus_distance"), (o.data.dof, "aperture_fstop"))
    w = bpy.context.scene.world
    if w:
        yield w.node_tree.nodes["Background"].inputs[1], "default_value"
        yield w.node_tree.nodes["Tint"].inputs[1], "default_value"
    m = bpy.data.materials.get("bloom")
    if m:
        yield m.node_tree.nodes["Front"].outputs[0], "default_value"


def read(o, p):
    v = getattr(o, p)
    return tuple(round(x, 7) for x in v) if hasattr(v, "__len__") else v


def bake(update, a, b):
    """Keyframes only for what really changes. Returns the frames on which nothing moved since the frame before."""
    pairs = list(animated())
    rows = []
    for f in range(a - 1, b + 1):
        update(f)
        rows.append([read(o, p) for o, p in pairs])
    still = {a + i for i in range(1, b - a) if rows[i] == rows[i + 1] == rows[i + 2]} if b - a > 2 else set()
    for k, (o, p) in enumerate(pairs):
        col = [r[k] for r in rows]
        if all(v == col[0] for v in col):
            setattr(o, p, col[0])
            continue
        for i, v in enumerate(col):
            if 0 < i < len(col) - 1 and v == col[i - 1] == col[i + 1]:
                continue
            setattr(o, p, v)
            o.keyframe_insert(p, frame=a - 1 + i)
    for act in bpy.data.actions:
        for layer in act.layers:
            for strip in layer.strips:
                for bag in strip.channelbags:
                    for c in bag.fcurves:
                        for kp in c.keyframe_points:
                            kp.interpolation = "LINEAR"
    return still


def quad(sc, o):
    x0, x1, z0, z1, d = o["face"]
    out = []
    for x, z in ((x0, z1), (x1, z1), (x1, z0), (x0, z0)):
        v = world_to_camera_view(sc, sc.camera, o.matrix_world @ Vector((x, z, d)))
        if v.z <= 0.05:
            return None
        out.append([round(v.x, 6), round(1 - v.y, 6)])
    return out


def defocus(sc, o):
    """Circle of confusion at the slab, pixels at 1080p."""
    cam = sc.camera
    x0, x1, z0, z1, d = o["face"]
    c = o.matrix_world @ Vector(((x0 + x1) / 2, (z0 + z1) / 2, d))
    dist = -(cam.matrix_world.inverted() @ c).z
    f, n, s = cam.data.lens / 1000, cam.data.dof.aperture_fstop, cam.data.dof.focus_distance
    if dist <= 0 or s <= f:
        return 0
    coc = f * f / (n * (s - f)) * abs(dist - s) / dist  # metres on the sensor
    return round(coc / 0.036 * 1920 / 2, 3)


def matte_pass(sc, path):
    """White where a slab face is visible, black elsewhere: lets objects pass in front of the interface."""
    vl = sc.view_layers[0]
    white = bpy.data.materials.get("matte-white") or bpy.data.materials.new("matte-white")
    black = bpy.data.materials.get("matte-black") or bpy.data.materials.new("matte-black")
    for m, v in ((white, 1), (black, 0)):
        m.use_nodes = True
        nt = m.node_tree
        if not nt.nodes.get("E"):
            nt.nodes.clear()
            e = nt.nodes.new("ShaderNodeEmission")
            e.name = "E"
            e.inputs[0].default_value = (v, v, v, 1)
            nt.links.new(e.outputs[0], nt.nodes.new("ShaderNodeOutputMaterial").inputs[0])
    saved = []
    for o in sc.objects:
        if o.type in {"MESH", "CURVE", "FONT"}:
            for sl in o.material_slots:
                saved.append((sl, sl.material))
                sl.material = white if o.get("surface") else black
    bg = sc.world.node_tree.nodes["Background"].inputs[1]
    sc.render.image_settings.file_format = "PNG"
    sc.render.image_settings.color_mode = "BW"
    keep = (sc.view_settings.view_transform, sc.view_settings.exposure, sc.eevee.taa_render_samples, sc.eevee.use_raytracing)
    sc.view_settings.exposure = 0
    sc.view_settings.view_transform = "Raw"
    sc.eevee.taa_render_samples, sc.eevee.use_raytracing = 16, False
    out = next(n for n in sc.world.node_tree.nodes if n.type == "OUTPUT_WORLD")
    sc.world.node_tree.links.remove(out.inputs[0].links[0])
    sc.render.filepath = str(path)
    bpy.ops.render.render(write_still=True)
    sc.world.node_tree.links.new(sc.world.node_tree.nodes["Background"].outputs[0], out.inputs[0])
    for sl, m in saved:
        sl.material = m
    sc.view_settings.view_transform = keep[0]
    sc.view_settings.exposure = keep[1]
    sc.eevee.taa_render_samples, sc.eevee.use_raytracing = keep[2:]
    del vl, bg


def frames_of(a, b):
    if not A.frames:
        return list(range(a, b))
    r = []
    for part in A.frames.split(","):
        lo, _, hi = part.partition("-")
        r += range(int(lo), int(hi or lo) + 1)
    return [f for f in r if a <= f < b]


for shot in W.FILM["shots"]:
    if A.shot not in ("all", shot["id"]):
        continue
    a, b = shot["from"], shot["to"]
    todo = frames_of(a, b)
    if not todo and not A.tracks:
        continue
    sc = reset()
    update = S.SHOTS[shot["id"]](W.library())
    still = bake(update, a, b)
    sc.frame_start, sc.frame_end = a, b - 1
    faces = [o for o in sc.objects if o.get("surface")]
    # only the flight through the housing puts anything in front of the interface
    mattes = faces if shot["id"] == "piece" else []
    if not A.frames or A.tracks:
        tracked = faces + [o for o in sc.objects if o.get("track")]
        track = {}
        for f in range(a, b):
            sc.frame_set(f)
            row = {}
            for o in tracked:
                q = quad(sc, o)
                if q:
                    row[o.get("surface") or o["track"]] = {"quad": q, "blur": defocus(sc, o)}
            track[f] = row
        tp = W.ROOT / "public" / "tracks" / f"{shot['id']}.json"
        tp.parent.mkdir(parents=True, exist_ok=True)
        tp.write_text(json.dumps(track, separators=(",", ":")))
    if A.save:
        sp = W.ROOT / "blender" / "scenes" / f"{shot['id']}.blend"
        sp.parent.mkdir(parents=True, exist_ok=True)
        sc.frame_set(a)
        bpy.ops.file.pack_all()
        sc.render.filepath = "//out/"
        bpy.ops.wm.save_as_mainfile(filepath=str(sp), compress=False)
        # Blender remembers the last folder of its file browser: this machine's, so it is blanked before the scene is shared.
        raw = re.sub(rb"[A-Z]:\\Users\\[ -~]+", lambda m: bytes(len(m[0])), sp.read_bytes())
        sp.write_bytes(gzip.compress(raw, 9, mtime=0))
    if A.tracks:
        print("TRACK", shot["id"], flush=True)
        continue
    base = Path(A.out) if A.out else W.ROOT / "plates" / str(A.height)
    out = base / shot["id"]
    out.mkdir(parents=True, exist_ok=True)
    t0, done = time.time(), 0
    sc.frame_set(max(a, (todo or [a])[0] - 1))
    bpy.context.view_layer.update()
    for f in todo:
        jpg, matte = out / f"{f:04d}.jpg", out / f"{f:04d}.matte.png"
        if jpg.exists() and (matte.exists() or not mattes) and not A.force:
            continue
        prev = out / f"{f - 1:04d}.jpg"
        if f in still and prev.exists() and not A.frames:
            jpg.write_bytes(prev.read_bytes())
            if mattes:
                matte.write_bytes((out / f"{f - 1:04d}.matte.png").read_bytes())
            continue
        sc.frame_set(f)
        im = sc.render.image_settings
        im.file_format, im.color_mode, im.quality = "JPEG", "RGB", 97
        sc.render.filepath = str(jpg)
        bpy.ops.render.render(write_still=True)
        if mattes:
            matte_pass(sc, matte)
        done += 1
        if done % 60 == 0:
            print("PROGRESS", shot["id"], f, round((time.time() - t0) / done, 2), "s/frame", flush=True)
    print("SHOT", shot["id"], done, "frames", round(time.time() - t0, 1), "s", flush=True)
