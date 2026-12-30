"""Geometry, materials, light and camera helpers of the film's one world. Runs inside Blender."""

import json
import math
import random
from pathlib import Path

import bpy
from mathutils import Euler, Matrix, Vector

ROOT = Path(__file__).resolve().parent.parent
FILM = json.loads((ROOT / "timeline.json").read_text())
T = FILM["cues"]
FPS = FILM["fps"]
UNIT = 0.05  # one unit of the 100-unit brand grid


def srgb(h):
    f = lambda c: c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4
    return tuple(f(int(h[i : i + 2], 16) / 255) for i in (0, 2, 4))


# ---------------------------------------------------------------- materials

def material(name, col, rough=0.5, metal=0.0, coat=0.0, bump=0.0, scale=60, trans=0.0, vary=0.0, spec=0.5):
    m = bpy.data.materials.get(name)
    if m:
        return m
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree
    b = nt.nodes["Principled BSDF"]
    b.inputs["Base Color"].default_value = (*col, 1)
    b.inputs["Roughness"].default_value = rough
    b.inputs["Metallic"].default_value = metal
    b.inputs["Coat Weight"].default_value = coat
    b.inputs["Transmission Weight"].default_value = trans
    b.inputs["Specular IOR Level"].default_value = spec
    if bump or vary:
        tc = nt.nodes.new("ShaderNodeTexCoord")
        n = nt.nodes.new("ShaderNodeTexNoise")
        n.inputs["Scale"].default_value = scale
        n.inputs["Detail"].default_value = 8
        n.inputs["Roughness"].default_value = 0.6
        nt.links.new(tc.outputs["Object"], n.inputs["Vector"])
        if bump:
            u = nt.nodes.new("ShaderNodeBump")
            u.inputs["Strength"].default_value = bump
            u.inputs["Distance"].default_value = 0.01
            nt.links.new(n.outputs["Fac"], u.inputs["Height"])
            nt.links.new(u.outputs["Normal"], b.inputs["Normal"])
        if vary:
            big = nt.nodes.new("ShaderNodeTexNoise")
            big.inputs["Scale"].default_value = 1.7
            big.inputs["Detail"].default_value = 5
            nt.links.new(tc.outputs["Object"], big.inputs["Vector"])
            mix = nt.nodes.new("ShaderNodeMix")
            mix.data_type = "RGBA"
            mix.inputs["A"].default_value = (*[c * (1 - vary) for c in col], 1)
            mix.inputs["B"].default_value = (*[min(1, c * (1 + vary)) for c in col], 1)
            nt.links.new(big.outputs["Fac"], mix.inputs["Factor"])
            nt.links.new(mix.outputs["Result"], b.inputs["Base Color"])
    return m


def library():
    return {
        "bone": material("bone", srgb("F1ECE3"), 0.36, coat=0.12, bump=0.05, scale=40, vary=0.03),
        "clay": material("clay", srgb("C6613F"), 0.6, bump=0.28, scale=55, vary=0.07),
        "table": material("table", srgb("D9D0C4"), 0.82, bump=0.14, scale=90, vary=0.03),
        "brass": material("brass", srgb("DDA955"), 0.17, metal=1, bump=0.015, scale=30),
        "iron": material("iron", srgb("2A2522"), 0.42, bump=0.05),
        "slab": paper(),
        "slate": material("slate", srgb("4B4A48"), 0.5, bump=0.25, scale=35, vary=0.12),
        "walnut": walnut(),
        "steel": material("steel", srgb("C9C6C0"), 0.3, metal=1, bump=0.03, scale=12),
        "stone": material("stone", srgb("B9AE9D"), 0.7, bump=0.4, scale=22, vary=0.12),
        "ink": material("ink", srgb("241F1B"), 0.5),
    }


def paper():
    m = material("slab", srgb("FDFBF7"), 0.6, spec=0.25)
    b = m.node_tree.nodes["Principled BSDF"]
    b.inputs["Emission Color"].default_value = (*srgb("FFF9F0"), 1)
    b.inputs["Emission Strength"].default_value = 0.0
    return m


