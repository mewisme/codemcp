"""Regenerate assets/branding/font/codemcp-icons.woff, the one-glyph icon font behind $(codemcp-brand).

The glyph is the Activity Bar mark (assets/branding/svg/native/codemcp-activitybar.svg): its path, unchanged, stroked with the
file's own width, round caps and round joins, with the 100 x 100 viewBox filling the em square. A VS Code icon font can only hold
filled outlines, hence the stroke expansion.

Development only; the output is committed, so neither a build nor the extension needs these:
    pip install fonttools==4.69.1 skia-pathops==0.9.2      (MIT / BSD-3-Clause)
    python scripts/generate-icon-font.py
"""
from pathlib import Path
from xml.etree import ElementTree

import pathops
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.areaPen import AreaPen
from fontTools.pens.cu2quPen import Cu2QuPen
from fontTools.pens.transformPen import TransformPen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.svgLib.path import parse_path

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "assets/branding/svg/native/codemcp-activitybar.svg"
OUTPUT = ROOT / "assets/branding/font/codemcp-icons.woff"
CODEPOINT = 0xE900  # package.json contributes.icons "codemcp-brand"
EM = 1000
SCALE = EM / 100  # viewBox "0 0 100 100"


def outline() -> pathops.Path:
    svg = ElementTree.parse(SOURCE).getroot()
    shape = svg.find("{http://www.w3.org/2000/svg}path")
    assert svg.get("viewBox") == "0 0 100 100" and shape is not None and len(svg) == 1, "unexpected SVG structure"
    assert shape.get("stroke-linecap") == "round" and shape.get("stroke-linejoin") == "round", "unexpected stroke style"
    path = pathops.Path()
    # Scale before stroking, so Skia's curve tolerance is relative to font units. Font y points up.
    parse_path(shape.get("d"), TransformPen(path.getPen(), (SCALE, 0, 0, -SCALE, 0, EM)))
    path.stroke(float(shape.get("stroke-width")) * SCALE, pathops.LineCap.ROUND_CAP, pathops.LineJoin.ROUND_JOIN, 4)
    path.convertConicsToQuads()
    path.simplify(fix_winding=True)
    return path


def glyph():
    path = outline()
    area = AreaPen()
    path.draw(area)
    pen = TTGlyphPen(None)
    # TrueType outer contours run clockwise (negative area).
    path.draw(Cu2QuPen(pen, max_err=0.5, reverse_direction=area.value > 0))
    return pen.glyph()


def main() -> None:
    names = [".notdef", "codemcp-brand"]
    font = FontBuilder(EM, isTTF=True)
    font.setupGlyphOrder(names)
    font.setupCharacterMap({CODEPOINT: names[1]})
    font.setupGlyf({names[0]: TTGlyphPen(None).glyph(), names[1]: glyph()})
    glyf = font.font["glyf"]
    font.setupHorizontalMetrics({name: (EM, getattr(glyf[name], "xMin", 0)) for name in names})
    font.setupHorizontalHeader(ascent=EM, descent=0)
    font.setupNameTable({"familyName": "codemcp-icons", "styleName": "Regular"})
    font.setupOS2(sTypoAscender=EM, sTypoDescender=0, sTypoLineGap=0, usWinAscent=EM, usWinDescent=0)
    font.setupPost()
    # Fixed timestamps: the same SVG always gives the same bytes.
    font.font.recalcTimestamp = False
    font.font["head"].created = font.font["head"].modified = 0
    font.font.flavor = "woff"
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    font.save(OUTPUT)
    print(f"{OUTPUT.relative_to(ROOT)}: {OUTPUT.stat().st_size} bytes")


if __name__ == "__main__":
    main()
