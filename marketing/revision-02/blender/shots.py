"""The twelve shots. Each builder sets its stage and returns update(f), f being the film frame."""

import math
import random

import bpy
from mathutils import Euler, Vector

from world import *

PX = 3.0 / 1080  # interface pixel to world units
W_CHAT, W_EDITOR, W_APPROVAL = 760 * PX, 1728 * PX, 1440 * PX
H = 3.0
SLAB_Y = 16.0
WALL = SLAB_Y + 9


SEAT = -0.012  # the docked piece bites into the seam a little, so no light passes between the two bevels

# ---------------------------------------------------------------- recurring actions

def tumble(o, f, hit, start, land, z_bell, spin=1.0, seed=0.0, face=0.1, fall_from=3.4, drop=30):
    """Token: free fall onto the plunger at `hit`, a hop to the side, a coin settling on the table at `land`."""
    hop = 26
    top = z_bell + 0.05
    r = 0.3
    if f <= hit:
        o.location = (*start, fall(f, hit - drop, hit, fall_from, top))
        o.rotation_euler = (0.05 * spin, 0.03, seed)
        return
    t = min(1.0, (f - hit) / hop)
    x, y = mix(start[0], land[0], t), mix(start[1], land[1], t)
    peak = 0.34
    z = top * (1 - t) + 0.05 * t + 4 * peak * t * (1 - t)
    if t < 1:
        o.location = (x, y, z)
        o.rotation_euler = (0.05 * spin + 0.5 * math.sin(math.pi * t) * spin, 0.9 * math.sin(math.pi * t * 0.9) * spin + 0.28 * t, seed + (face - seed) * t)
        return
    # Euler's disc: the tilt decays while its direction runs faster and faster, then it is simply still.
    s = min(1.0, (f - hit - hop) / 40)
    tilt = 0.28 * (1 - s) ** 1.6
    phase = 9 * (1 - (1 - s) ** 0.55) * math.pi
    e = Euler((tilt * math.sin(phase), tilt * math.cos(phase), face))
    o.location = (land[0], land[1], 0.05 + r * math.sin(tilt))
    o.rotation_euler = e


def ring(plunger, root, f, hits):
    """The plunger is pressed on contact and springs back; the bell body shivers."""
    z = rot = 0.0
    for h in hits:
        d = f - h
        if 0 <= d < 60:
            z -= 0.07 * math.exp(-d / 3.2) * math.cos(d * 0.55)
            rot += 0.008 * math.exp(-d / 12) * math.sin(d * 1.9)
    plunger.location.z = z
    root.rotation_euler = (rot, rot * 0.6, 0)


def slide(f, a, dock, far):
    """Heavy travel that is still moving a little when stone meets stone."""
    t = max(0.0, min(1.0, (f - a) / (dock - a)))
    e = t * t * (3 - 2 * t) * 0.72 + 0.28 * t ** 2.2
    return far * (1 - e)


def desk(mats):
    """Editor and chat slabs, side by side on the table."""
    e = slab("editor", W_EDITOR, H, mats, (-1.12, SLAB_Y, 0), yaw=math.radians(3))
    c = slab("chat", W_CHAT, H, mats, (2.52, SLAB_Y - 0.12, 0), yaw=math.radians(-7))
    return e, c


def path(f, keys):
    """Camera path: [(frame, value...)], eased between consecutive keys, holding equal ones."""
    if f <= keys[0][0]:
        return keys[0][1:]
    for (a, *va), (b, *vb) in zip(keys, keys[1:]):
        if f <= b:
            t = smooth((f - a) / (b - a))
            return [mix(p, q, t) for p, q in zip(va, vb)]
    return keys[-1][1:]


def flight(f, keys):
    """One uninterrupted move through several keys: eased once, monotone cubic between the keys."""
    fr = [k[0] for k in keys]
    u = fr[0] + (fr[-1] - fr[0]) * smooth((f - fr[0]) / (fr[-1] - fr[0])) ** 0.86
    i = max(0, min(len(fr) - 2, sum(u >= x for x in fr) - 1))

    def slope(vals, k):
        if k == 0 or k == len(fr) - 1:
            return 0.0
        a = (vals[k] - vals[k - 1]) / (fr[k] - fr[k - 1])
        b = (vals[k + 1] - vals[k]) / (fr[k + 1] - fr[k])
        return 0.0 if a * b <= 0 else 2 * a * b / (a + b)

    def one(vals):
        h = fr[i + 1] - fr[i]
        t = (u - fr[i]) / h
        return (
            (2 * t**3 - 3 * t**2 + 1) * vals[i] + (t**3 - 2 * t**2 + t) * h * slope(vals, i)
            + (-2 * t**3 + 3 * t**2) * vals[i + 1] + (t**3 - t**2) * h * slope(vals, i + 1)
        )

    res = []
    for c in zip(*[k[1:] for k in keys]):
        res.append(tuple(one([v[n] for v in c]) for n in range(3)) if hasattr(c[0], "__len__") else one(c))
    return res