def walnut():
    m = material("walnut", srgb("7A4E30"), 0.42, coat=0.2)
    nt = m.node_tree
    if nt.nodes.get("Wood"):
        return m
    b = nt.nodes["Principled BSDF"]
    tc = nt.nodes.new("ShaderNodeTexCoord")
    mp = nt.nodes.new("ShaderNodeMapping")
    mp.inputs["Scale"].default_value = (0.45, 7, 3)
    w = nt.nodes.new("ShaderNodeTexNoise")
    w.name = "Wood"
    w.inputs["Scale"].default_value = 2.2
    w.inputs["Detail"].default_value = 9
    w.inputs["Distortion"].default_value = 1.4
    r = nt.nodes.new("ShaderNodeValToRGB")
    r.color_ramp.elements[0].position = 0.32
    r.color_ramp.elements[0].color = (*srgb("4A2C1A"), 1)
    r.color_ramp.elements[1].position = 0.7
    r.color_ramp.elements[1].color = (*srgb("9A6840"), 1)
    nt.links.new(tc.outputs["Object"], mp.inputs["Vector"])
    nt.links.new(mp.outputs["Vector"], w.inputs["Vector"])
    nt.links.new(w.outputs["Fac"], r.inputs["Fac"])
    nt.links.new(r.outputs["Color"], b.inputs["Base Color"])
    return m


# ---------------------------------------------------------------- geometry

def _q(p0, p1, p2, n=20):
    return [
        tuple((1 - t) ** 2 * a + 2 * (1 - t) * t * b + t * t * c for a, b, c in zip(p0, p1, p2))
        for t in [(i + 1) / n for i in range(n)]
    ]


# The official monogram outline (codemcp-solid, 100-unit grid), split along the line where the C's foot meets the M.
C_OUTLINE = (
    [(24, 18), (46, 18), (46, 34), (29, 34)]
    + _q((29, 34), (20, 34), (20, 43)) + [(20, 57)] + _q((20, 57), (20, 66), (29, 66)) + [(31, 66)]
    + _q((31, 66), (34, 66), (36.5, 62)) + [(44, 82), (24, 82)] + _q((24, 82), (4, 82), (4, 62)) + [(4, 38)]
    + _q((4, 38), (4, 18), (24, 18))[:-1]
)
M_OUTLINE = [(36.5, 62), (57, 32), (69, 51), (82, 32), (96, 56), (96, 82), (79, 61), (69, 78), (57, 61), (44, 82)]


def link(o):
    bpy.context.scene.collection.objects.link(o)
    return o


def solid(name, pts, mat, depth=1.5, bevel=0.02):
    """An extruded, bevelled outline standing on z = 0, facing -y."""
    cu = bpy.data.curves.new(name, "CURVE")
    cu.dimensions = "2D"
    cu.fill_mode = "BOTH"
    sp = cu.splines.new("POLY")
    sp.points.add(len(pts) - 1)
    for i, (x, y) in enumerate(pts):
        sp.points[i].co = ((x - 50) * UNIT, (82 - y) * UNIT, 0, 1)
    sp.use_cyclic_u = True
    cu.extrude = depth / 2 - bevel
    cu.bevel_depth = bevel
    cu.bevel_resolution = 6
    cu.offset = -bevel
    cu.materials.append(mat)
    o = link(bpy.data.objects.new(name, cu))
    o.rotation_euler = (math.radians(90), 0, 0)
    return o


def lathe(name, prof, mat, loc=(0, 0, 0), seg=160, parent=None):
    """Surface of revolution. `prof` runs from the bottom centre outwards and up."""
    vs, fs, n = [], [], len(prof)
    for s in range(seg):
        a = 2 * math.pi * s / seg
        vs += [(r * math.cos(a), r * math.sin(a), z) for r, z in prof]
    for s in range(seg):
        t = (s + 1) % seg
        fs += [(s * n + i, t * n + i, t * n + i + 1, s * n + i + 1) for i in range(n - 1)]
    me = bpy.data.meshes.new(name)
    me.from_pydata(vs, [], fs)
    me.materials.append(mat)
    o = link(bpy.data.objects.new(name, me))
    w = o.modifiers.new("weld", "WELD")
    w.merge_threshold = 1e-5
    me.polygons.foreach_set("use_smooth", [True] * len(me.polygons))
    me.set_sharp_from_angle(angle=math.radians(38))
    o.location = loc
    o.parent = parent
    return o


def rounded(r, z0, z1, e, n=5):
    """Profile of a disc edge with rounded corners."""
    lo = [(r - e + e * math.sin(a), z0 + e - e * math.cos(a)) for a in [i * math.pi / 2 / n for i in range(n + 1)]]
    hi = [(r - e + e * math.cos(a), z1 - e + e * math.sin(a)) for a in [i * math.pi / 2 / n for i in range(n + 1)]]
    return lo + hi


