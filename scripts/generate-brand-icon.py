#!/usr/bin/env python3
"""
Generate the Solander app icon: a white capital "S" in an Old English /
blackletter typeface on a flat blue background.

Usage:
  python3 scripts/generate-brand-icon.py <font.ttf> [out.png]

Outputs a 1024x1024 PNG at src/shell/icon-source.png by default. The
master is then resized into the iOS AppIcon set and Android mipmaps by
sync-icon-assets.py (or capacitor-assets when network is available).

With `--glyph <out.png>`: render only the white S on a transparent
background, scaled to ~58% of the canvas — used for the Android
adaptive-icon foreground layer, whose visible safe zone is the center
~66% of the square (a full-bleed S would be clipped by the mask).

Flat blue background (#1e40af — Tailwind blue-800; deep enough that the
white S pops and the icon survives small renders). The S is vertically
and horizontally centered with ~56% cap-width so it fills the square
comfortably without touching the rounded-corner safe zone.
"""

import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_OUT = ROOT / "src" / "shell" / "icon-source.png"
SIZE = 1024
BLUE = (30, 64, 175, 255)  # #1e40af
WHITE = (255, 255, 255, 255)
TRANSPARENT = (0, 0, 0, 0)


def main() -> int:
    args = sys.argv[1:]
    if not args:
        print(__doc__)
        return 2
    glyph_mode = False
    if args[0] == "--glyph":
        glyph_mode = True
        args = args[1:]
    if not args:
        print(__doc__)
        return 2
    font_path = Path(args[0])
    out_path = Path(args[1]) if len(args) > 1 else DEFAULT_OUT
    if not font_path.exists():
        print(f"[brand-icon] font not found: {font_path}", file=sys.stderr)
        return 1

    # Flat blue background (or transparent for --glyph).
    bg = TRANSPARENT if glyph_mode else BLUE
    icon = Image.new("RGBA", (SIZE, SIZE), bg)
    draw = ImageDraw.Draw(icon)

    try:
        # Load the Old English typeface at the largest size that fits the cap.
        # Iterate: blackletter fonts have tall ascenders + descenders; we size
        # against the actual rendered bbox of "S" (cap height), not the em box.
        font = ImageFont.truetype(str(font_path), SIZE)
    except Exception as exc:
        print(f"[brand-icon] failed to load font {font_path}: {exc}", file=sys.stderr)
        return 1
    try:
        bbox = draw.textbbox((0, 0), "S", font=font)
    except TypeError:  # older PIL
        bbox = font.getbbox("S")
    cap_w = bbox[2] - bbox[0]
    cap_h = bbox[3] - bbox[1]

    # Target: full-bleed icon ~66%w/~80%h; glyph (adaptive foreground)
    # ~48%w/~58%h so it stays inside the Android mask safe zone.
    if glyph_mode:
        scale = min(0.48 * SIZE / max(cap_w, 1), 0.58 * SIZE / max(cap_h, 1))
    else:
        scale = min(0.66 * SIZE / max(cap_w, 1), 0.80 * SIZE / max(cap_h, 1))
    try:
        font = ImageFont.truetype(str(font_path), max(8, int(SIZE * scale)))
    except Exception as exc:
        print(f"[brand-icon] failed to size font {font_path}: {exc}", file=sys.stderr)
        return 1
    try:
        bbox = draw.textbbox((0, 0), "S", font=font)
    except TypeError:
        bbox = font.getbbox("S")
    cap_w = bbox[2] - bbox[0]
    cap_h = bbox[3] - bbox[1]

    # Center the glyph (account for the bbox offset so the visual center
    # aligns, not the em-box center — blackletter S hangs far below the
    # baseline).
    x = (SIZE - cap_w) // 2 - bbox[0]
    y = (SIZE - cap_h) // 2 - bbox[1]

    # Draw with 4x supersampling for crisp edges, then downscale. Two-pass
    # centering: PIL's textbbox includes the font's left bearing, which for
    # blackletter fonts (deep overhanging strokes) does NOT equal the visual
    # bbox of the rendered pixels — so we render once, measure the actual
    # white-pixel bbox, correct the offset, and render again.
    scale_ss = 4

    def render_at(dx: int, dy: int) -> Image.Image:
        ss = Image.new("RGBA", (SIZE * scale_ss, SIZE * scale_ss), bg)
        ss_draw = ImageDraw.Draw(ss)
        try:
            ss_font = ImageFont.truetype(
                str(font_path), int(SIZE * scale * scale_ss)
            )
        except Exception as exc:
            print(
                f"[brand-icon] failed to size ss font {font_path}: {exc}",
                file=sys.stderr,
            )
            raise
        ss_draw.text(
            (dx * scale_ss, dy * scale_ss),
            "S",
            font=ss_font,
            fill=WHITE,
        )
        return ss.resize((SIZE, SIZE), Image.Resampling.LANCZOS)

    def glyph_bbox(img: Image.Image) -> tuple[int, int, int, int]:
        xs: list[int] = []
        ys: list[int] = []
        for yy in range(0, SIZE, 2):
            for xx in range(0, SIZE, 2):
                try:
                    pix = img.getpixel((xx, yy))
                    if pix is None:
                        continue
                    r = pix[0]  # type: ignore[index]
                    g = pix[1]  # type: ignore[index]
                    b = pix[2]  # type: ignore[index]
                except Exception:
                    continue
                if r > 200 and g > 200 and b > 200:
                    xs.append(xx)
                    ys.append(yy)
        if not xs:
            return (0, 0, 0, 0)
        return (min(xs), min(ys), max(xs), max(ys))

    # Pass 1: rough placement from textbbox. render_at rethrows font errors.
    try:
        icon = render_at(int(x), int(y))
    except Exception as exc:
        print(f"[brand-icon] render pass 1 failed: {exc}", file=sys.stderr)
        return 1
    bx0, by0, bx1, by1 = glyph_bbox(icon)
    cx = (bx0 + bx1) / 2
    cy = (by0 + by1) / 2
    # Pass 2: nudge so the visual center lands on the canvas center.
    dx = round(x + (SIZE / 2 - cx))
    dy = round(y + (SIZE / 2 - cy))
    try:
        icon = render_at(int(dx), int(dy))
    except Exception as exc:
        print(f"[brand-icon] render pass 2 failed: {exc}", file=sys.stderr)
        return 1
    bx0, by0, bx1, by1 = glyph_bbox(icon)
    print(
        f"[brand-icon] S bbox x {bx0}..{bx1} y {by0}..{by1} "
        f"(center {(bx0 + bx1) / 2:.0f},{(by0 + by1) / 2:.0f})"
    )

    out_path.parent.mkdir(parents=True, exist_ok=True)
    icon.save(out_path, "PNG")
    print(f"[brand-icon] Wrote {out_path} ({SIZE}x{SIZE}, {out_path.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    sys.exit(main())