# ---------------------------------------------------------------- shots

def twice(mats):
    table(mats, WALL)
    root, pl = bell(mats, (0, 0, 0))
    a = token(mats, (0, 0, 9))
    b = token(mats, (0, 0, 9))
    world("2A3040", 0.22)
    key = lamp((-3.3, 1.5, 3.3), (0.5, -0.1, 0.2), 210, 0.6)
    fill = lamp((-1.6, -4.6, 3.6), (0.8, -0.2, 0.2), 85, 1.6, "FFC08A")
    cam = Camera(80, 0.42)

    def up(f):
        ring(pl, root, f, (T["ding1"], T["ding2"]))
        tumble(a, f, T["ding1"], (0, 0), (0.98, -0.42), 0.895, 1, -0.9, 0.16)
        tumble(b, f, T["ding2"], (0, 0), (1.52, -0.02), 0.895, 0.9, 1.0, -0.14)
        k = ramp(f, 2, 26, lambda t: out(t, 2))
        key.data.energy = 210 * k
        fill.data.energy = 85 * k
        p = ramp(f, 0, 324, lambda t: t)
        cam.set((1.05 - 0.12 * p, -7.2 + 0.5 * p, 2.55 - 0.1 * p), (0.90, 0, 0.60), focus=(0.1, -0.35, 0.5))
    return up


def outside(mats):
    table(mats, WALL)
    slab("chat", W_CHAT, H, mats, (0, 0, 0), yaw=math.radians(-9))
    m = solid("M", M_OUTLINE, mats["clay"])
    m.location = (3.9, 3.0, 0)
    m.rotation_euler.z = math.radians(-24)
    c = solid("C", C_OUTLINE, mats["bone"])
    c.location = (-3.0, 6.5, 0)
    c.rotation_euler.z = math.radians(14)
    world("2A3040", 0.3)
    lamp((-2.6, -3.6, 4.9), (0, 0, 1.6), 380, 1.0)
    lamp((2.2, 0.6, 4.2), (3.6, 3.4, 1.4), 260, 0.8)
    lamp((-4.6, 2.6, 4.4), (-3.0, 6.2, 1.6), 200, 0.8, "FFB67C")
    cam = Camera(70, 0.5)

    def up(f):
        p = ramp(f, 324, 648, lambda t: t)
        cam.set((-1.1 + 0.4 * p, -10.1 + 0.8 * p, 1.95 - 0.1 * p), (0.22 - 0.08 * p, 0, 1.63), focus=(0, -0.08, 1.5))
    return up


def _sunrise(f, a, b, s, bg):
    """From first light to the morning light of the desk shots."""
    t = ramp(f, a, b)
    az, el = math.radians(mix(-156, -130, t)), math.radians(mix(5, 38, t))
    s.location = (10 * math.cos(az) * math.cos(el), 10 * math.sin(az) * math.cos(el), 10 * math.sin(el))
    look(s, (0, 0, 0))
    s.data.energy = mix(0.6, MORNING, t)
    s.data.color = mix(srgb("FF9A5C"), srgb("FFF2E2"), t)
    bg.id_data.nodes["Tint"].inputs[1].default_value = mix(srgb("948A82"), srgb("E6E9EC"), t)
    bg.inputs[1].default_value = mix(0.20, 0.62, t)


MORNING = 4.0