def bell(mats, loc, scale=1.0):
    """A counter bell. Returns (root, plunger)."""
    root = link(bpy.data.objects.new("bell", None))
    root.location = loc
    root.scale = (scale,) * 3
    lathe("bell-base", [(0, 0)] + rounded(0.62, 0, 0.11, 0.02) + [(0.2, 0.115), (0.2, 0.22), (0, 0.22)], mats["iron"], parent=root)
    dome = [(0.6 * math.cos(a), 0.225 + 0.47 * math.sin(a) ** 0.92) for a in [i * math.pi / 2 / 40 for i in range(1, 40)]]
    inner = [(r * 0.96, z - 0.02) for r, z in reversed(dome)]
    lip = [(0.61, 0.185), (0.645, 0.18), (0.655, 0.19), (0.65, 0.205), (0.62, 0.222)]
    lathe("bell-dome", inner + lip + dome + [(0.055, 0.695), (0.055, 0.7)], mats["brass"], parent=root)
    pl = lathe(
        "bell-plunger",
        [(0.035, 0.6), (0.035, 0.8), (0.05, 0.815), (0.1, 0.83)] + rounded(0.13, 0.83, 0.885, 0.02) + [(0.06, 0.893), (0, 0.895)],
        mats["brass"], parent=root,
    )
    return root, pl


def token(mats, loc, label="$48", mat="clay", radius=0.3):
    """A stamped clay disc: raised rim, printed lettering."""
    r = radius
    o = lathe(
        "token",
        [(0, -0.05 * r / 0.3)] + rounded(r, -0.05, 0.05, 0.018)
        + [(r * 0.86, 0.05), (r * 0.83, 0.044), (r * 0.815, 0.03), (0, 0.03)],
        mats[mat], loc,
    )
    if label:
        t = lettering(label, mats["ink"], r * 0.84, 0.005)
        t.parent = o
        t.location = (0, 0, 0.034)
    return o


def lettering(text, mat, size, depth, face="display"):
    cu = bpy.data.curves.new("text", "FONT")
    cu.body = text
    cu.size = size
    cu.align_x = "CENTER"
    cu.align_y = "CENTER"
    f = ROOT / "blender" / "fonts" / ("FunnelDisplay-Medium.ttf" if face == "display" else "JetBrainsMono-Medium.ttf")
    if f.exists():
        cu.font = bpy.data.fonts.load(str(f), check_existing=True)
    cu.extrude = depth
    cu.bevel_depth = min(0.004, depth / 3)
    cu.bevel_resolution = 3
    cu.materials.append(mat)
    return link(bpy.data.objects.new("text", cu))


def slab(name, w, h, mats, loc, yaw=0.0, tilt=0.0, radius=0.048, depth=0.14):
    """A standing blank tablet; its front face carries the interface surface `name`. `loc` is the bottom centre."""
    pts = []
    for cx, cy, a0 in ((w / 2 - radius, h - radius, 0), (-w / 2 + radius, h - radius, 90), (-w / 2 + radius, radius, 180), (w / 2 - radius, radius, 270)):
        pts += [(cx + radius * math.cos(math.radians(a0 + i * 9)), cy + radius * math.sin(math.radians(a0 + i * 9))) for i in range(11)]
    cu = bpy.data.curves.new(name, "CURVE")
    cu.dimensions = "2D"
    cu.fill_mode = "BOTH"
    sp = cu.splines.new("POLY")
    sp.points.add(len(pts) - 1)
    for i, (x, y) in enumerate(pts):
        sp.points[i].co = (x, y, 0, 1)
    sp.use_cyclic_u = True
    bev = 0.006
    cu.extrude = depth / 2 - bev
    cu.bevel_depth = bev
    cu.bevel_resolution = 3
    cu.offset = -bev
    cu.materials.append(mats["slab"])
    o = link(bpy.data.objects.new("slab-" + name, cu))
    o.location = loc
    o.rotation_euler = (math.radians(90) - tilt, 0, yaw)
    o["surface"] = name
    o["face"] = [-w / 2, w / 2, 0, h, depth / 2]
    return o


def table(mats, wall_y=None):
    """Seamless sweep: the table runs into a soft wall."""
    y1 = 26 if wall_y is None else wall_y
    prof = [(-40, 0), (y1 - 6, 0)] + [(y1 - 6 + 6 * math.sin(a), 6 - 6 * math.cos(a)) for a in [i * math.pi / 2 / 24 for i in range(1, 25)]] + [(y1, 40)]
    me = bpy.data.meshes.new("table")
    vs = [(x, y, z) for x in (-60, 60) for y, z in prof]
    n = len(prof)
    me.from_pydata(vs, [], [(i, n + i, n + i + 1, i + 1) for i in range(n - 1)])
    me.materials.append(mats["table"])
    me.polygons.foreach_set("use_smooth", [True] * len(me.polygons))
    return link(bpy.data.objects.new("table", me))


# ---------------------------------------------------------------- light

def look(o, target):
    o.rotation_euler = (Vector(target) - Vector(o.location)).to_track_quat("-Z", "Y").to_euler()


