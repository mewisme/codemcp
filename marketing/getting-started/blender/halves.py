"""The two halves of the official monogram meet on a bone table. Started by plates.ts: -- <motion.json> <out> <frames>.

Light and table are balanced so that a level matte surface shows exactly its own colour: the table is the film's bone, the top of the
solids is the brand clay, and the last frame lies exactly under the flat mark.
"""

import json
import math
import sys
from pathlib import Path

import bpy
from mathutils import Matrix, Vector

score, out, only = sys.argv[sys.argv.index("--") + 1 :]
S = json.loads(Path(score).read_text())
UNIT = 0.05  # one unit of the 100-unit brand grid
DEPTH, BEVEL, AIR = 0.55, 0.03, 0.55
LENS = 135


def srgb(h):
    f = lambda c: c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4
    return (*(f(int(h[i : i + 2], 16) / 255) for i in (0, 2, 4)), 1)


def curve(p0, p1, p2, n=24):
    return [tuple((1 - t) ** 2 * a + 2 * (1 - t) * t * b + t * t * c for a, b, c in zip(p0, p1, p2)) for t in [(i + 1) / n for i in range(n)]]


# src/ui/monogram.ts HALVES, as points
C = (
    [(24, 18), (46, 18), (46, 34), (29, 34)] + curve((29, 34), (20, 34), (20, 43)) + [(20, 57)] + curve((20, 57), (20, 66), (29, 66))
    + [(31, 66)] + curve((31, 66), (34, 66), (36.5, 62)) + [(44, 82), (24, 82)] + curve((24, 82), (4, 82), (4, 62)) + [(4, 38)]
    + curve((4, 38), (4, 18), (24, 18))[:-1]
)
M = [(36.5, 62), (57, 32), (69, 51), (82, 32), (96, 56), (96, 82), (79, 61), (69, 78), (57, 61), (44, 82)]
MIDDLE = {"c": (25, 50), "m": (68, 58)}

bpy.ops.wm.read_factory_settings(use_empty=True)
sc = bpy.context.scene


def link(o):
    sc.collection.objects.link(o)
    return o


def matte(name, col):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    b = m.node_tree.nodes["Principled BSDF"]
    b.inputs["Base Color"].default_value = col
    b.inputs["Roughness"].default_value = 1
    b.inputs["Specular IOR Level"].default_value = 0
    return m


def solid(name, pts, mat):
    cu = bpy.data.curves.new(name, "CURVE")
    cu.dimensions, cu.fill_mode = "2D", "BOTH"
    sp = cu.splines.new("POLY")
    sp.points.add(len(pts) - 1)
    mx, my = MIDDLE[name]
    for p, (x, y) in zip(sp.points, pts):
        p.co = ((x - mx) * UNIT, (my - y) * UNIT, 0, 1)
    sp.use_cyclic_u = True
    cu.extrude, cu.bevel_depth, cu.bevel_resolution, cu.offset = DEPTH / 2 - BEVEL, BEVEL, 5, -BEVEL
    cu.materials.append(mat)
    return link(bpy.data.objects.new(name, cu))


clay = matte("clay", srgb("C6613F"))
parts = {"c": solid("c", C, clay), "m": solid("m", M, clay)}
me = bpy.data.meshes.new("table")
me.from_pydata([(-90, -90, 0), (90, -90, 0), (90, 90, 0), (-90, 90, 0)], [], [(0, 1, 2, 3)])
me.materials.append(matte("bone", srgb("EFE9DD")))
link(bpy.data.objects.new("table", me))

# Shade is the table seen by this warm sky alone; sky and sun add up to white on a level surface.
SKY = (0.52, 0.44, 0.37)
direction = Vector((-0.42, 0.5, 1)).normalized()
w = bpy.data.worlds.new("world")
sc.world = w
w.use_nodes = True
w.node_tree.nodes["Background"].inputs[0].default_value = (*SKY, 1)
w.node_tree.nodes["Background"].inputs[1].default_value = 1
sun = bpy.data.lights.new("sun", "SUN")
sun.energy = math.pi / direction.z
sun.color = [1 - c for c in SKY]
sun.angle = math.radians(15)
o = link(bpy.data.objects.new("sun", sun))
o.rotation_euler = direction.to_track_quat("Z", "Y").to_euler()

cam = bpy.data.cameras.new("camera")
cam.lens, cam.sensor_width, cam.clip_end = LENS, 36, 400
camera = link(bpy.data.objects.new("camera", cam))
sc.camera = camera
distance = (100 * UNIT * 1920 / S["grid"]) * LENS / 36
# The widest outline of a solid lies one bevel under its top.
target = Vector((0, 0, DEPTH - BEVEL))

for f, p in enumerate(S["poses"]):
    for name, ob in parts.items():
        q, (mx, my) = p[name], MIDDLE[name]
        ob.location = ((mx - 50 + q["x"]) * UNIT, (50 - my - q["y"]) * UNIT, DEPTH / 2 + AIR * p["lift"])
        ob.rotation_euler = (0, 0, -math.radians(q["turn"]))
        ob.keyframe_insert("location", frame=f)
        ob.keyframe_insert("rotation_euler", frame=f)
    turn = Matrix.Rotation(math.radians(-14 * p["tilt"]), 3, "Z") @ Matrix.Rotation(math.radians(38 * p["tilt"]), 3, "X")
    camera.location = target + turn @ Vector((0, 0, distance))
    camera.rotation_euler = turn.to_euler()
    camera.keyframe_insert("location", frame=f)
    camera.keyframe_insert("rotation_euler", frame=f)

r = sc.render
r.engine = "BLENDER_EEVEE"
r.fps = 60
r.resolution_x, r.resolution_y, r.resolution_percentage = 1920, 1080, 100
r.use_motion_blur, r.motion_blur_shutter = True, 0.5
r.dither_intensity = 0
sc.view_settings.view_transform = "Standard"
e = sc.eevee
e.taa_render_samples = 96
e.use_raytracing = True
e.ray_tracing_options.resolution_scale = "1"
e.use_fast_gi = True
e.fast_gi_method = "GLOBAL_ILLUMINATION"
e.shadow_ray_count, e.shadow_step_count = 3, 8
im = r.image_settings
im.file_format, im.color_mode, im.compression = "PNG", "RGB", 90

for f in [int(x) for x in only.split(",")] if only else range(S["last"] + 1):
    sc.frame_set(f)
    r.filepath = str(Path(out) / f"{f:04d}.png")
    bpy.ops.render.render(write_still=True)
