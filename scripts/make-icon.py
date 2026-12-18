"""Draw app.ico for DSH 小窗.

One rounded indigo tile, a white floating window with a title bar, and a cyan
chat bubble overlapping its lower-right corner -- at 16 px it still reads as
"a small window that talks".  Run from the repo root:

    python scripts/make-icon.py
"""

from __future__ import annotations

import math
import os

from PIL import Image, ImageDraw, ImageFilter

S = 4096              # supersampled canvas
K = S / 1024.0        # design coordinates are 1024-based
OUT_ICO = os.path.join(os.path.dirname(__file__), "..", "app", "app.ico")
OUT_PNG = os.path.join(os.path.dirname(__file__), "..", "app", "app-256.png")
SIZES = [256, 128, 64, 48, 40, 32, 24, 20, 16]


def sc(v: float) -> float:
    return v * K


def rounded(size, radius, fill):
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle([0, 0, S - 1, S - 1], radius=sc(radius), fill=fill)
    return img


def gradient(size, top, bottom):
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    for y in range(S):
        t = y / (S - 1)
        c = tuple(int(round(top[i] + (bottom[i] - top[i]) * t)) for i in range(3))
        d.line([(0, y), (S, y)], fill=c + (255,))
    return img


def main() -> None:
    canvas = Image.new("RGBA", (S, S), (0, 0, 0, 0))

    tile = gradient(S, (79, 70, 229), (124, 58, 237))          # indigo -> violet
    mask = rounded(S, 224, (255, 255, 255, 255)).split()[3]
    canvas.paste(tile, (0, 0), mask)

    # A soft light from the top-left so the tile is not flat.
    glow = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    gd.ellipse([sc(-220), sc(-320), sc(720), sc(560)], fill=(255, 255, 255, 46))
    glow = glow.filter(ImageFilter.GaussianBlur(sc(120)))
    canvas.alpha_composite(Image.composite(glow, Image.new("RGBA", (S, S), (0, 0, 0, 0)), mask))

    # --- floating window -------------------------------------------------
    win_box = (sc(168), sc(224), sc(728), sc(688))
    shadow = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    sd = ImageDraw.Draw(shadow)
    sd.rounded_rectangle([win_box[0], win_box[1] + sc(26), win_box[2], win_box[3] + sc(26)],
                         radius=sc(58), fill=(15, 18, 53, 120))
    shadow = shadow.filter(ImageFilter.GaussianBlur(sc(34)))
    canvas.alpha_composite(shadow)

    win = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    wd = ImageDraw.Draw(win)
    wd.rounded_rectangle(win_box, radius=sc(58), fill=(255, 255, 255, 255))
    # Title bar: a slightly cooler strip and three dots.
    wd.rounded_rectangle([win_box[0], win_box[1], win_box[2], win_box[1] + sc(112)],
                         radius=sc(58), fill=(238, 242, 255, 255))
    wd.rectangle([win_box[0], win_box[1] + sc(56), win_box[2], win_box[1] + sc(112)],
                 fill=(238, 242, 255, 255))
    dot_r = sc(15)
    for i, x in enumerate((sc(228), sc(288), sc(348))):
        wd.ellipse([x - dot_r, win_box[1] + sc(56) - dot_r, x + dot_r, win_box[1] + sc(56) + dot_r],
                   fill=(148, 160, 200, 255) if i else (99, 102, 241, 255))
    # Two text lines in the body.
    wd.rounded_rectangle([sc(232), sc(392), sc(600), sc(430)], radius=sc(19), fill=(203, 213, 245, 255))
    wd.rounded_rectangle([sc(232), sc(470), sc(520), sc(508)], radius=sc(19), fill=(222, 230, 248, 255))
    canvas.alpha_composite(win)

    # --- chat bubble -----------------------------------------------------
    bubble_box = (sc(474), sc(596), sc(856), sc(820))
    bshadow = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    bd = ImageDraw.Draw(bshadow)
    bd.rounded_rectangle([bubble_box[0], bubble_box[1] + sc(20), bubble_box[2], bubble_box[3] + sc(20)],
                         radius=sc(96), fill=(6, 30, 60, 130))
    bshadow = bshadow.filter(ImageFilter.GaussianBlur(sc(26)))
    canvas.alpha_composite(bshadow)

    bubble = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    bmask = Image.new("L", (S, S), 0)
    md = ImageDraw.Draw(bmask)
    md.rounded_rectangle(bubble_box, radius=sc(96), fill=255)
    # Little tail pointing at the window.
    md.polygon([(sc(520), sc(700)), (sc(470), sc(636)), (sc(556), sc(652))], fill=255)
    grad = gradient(S, (56, 189, 248), (45, 212, 191))          # sky -> teal
    bubble.paste(grad, (0, 0), bmask)
    bd2 = ImageDraw.Draw(bubble)
    for x in (sc(588), sc(665), sc(742)):
        r = sc(20)
        bd2.ellipse([x - r, sc(688) - r, x + r, sc(688) + r], fill=(12, 31, 62, 255))
    canvas.alpha_composite(bubble)

    canvas = canvas.resize((1024, 1024), Image.LANCZOS)
    frames = [canvas.resize((s, s), Image.LANCZOS) for s in SIZES]
    frames[0].save(OUT_ICO, format="ICO", sizes=[(s, s) for s in SIZES],
                   append_images=frames[1:])
    canvas.resize((256, 256), Image.LANCZOS).save(OUT_PNG)
    print("wrote", os.path.normpath(OUT_ICO), "and", os.path.normpath(OUT_PNG))


if __name__ == "__main__":
    main()