def piece(mats):
    table(mats, WALL)
    c = solid("C", C_OUTLINE, mats["bone"])
    m = solid("M", M_OUTLINE, mats["clay"])
    root, _ = bell(mats, (-3.35, -1.15, 0))
    token(mats, (-2.42, -1.75, 0.05)).rotation_euler.z = 0.4
    token(mats, (-2.0, -1.35, 0.05)).rotation_euler.z = -0.5
    desk(mats)
    bg = world()
    s = sun((-6, -5, 5), 1)
    cam = Camera(58, 0.45)

    def up(f):
        m.location.x = slide(f, T["slideStart"], T["dock"], 2.35)
        d = f - T["dock"]
        c.location.x = -0.035 * out(d / 10, 3) if d > 0 else 0.0  # the housing gives a hair under the weight
        if d > 0:
            m.location.x = -0.035 * out(d / 10, 3) + SEAT
        _sunrise(f, 640, 890, s, bg)
        # hold wide, square up to the open mouth of the C, then travel through it to the desk
        end, tgt_end, lens_end = INSIDE_START
        keys = [
            (648, (2.9, -13.6, 3.3), (0.0, 0, 1.95), 58, 0.45),
            (972, (2.1, -13.0, 3.2), (0.0, 0, 1.95), 58, 0.45),
            (1026, (-0.90, -3.4, 1.72), (-0.86, 1.6, 1.70), 40, 0.9),
            (1044, (-0.90, 0.2, 1.72), (-0.60, SLAB_Y, 1.68), 44, 1.2),
            (1080, end, tgt_end, lens_end, 1.6),
        ]
        loc, tgt, lens, stop = path(f, keys) if f < 972 else flight(f, keys[1:])
        q = ramp(f, 985, 1035)
        cam.set(loc, tgt, focus=mix((0, -0.7, 1.4), (tgt[0], SLAB_Y, tgt[2]), q), lens=lens, fstop=stop)
    return up


# Camera of the desk shots: distance is derived from how many world units the frame should show.
LENS = 62


def frame_at(x, z, width, yaw=0.0, rise=0.0):
    """Camera looking at (x, z) on the slab plane so that `width` units fill the frame."""
    d = width * LENS / 36
    t = (x, SLAB_Y - 0.07, z)
    return ((x + d * math.sin(yaw), t[1] - d * math.cos(yaw), z + rise), t, LENS)


INSIDE_WIDE = (0.40, 2.05, 8.0, 0.0)
INSIDE_START = frame_at(*INSIDE_WIDE)


def _desk_light(kind="morning"):
    bg = world()
    o = sun((-6, -5, 5), 1)
    if kind == "morning":
        _sunrise(1, 0, 1, o, bg)
    else:
        bg.id_data.nodes["Tint"].inputs[1].default_value = srgb("EADCCB")
        o.location = (-9, -5.0, 3.7)
        look(o, (0, 0, 0))
        o.data.energy, o.data.color = 4.3, srgb("FFE4C4")


def inside(mats):
    table(mats, WALL)
    desk(mats)
    _desk_light()
    cam = Camera(LENS, 1.6)
    # frame, centre x, centre z, width shown, yaw
    keys = [
        (1080, *INSIDE_WIDE), (1290, 0.40, 2.02, 7.75, 0.0),
        (1338, 0.42, 1.55, 6.55, 0.0), (1560, 0.42, 1.52, 6.4, 0.0),
        (1622, -0.92, 0.92, 4.0, 0.02), (1728, -0.92, 0.92, 3.85, 0.02),
    ]

    def up(f):
        loc, tgt, lens = frame_at(*path(f, keys))
        cam.set(loc, tgt, lens=lens)
    return up


def stamp(mats):
    table(mats, WALL)
    world("DCE4EE", 0.5)
    sun((-6, -3.5, 4.2), 4.0, "FFF1E1", 1.3)
    toks, marks = [], []
    for i, (x, key) in enumerate(((-0.62, "7f3a"), (0.62, "c19e"))):
        toks.append(token(mats, (x, 0, 0.05), label=None, radius=0.46))
        t = lettering(key, mats["ink"], 0.29, 0.006, face="mono")
        t.location = (x, -0.005, 0.082)
        marks.append(t)
    press = lathe("press", [(0, 0), (0.33, 0)] + rounded(0.36, 0, 0.16, 0.02) + [(0.14, 0.2), (0.12, 0.26), (0.12, 2.4), (0, 2.4)], mats["brass"])
    cam = Camera(75, 0.55)
    hits = (T["stamp1"], T["stamp2"])

    def up(f):
        z, x = 1.35, -0.62
        for i, h in enumerate(hits):
            tx = (-0.62, 0.62)[i]
            if f >= h - 34:
                x = mix(x if i == 0 else -0.62, tx, ramp(f, h - 34, h - 12))
            d = f - h
            if -10 <= d < 0:
                z = 0.085 + (1.35 - 0.085) * (1 - ((d + 10) / 10) ** 2.2)
            elif 0 <= d < 4:
                z = 0.085
            elif 4 <= d < 30:
                z = 0.085 + (1.35 - 0.085) * smooth((d - 4) / 26)
            marks[i].hide_render = f < h
            marks[i].hide_viewport = f < h
            toks[i].location.z = 0.05 - (0.012 * math.exp(-d / 3) if d >= 0 else 0)
        press.location = (x, 0, z)
        p = ramp(f, 1728, 1890, lambda t: t)
        cam.set((0.55 - 0.25 * p, -4.6 + 0.2 * p, 3.3), (0.02, -0.52, 0.08), focus=(0, -0.05, 0.08))
    return up


