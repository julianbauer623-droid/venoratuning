#!/usr/bin/env python3
"""Erzeugt PWA-Icons, Favicon, Apple-Touch-Icon und Bluefy-QR-Code für VenoraTuning."""

import math
import os

from PIL import Image, ImageDraw, ImageFilter

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "assets")
os.makedirs(OUT, exist_ok=True)

LIME = (201, 255, 63)
LIME_HI = (236, 255, 170)
CYAN = (47, 230, 255)


def lerp(a, b, t):
    return tuple(int(round(a[i] + (b[i] - a[i]) * t)) for i in range(3))


def make_icon(size, rounded=False, padding_ratio=0.0):
    S = 1024
    img = Image.new("RGB", (S, S), (5, 8, 13))
    px = img.load()

    # Hintergrund: vertikaler Verlauf + cyanfarbener Glow oben rechts + limette links unten
    for y in range(S):
        for x in range(S):
            base = lerp((15, 22, 34), (5, 7, 11), y / S)
            dx = (x - 0.85 * S) / (0.75 * S)
            dy = (y - 0.05 * S) / (0.7 * S)
            glow_c = max(0.0, 1.0 - math.sqrt(dx * dx + dy * dy))
            dx2 = (x - 0.05 * S) / (0.8 * S)
            dy2 = (y - 0.95 * S) / (0.75 * S)
            glow_l = max(0.0, 1.0 - math.sqrt(dx2 * dx2 + dy2 * dy2))
            r = base[0] + int(40 * glow_c**2) + int(46 * glow_l**2)
            g = base[1] + int(150 * glow_c**2) + int(140 * glow_l**2)
            b = base[2] + int(170 * glow_c**2) + int(28 * glow_l**2)
            px[x, y] = (min(255, r), min(255, g), min(255, b))

    # Leichter Sternen-/Rasterstaub
    d = ImageDraw.Draw(img, "RGBA")
    for i in range(70):
        sx = (i * 197 + 53) % S
        sy = (i * 331 + 97) % S
        rr = 1 + (i % 3)
        d.ellipse([sx - rr, sy - rr, sx + rr, sy + rr], fill=(255, 255, 255, 26))

    # Logo-Motiv in einer Ebene zeichnen, dann ggf. transparent mit Abstand versehen
    layer = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    ld = ImageDraw.Draw(layer)
    cx = cy = S // 2
    R = 300
    pts = [(cx + R * math.cos(math.radians(-90 + 60 * i)), cy + R * math.sin(math.radians(-90 + 60 * i))) for i in range(6)]

    # Glow hinter dem Hexagon
    glow = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    gd.line(pts + [pts[0]], fill=(201, 255, 63, 150), width=54, joint="curve")
    glow = glow.filter(ImageFilter.GaussianBlur(26))
    layer.alpha_composite(glow)

    # Hexagon mit Farbverlauf pro Segment (Limette -> Cyan)
    n = len(pts)
    for i in range(n):
        a = pts[i]
        b = pts[(i + 1) % n]
        col = lerp(LIME, CYAN, (i / (n - 1)) if i < n - 1 else 0.85)
        for t in range(0, 11):
            p1 = (a[0] + (b[0] - a[0]) * t / 10, a[1] + (b[1] - a[1]) * t / 10)
            ld.ellipse([p1[0] - 17, p1[1] - 17, p1[0] + 17, p1[1] + 17], fill=col + (255,))

    # Blitz (leicht nach rechts geneigt)
    bolt = [(560, 268), (392, 548), (512, 548), (458, 742), (648, 452), (526, 452)]
    bglow = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    bgd = ImageDraw.Draw(bglow)
    bgd.polygon(bolt, fill=(201, 255, 63, 190))
    bglow = bglow.filter(ImageFilter.GaussianBlur(22))
    layer.alpha_composite(bglow)
    ld = ImageDraw.Draw(layer)
    ld.polygon(bolt, fill=LIME_HI + (255,))
    # innere Kontur für Tiefe
    ld.line(bolt + [bolt[0]], fill=(160, 220, 40, 255), width=10, joint="curve")

    if padding_ratio > 0:
        inner = layer.resize((int(S * (1 - 2 * padding_ratio)), int(S * (1 - 2 * padding_ratio))), Image.LANCZOS)
        canvas = img.convert("RGBA")
        off = ((S - inner.width) // 2, (S - inner.height) // 2)
        canvas.alpha_composite(inner, off)
        img = canvas.convert("RGB")
    else:
        img = Image.alpha_composite(img.convert("RGBA"), layer).convert("RGB")

    img = img.resize((size, size), Image.LANCZOS)

    if rounded:
        mask = Image.new("L", (size * 4, size * 4), 0)
        md = ImageDraw.Draw(mask)
        md.rounded_rectangle([0, 0, size * 4 - 1, size * 4 - 1], radius=int(size * 4 * 0.22), fill=255)
        mask = mask.resize((size, size), Image.LANCZOS)
        out = Image.new("RGBA", (size, size), (0, 0, 0, 0))
        out.paste(img, (0, 0), mask)
        return out
    return img


def save(img, name):
    path = os.path.join(OUT, name)
    img.save(path, "PNG", optimize=True)
    print("geschrieben:", os.path.relpath(path, ROOT), os.path.getsize(path), "Bytes")


def make_qr():
    try:
        import segno
    except Exception as e:  # pragma: no cover
        print("segno nicht installiert – QR-Code wird übersprungen:", e)
        return
    qr = segno.make("https://venoratuning.duckdns.org/", error="m")
    path = os.path.join(OUT, "qr-bluefy.png")
    qr.save(path, kind="png", scale=10, border=3, dark="#0a1220", light="#ffffff")
    print("geschrieben:", os.path.relpath(path, ROOT), os.path.getsize(path), "Bytes")
    svg = os.path.join(OUT, "qr-bluefy.svg")
    qr.save(svg, kind="svg", scale=6, border=3, dark="#0a1220", light="#ffffff")
    print("geschrieben:", os.path.relpath(svg, ROOT), os.path.getsize(svg), "Bytes")


def main():
    save(make_icon(192, rounded=False, padding_ratio=0.07), "icon-192.png")
    save(make_icon(512, rounded=False, padding_ratio=0.07), "icon-512.png")
    save(make_icon(512, rounded=True, padding_ratio=0.07), "icon-512-rounded.png")
    save(make_icon(180, rounded=False, padding_ratio=0.09), "apple-touch-icon.png")
    save(make_icon(32, rounded=True, padding_ratio=0.04), "favicon-32.png")
    make_qr()


if __name__ == "__main__":
    main()