def studio_env():
    """A studio seen by reflections: a soft tall window front left, a low warm strip behind, darkness to the right."""
    import numpy as np

    img = bpy.data.images.get("studio")
    if img:
        return img
    w, h = 512, 256
    lon = (np.arange(w) + 0.5) / w * 2 * np.pi - np.pi  # 0 is +x in Blender's equirectangular mapping
    lat = (np.arange(h) + 0.5) / h * np.pi - np.pi / 2
    lon, lat = np.meshgrid(lon, lat)
    box = lambda v, c, half, soft: 1 / (1 + np.exp((np.abs((v - c + np.pi) % (2 * np.pi) - np.pi) - half) / soft))
    base = 0.55 + 0.55 * np.clip(np.sin(lat), 0, 1) - 0.25 * np.clip(-np.sin(lat), 0, 1)
    base *= 0.62 + 0.38 * np.cos(lon - 2.2)
    key = 5.5 * box(lon, 2.25, 0.34, 0.03) * box(lat, 0.62, 0.36, 0.03)
    strip = 2.6 * box(lon, -1.9, 0.5, 0.06) * box(lat, 0.35, 0.10, 0.03)
    dark = 1 - 0.8 * box(lon, 0.55, 0.42, 0.10)
    v = base * dark + key + strip
    px = np.ones((h, w, 4), dtype=np.float32)
    px[..., 0], px[..., 1], px[..., 2] = v, v, v
    img = bpy.data.images.new("studio", w, h, float_buffer=True)
    img.pixels.foreach_set(px.ravel())
    img.pack()
    return img


def world(color="DCE4EE", strength=0.55):
    w = bpy.data.worlds.new("world")
    bpy.context.scene.world = w
    w.use_nodes = True
    nt = w.node_tree
    bg = nt.nodes["Background"]
    env = nt.nodes.new("ShaderNodeTexEnvironment")
    env.image = studio_env()
    tint = nt.nodes.new("ShaderNodeVectorMath")
    tint.name = "Tint"
    tint.operation = "MULTIPLY"
    tint.inputs[1].default_value = srgb(color)
    nt.links.new(env.outputs[0], tint.inputs[0])
    nt.links.new(tint.outputs[0], bg.inputs[0])
    bg.inputs[1].default_value = strength
    return bg


def sun(direction, energy, color="FFE9D0", soft=1.2):
    l = bpy.data.lights.new("sun", "SUN")
    l.energy = energy
    l.color = srgb(color)
    l.angle = math.radians(soft)
    o = link(bpy.data.objects.new("sun", l))
    o.location = direction
    look(o, (0, 0, 0))
    return o


def lamp(loc, target, energy, size=0.6, color="FFC48A"):
    l = bpy.data.lights.new("lamp", "AREA")
    l.shape = "DISK"
    l.energy = energy
    l.size = size
    l.color = srgb(color)
    o = link(bpy.data.objects.new("lamp", l))
    o.location = loc
    look(o, target)
    return o


# ---------------------------------------------------------------- motion

def smooth(t):
    t = max(0.0, min(1.0, t))
    return t * t * t * (t * (6 * t - 15) + 10)


def out(t, p=3.0):
    t = max(0.0, min(1.0, t))
    return 1 - (1 - t) ** p


def ramp(f, a, b, ease=smooth):
    return ease(max(0.0, min(1.0, (f - a) / (b - a))))


def mix(a, b, t):
    if isinstance(a, (tuple, list, Vector)):
        return tuple(x + (y - x) * t for x, y in zip(a, b))
    return a + (b - a) * t


def fall(f, start, hit, z0, z1):
    """Free fall from rest: reaches z1 exactly on `hit`."""
    t = max(0.0, min(1.0, (f - start) / (hit - start)))
    return z0 + (z1 - z0) * t * t


# ---------------------------------------------------------------- camera

class Camera:
    def __init__(self, lens=58, fstop=0.35):
        d = bpy.data.cameras.new("camera")
        d.lens = lens
        d.sensor_width = 36
        d.clip_end = 300
        d.dof.use_dof = True
        d.dof.aperture_fstop = fstop
        d.dof.aperture_blades = 9
        self.o = link(bpy.data.objects.new("camera", d))
        bpy.context.scene.camera = self.o

    def set(self, loc, target, focus=None, lens=None, fstop=None, roll=0.0):
        d = self.o.data
        self.o.location = loc
        look(self.o, target)
        if roll:
            self.o.rotation_euler = (self.o.rotation_euler.to_matrix() @ Matrix.Rotation(roll, 3, "Z")).to_euler()
        if lens:
            d.lens = lens
        if fstop:
            d.dof.aperture_fstop = fstop
        fwd = self.o.rotation_euler.to_matrix() @ Vector((0, 0, -1))
        d.dof.focus_distance = max(0.05, (Vector(focus or target) - Vector(loc)).dot(fwd))
