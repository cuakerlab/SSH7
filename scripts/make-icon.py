#!/usr/bin/env python3
"""生成 SSH7 应用图标源图（1024×1024 PNG，macOS squircle 圆角）。

采用「方案二：双斜杠信号矩阵 //7」视觉语言：
Ink 黑底 + 微网格叠层 + 信号红双斜杠 // + Cream 米白斜切角 7 + 光标方块 + 状态绿点 + 角落标尺线。
"""

import numpy as np
from PIL import Image, ImageDraw

S = 1024
SCALE = S / 200.0

INK = (8, 8, 10)
LINE = (22, 22, 27)
BRACKET = (52, 52, 61)
RED_TOP = (255, 16, 48)
RED_BOT = (232, 0, 28)
CREAM = (242, 239, 230)
GREEN = (61, 214, 140)


def pt(x: float, y: float) -> tuple[float, float]:
    return (x * SCALE, y * SCALE)


def poly(points: list[tuple[float, float]]) -> list[tuple[float, float]]:
    return [pt(x, y) for x, y in points]


# ── 背景：Ink + 微网格 + 轻微径向渐晕 ─────────────────
img = Image.new("RGB", (S, S), INK)
d = ImageDraw.Draw(img)

GRID = int(16 * SCALE)
for x in range(0, S + 1, GRID):
    d.line([(x, 0), (x, S)], fill=LINE, width=2)
for y in range(0, S + 1, GRID):
    d.line([(0, y), (S, y)], fill=LINE, width=2)

vignette = Image.radial_gradient("L").resize((S, S), Image.LANCZOS)
vignette = vignette.point(lambda v: int(v * 0.45))
img = Image.composite(Image.new("RGB", (S, S), (0, 0, 0)), img, vignette)
d = ImageDraw.Draw(img)

# ── 角落标尺发丝线 ────────────────────────────────────
BW = 6
for seg in [
    [(22, 30), (22, 18), (34, 18)],
    [(166, 18), (182, 18), (182, 34)],
    [(18, 166), (18, 182), (34, 182)],
]:
    d.line(poly(seg), fill=BRACKET, width=BW, joint="curve")

# ── 信号红双斜杠 // 与终端光标块（带轻微纵向渐变）──────
red_mask = Image.new("L", (S, S), 0)
rd = ImageDraw.Draw(red_mask)
rd.polygon(poly([(32, 146), (61, 52), (79, 52), (50, 146)]), fill=255)
rd.polygon(poly([(59, 146), (88, 52), (106, 52), (77, 146)]), fill=255)
rd.rectangle([pt(147, 132), pt(165, 146)], fill=255)

grad = np.zeros((S, S, 3), dtype=np.float64)
y0, y1 = 52 * SCALE, 146 * SCALE
span = max(y1 - y0, 1.0)
for i in range(S):
    t = min(max((i - y0) / span, 0.0), 1.0)
    grad[i, :, :] = np.array(RED_TOP) * (1 - t) + np.array(RED_BOT) * t
grad_img = Image.fromarray(grad.astype(np.uint8))
img.paste(grad_img, (0, 0), red_mask)
d = ImageDraw.Draw(img)

# ── Cream 米白硬朗斜切角 7 ────────────────────────────
d.polygon(
    poly([
        (108, 52), (162, 52), (168, 58), (168, 71),
        (131, 146), (111, 146), (146, 71), (108, 71),
    ]),
    fill=CREAM,
)

# ── 右下角状态绿点 ────────────────────────────────────
cx, cy = pt(171, 171)
r = 4.2 * SCALE
d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=GREEN)


# ── macOS squircle 遮罩（superellipse，n=5）──────────
def squircle_alpha(size: int, n: float = 5.0) -> np.ndarray:
    a = size / 2.0
    ys, xs = np.mgrid[0:size, 0:size].astype(np.float64)
    dx = np.abs(xs + 0.5 - a) / a
    dy = np.abs(ys + 0.5 - a) / a
    f = dx**n + dy**n
    gx = n * dx ** (n - 1) / a
    gy = n * dy ** (n - 1) / a
    grad_mag = np.sqrt(gx**2 + gy**2) + 1e-9
    dist = (f - 1.0) / grad_mag
    return np.clip(0.5 - dist, 0.0, 1.0)


alpha = squircle_alpha(S)
rgba = img.convert("RGBA")
rgba.putalpha(Image.fromarray((alpha * 255).astype(np.uint8)))
rgba.save("icon-source.png", "PNG")
print("icon-source.png written", rgba.size)

# ── 多尺寸预览条 ──────────────────────────────────────
PREVIEWS = [32, 64, 128, 256, 512]
BG = (38, 38, 44)
strip = Image.new("RGB", (sum(PREVIEWS) + 40 * len(PREVIEWS) + 20, 572), BG)
x = 20
for size in PREVIEWS:
    small = rgba.resize((size, size), Image.LANCZOS)
    strip.paste(small, (x, (560 - size) // 2), small)
    x += size + 40
strip.save("icon-preview.png", "PNG")
print("icon-preview.png written", strip.size)