def found(mats):
    table(mats, WALL)
    desk(mats)
    _desk_light()
    cam = Camera(LENS, 1.6)
    keys = [(1890, 0.62, 1.55, 6.25, 0.0), (2088, 0.62, 1.55, 6.0, 0.0)]

    def up(f):
        loc, tgt, lens = frame_at(*path(f, keys))
        cam.set(loc, tgt, lens=lens)
    return up


BELL_ASK = (-2.75, SLAB_Y - 1.0, 0)
PAGE_X = 3.0
HANG = 1.32  # height at which the token stops, a hand's width above the plunger


def _noon():
    """The sun straight overhead: white, hard, no time of day."""
    bg = world("F4F6F8", 0.95)
    return bg, sun((-2.2, -4.6, 9.4), 4.6, "FFFCF7", 0.6)


def ask(mats):
    table(mats, WALL)
    slab("approval", W_APPROVAL, H, mats, (PAGE_X, SLAB_Y, 0), yaw=math.radians(-2))
    bell(mats, BELL_ASK, 1.0)
    t = token(mats, (0, 0, 9))
    _noon()
    cam = Camera(LENS, 0.7)
    fr, start = T["freeze"], 2088
    bx, by = BELL_ASK[0], BELL_ASK[1]

    def up(f):
        g = min(f, fr)
        # in the air from the first frame of the shot, and stopped by nothing visible
        t.location = (bx, by, mix(2.5, HANG, max(0, (g - start) / (fr - start)) ** 1.35))
        t.rotation_euler = (0.42, -0.3, 0.35)
        p = ramp(f, start, T["titleSayOut"], lambda v: v)
        macro = ((bx + 1.0, by - 7.6 + 0.4 * p, 1.5), (bx + 0.92, by, 0.90), 74)
        a, b = T["titleSayOut"] - 6, T["titleSayOut"] + 74
        q = ramp(f, a, b)
        keys = [(b, PAGE_X, 1.44, 5.7, 0.0), (T["cursorIn"] - 40, PAGE_X, 1.44, 5.6, 0.0),
                (T["cursorOnAllow"] - 20, PAGE_X + 0.28, 1.06, 3.95, 0.0), (2610, PAGE_X + 0.28, 1.06, 3.85, 0.0)]
        page = frame_at(*path(f, keys))
        cam.set(mix(macro[0], page[0], q), mix(macro[1], page[1], q), lens=mix(macro[2], page[2], q),
                focus=mix((bx, by - 0.3, 0.9), page[1], smooth(q * 1.6)), fstop=mix(0.7, 1.6, q))
    return up


def retest(mats):
    table(mats, WALL)
    slab("editor", W_EDITOR, H, mats, (0, SLAB_Y, 0), yaw=math.radians(-2))
    _desk_light("late")
    cam = Camera(LENS, 1.5)
    keys = [(2610, 0.32, 1.5, 4.0, 0.0), (2752, 0.32, 1.5, 3.85, 0.0), (2796, 0.05, 0.92, 4.0, 0.0), (2880, 0.05, 0.92, 3.8, 0.0)]

    def up(f):
        loc, tgt, lens = frame_at(*path(f, keys))
        cam.set(loc, tgt, lens=lens)
    return up


def once(mats):
    """Late gold from behind the bell: long shadows towards the viewer, the wall in shade."""
    table(mats, WALL)
    root, pl = bell(mats, (0, 0, 0))
    t = token(mats, (0, 0, 9))
    world("F0CFAE", 0.62)
    s = sun((-6.5, 4.4, 3.3), 7.5, "FFCB92", 1.0)
    wall = lamp((-1.0, WALL - 11, 5.5), (2.0, WALL, 5.0), 6500, 5.0, "FFCF98")
    front = lamp((-3.6, -5.2, 4.4), (0.4, 0, 0.4), 260, 2.4, "FFE2C2")
    cam = Camera(80, 0.42)
    hit = T["dingOnce"]

    def up(f):
        ring(pl, root, f, (hit,))
        if f <= hit:
            # the very token that was stopped: it still hangs there, then it is let go
            k = ramp(f, 2890, hit, lambda v: v**2.4)
            t.location = (0, 0, mix(HANG + 0.12, 0.945, k))
            t.rotation_euler = mix((0.42, -0.3, 0.35), (0.05, 0.03, -0.7), k)
        else:
            tumble(t, f, hit, (0, 0), (1.02, -0.5), 0.895, 1, -0.7, 0.14)
        p = ramp(f, 2880, 3132, lambda v: out(v, 1.6))
        cam.set((1.1 - 0.1 * p, -7.5 + 0.5 * p, 1.9), (0.92, 0, 0.55), focus=(0.15, -0.4, 0.5))
    del s, front, wall
    return up


def commit(mats):
    table(mats, WALL)
    desk(mats)
    _desk_light("late")
    cam = Camera(LENS, 1.5)
    keys = [(3132, 0.03, 1.55, 7.6, 0.0), (3348, 0.05, 1.55, 7.35, 0.0)]

    def up(f):
        loc, tgt, lens = frame_at(*path(f, keys))
        cam.set(loc, tgt, lens=lens)
    return up


def any_client(mats):
    table(mats, WALL)
    c = solid("C", C_OUTLINE, mats["bone"])
    ms = [solid(f"M{i}", M_OUTLINE, mats[k]) for i, k in enumerate(("steel", "slate", "clay"))]
    docks = [T[f"client{i}"] for i in (1, 2, 3)]
    _noon()
    cam = Camera(52, 0.6)

    def up(f):
        c.location.x = 0
        for i, (m, d) in enumerate(zip(ms, docks)):
            leave = d + 66 if i < 2 else 10**6
            x, y = SEAT, 0.0
            if f < d:
                x = slide(f, d - 40, d, 6.5)
            if 0 <= f - d < 40:
                c.location.x = -0.03 * math.exp(-(f - d) / 6)
                x = c.location.x + SEAT
            if f > leave:
                k = ramp(f, leave, leave + 40, lambda t: t * t * (1.6 - 0.6 * t))
                x, y = SEAT + 0.35 * smooth(k * 3), 9.0 * k * k
            m.location = (x, y, 0)
            m.hide_render = f < d - 42 or f > leave + 42
        p = ramp(f, 3348, 3672, lambda v: v)
        a = math.radians(25 - 5 * p)
        cam.set((12.6 * math.sin(a), -12.6 * math.cos(a), 1.15), (0.0, 0, 2.0), focus=(0, -0.75, 1.5))
    return up


GAP = 6.4


def homes(mats):
    """Four housings in one wide row. The camera does not travel; the light does."""
    table(mats, WALL)
    m = solid("M", M_OUTLINE, mats["clay"])
    world("7F8794", 0.26)
    spots = []
    for i in range(4):
        c = solid(f"C{i}", C_OUTLINE, mats["bone"])
        c.location.x = i * GAP
        l = lamp((i * GAP - 3.0, -5.4, 6.8), (i * GAP + 0.2, 0, 1.2), 0, 0.9, "FFE4C4")
        l.data.spread = math.radians(36)
        spots.append(l)
        e = link(bpy.data.objects.new(f"home{i}", None))
        e["track"] = f"home{i}"
        e["face"] = [-2.3, 2.3, -1.0, 0, 0]
        e.location = (i * GAP, -0.75, 0)
        e.rotation_euler = (math.radians(90), 0, 0)
    cues = [T[f"home{i}"] for i in (1, 2, 3, 4)]
    cam = Camera(60, 1.0)
    tw = T["titleWorkspace"]
    mid = 1.5 * GAP

    def up(f):
        for i, (l, c) in enumerate(zip(spots, cues)):
            on = 1.0 if i == 0 else out((f - c) / 8, 2) if f >= c else 0.0
            off = 1.0 if i == 0 else 1 - 0.94 * ramp(f, tw - 26, tw)
            l.data.energy = 1700 * on * off
        # the piece waits beside the first housing from the start, in its light
        m.location = (SEAT + slide(f, tw - 40, tw, 0.85), 0, 0)
        p = ramp(f, 3672, 3996, lambda v: v)
        cam.set((mid, -45.5 + 1.6 * p, 3.6), (mid, 0, 3.7), focus=(mid, -0.75, 1.5))
    return up


def lockup(mats):
    table(mats, WALL)
    c = solid("C", C_OUTLINE, bloom(mats))
    m = solid("M", M_OUTLINE, mats["clay"])
    bg = world("EDEBE6", 0.7)
    s = sun((-6, -6.5, 6), 3.6, "FFF3E6", 1.5)
    mark = link(bpy.data.objects.new("mark", None))
    mark["track"] = "mark"
    mark["face"] = [-2.5, 2.5, -0.9, 4.1, 0.75]  # the 100-unit grid of the official file, on the front face
    mark.rotation_euler = (math.radians(90), 0, 0)
    cam = Camera(60, 0.8)
    d0 = T["finalDock"]
    node = mats["bloom"].node_tree.nodes["Front"]

    def up(f):
        m.location.x = slide(f, 3996 - 20, d0, 3.4)
        if f > d0:
            m.location.x = SEAT
        # clay runs from the seam through the housing until the mark is one colour
        node.outputs[0].default_value = mix(-0.4, 5.2, ramp(f, d0 + 4, T["flat"] + 6, lambda t: t * t * (3 - 2 * t)))
        q = ramp(f, d0 - 60, T["flat"] + 14)
        ang = math.radians(mix(17, 0, q))
        lens = math.exp(mix(math.log(60), math.log(420), q))
        dist = 13.2 * lens / 60 * mix(1, 0.96, q)
        z = mix(3.1, 1.6, q)
        cam.set((dist * math.sin(ang), -dist * math.cos(ang), z), (0, 0, mix(1.9, 1.6, q)), focus=(0, -0.75, 1.6), lens=lens, fstop=mix(0.8, 22, q))
    return up


def bloom(mats):
    """Bone that turns to clay as a front passes, measured from the seam."""
    m = mats["bone"].copy()
    m.name = "bloom"
    mats["bloom"] = m
    nt = m.node_tree
    b = nt.nodes["Principled BSDF"]
    base = b.inputs["Base Color"].links[0].from_socket
    geo = nt.nodes.new("ShaderNodeTexCoord")
    dist = nt.nodes.new("ShaderNodeVectorMath")
    dist.operation = "DISTANCE"
    dist.inputs[1].default_value = (-0.5, 0.5, 0)  # object space of the outline: x, height
    flat = nt.nodes.new("ShaderNodeVectorMath")
    flat.operation = "MULTIPLY"
    flat.inputs[1].default_value = (1, 1, 0)
    front = nt.nodes.new("ShaderNodeValue")
    front.name = "Front"
    sub = nt.nodes.new("ShaderNodeMath")
    sub.operation = "SUBTRACT"
    ramp_ = nt.nodes.new("ShaderNodeMapRange")
    ramp_.inputs["From Min"].default_value = 0.0
    ramp_.inputs["From Max"].default_value = 0.22
    mx = nt.nodes.new("ShaderNodeMix")
    mx.data_type = "RGBA"
    mx.inputs["B"].default_value = (*srgb("C6613F"), 1)
    nt.links.new(geo.outputs["Object"], flat.inputs[0])
    nt.links.new(flat.outputs[0], dist.inputs[0])
    nt.links.new(front.outputs[0], sub.inputs[0])
    nt.links.new(dist.outputs["Value"], sub.inputs[1])
    nt.links.new(sub.outputs[0], ramp_.inputs["Value"])
    nt.links.new(base, mx.inputs["A"])
    nt.links.new(ramp_.outputs[0], mx.inputs["Factor"])
    nt.links.new(mx.outputs["Result"], b.inputs["Base Color"])
    return m


SHOTS = {
    "twice": twice, "outside": outside, "piece": piece, "inside": inside, "stamp": stamp, "found": found,
    "ask": ask, "once": once, "retest": retest, "commit": commit, "any": any_client, "homes": homes, "lockup": lockup,
}
