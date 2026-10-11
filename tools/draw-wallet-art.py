#!/usr/bin/env python3
"""draw-wallet-art.py: the images inside every Provisum emergency-card Wallet pass.

    python3 tools/draw-wallet-art.py [--out DIR] [--preview FILE.png]

Writes assets/wallet-pass/{icon,logo,thumbnail}{,@2x,@3x}.png (or into --out). Art only: no
text, no person, the same in every pass and every language. Normally run for you by
`node tools/build-wallet-art.js`, which then checks the sizes and embeds the PNGs in the Edge
Function. Needs Python 3 and Pillow; no fonts.

  icon       29 x 29 pt   signal red square, white Star of Life, rod cut out   notifications, Lock Screen
  logo       30 x 30 pt   white Star of Life on transparent, rod cut out       top left, before logoText
  thumbnail  90 x 90 pt   the sign plate: white rounded square, red keyline,   beside the name
                          red Star of Life with the Rod of Asclepius in white

The emblem is a Star of Life (never a cross: a red cross is a protected emblem) with the Rod of
Asclepius. The app's printed card draws the same geometry as a vector path, so keep the numbers
below in step with it.
"""
import argparse
import math
import os

from PIL import Image, ImageChops, ImageDraw, ImageFilter

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'assets', 'wallet-pass')

SIGNAL_RED = (180, 35, 24)       # #B42318: the app's emergency red, the pass backgroundColor
WHITE = (255, 255, 255)
SS = 8                           # supersampling factor for every shape

# ---- The Star of Life (unit geometry: tip-to-tip size L = 1, origin at the centre, y down) ----
ARM_WIDTH = 0.31                 # three bars, 0.31 L wide and L long, at 0, 60 and 120 degrees
ARM_CORNER = 0.03                # square arm ends, barely softened (never an asterisk)
STAFF_WIDTH = 0.05               # the Rod of Asclepius: a round-capped staff at x = 0 ...
STAFF_TOP, STAFF_BOTTOM = -0.40, 0.40
SNAKE_WIDTH = 0.046              # ... and a snake climbing it: x = A(t) cos(4 pi t), two turns
SNAKE_BOTTOM, SNAKE_TOP = 0.335, -0.225         # y at t = 0 (tail) and t = 1 (neck)
SNAKE_AMP_BOTTOM, SNAKE_AMP_TOP = 0.062, 0.074  # A(t), linear in t
SNAKE_FLARE = 0.02               # tail and neck flared clear of the staff
# The snake crosses the staff at t = 1/8, 3/8, 5/8, 7/8. Each crossing owns the quarter of the
# snake around it; from the tail up the snake passes in front, behind, in front, behind.
FRONT_QUARTERS = ((0.0, 0.25), (0.5, 0.75))
BEHIND_QUARTERS = ((0.25, 0.5), (0.75, 1.0))
GAP = 0.018                      # the gap, in the star colour, between what is in front and behind
HEAD_LENGTH, HEAD_WIDTH, HEAD_TILT = 0.098, 0.064, 14   # an oval along the neck, turned outward
HEAD_OFFSET = 0.27               # head centre beyond the neck's end, in head lengths
SNAKE_STEPS = 128                # the snake is a polyline of 129 points


def _smooth(u):
    u = min(1.0, max(0.0, u))
    return u * u * (3 - 2 * u)


def snake_point(t):
    """x = A(t) cos(4 pi t) plus an outward flare over the first and last eighth; y linear."""
    amp = SNAKE_AMP_BOTTOM + (SNAKE_AMP_TOP - SNAKE_AMP_BOTTOM) * t
    flare = SNAKE_FLARE * ((1 - _smooth(t * 8)) + _smooth((t - 0.875) * 8))
    return (amp * math.cos(4 * math.pi * t) + flare, SNAKE_BOTTOM + (SNAKE_TOP - SNAKE_BOTTOM) * t)


def snake_points(t0=0.0, t1=1.0):
    """The polyline points with t0 <= t <= t1, always from the same 129 samples, so a crossing
    redrawn on top lies exactly on the snake drawn first."""
    return [snake_point(i / SNAKE_STEPS) for i in range(SNAKE_STEPS + 1)
            if t0 - 1e-9 <= i / SNAKE_STEPS <= t1 + 1e-9]


def _hull(points):
    """Convex hull (Andrew's monotone chain)."""
    pts = sorted(set(points))

    def cross(o, a, b):
        return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])

    lower, upper = [], []
    for p in pts:
        while len(lower) >= 2 and cross(lower[-2], lower[-1], p) <= 0:
            lower.pop()
        lower.append(p)
    for p in reversed(pts):
        while len(upper) >= 2 and cross(upper[-2], upper[-1], p) <= 0:
            upper.pop()
        upper.append(p)
    return lower[:-1] + upper[:-1]


def head_polygon():
    """An oval whose centre sits HEAD_OFFSET head lengths past the neck's end, along the neck
    turned HEAD_TILT degrees outward, joined to the neck's round end without a waist (the convex
    hull of both)."""
    (x0, y0), (x1, y1) = snake_point(0.985), snake_point(1.0)
    a = math.atan2(y1 - y0, x1 - x0) + math.radians(HEAD_TILT)
    cx = x1 + math.cos(a) * HEAD_LENGTH * HEAD_OFFSET
    cy = y1 + math.sin(a) * HEAD_LENGTH * HEAD_OFFSET
    pts = []
    for k in range(32):
        u = 2 * math.pi * k / 32
        ex, ey = HEAD_LENGTH / 2 * math.cos(u), HEAD_WIDTH / 2 * math.sin(u)
        pts.append((cx + ex * math.cos(a) - ey * math.sin(a), cy + ex * math.sin(a) + ey * math.cos(a)))
        pts.append((x1 + SNAKE_WIDTH / 2 * math.cos(u), y1 + SNAKE_WIDTH / 2 * math.sin(u)))
    return [(round(x, 4), round(y, 4)) for x, y in _hull(pts)]


def _rot_rect(cx, cy, w, h, ang, r):
    """A rounded rectangle centred on (cx, cy), rotated by `ang`, as a polygon."""
    pts = []
    corners = [(w / 2 - r, -h / 2 + r, -90), (w / 2 - r, h / 2 - r, 0), (-w / 2 + r, h / 2 - r, 90),
               (-w / 2 + r, -h / 2 + r, 180)]
    for ox, oy, start in corners:
        for k in range(9):
            t = math.radians(start + k * 90 / 8)
            pts.append((ox + r * math.cos(t), oy + r * math.sin(t)))
    c, s = math.cos(ang), math.sin(ang)
    return [(cx + x * c - y * s, cy + x * s + y * c) for x, y in pts]


def _stroke(draw, pts, width, fill):
    """A round-capped, round-joined polyline of constant width (what CGContext.strokePath draws),
    stamped as discs along the densely resampled path."""
    rad = width / 2
    step = max(0.5, rad * 0.12)
    out = []
    for (xa, ya), (xb, yb) in zip(pts, pts[1:]):
        k = max(1, int(math.hypot(xb - xa, yb - ya) / step))
        out += [(xa + (xb - xa) * i / k, ya + (yb - ya) * i / k) for i in range(k)]
    out.append(pts[-1])
    for x, y in out:
        draw.ellipse([x - rad, y - rad, x + rad, y + rad], fill=fill)


def star_masks(px, snake=True):
    """(star, rod) as 'L' masks of px x px, painted in this order:
      1. the star (three rounded bars);
      2. the whole snake, in the rod colour;
      3. the staff's gap outline, in the star colour, clipped to the behind quarters of the snake
         (there the snake passes behind the staff);
      4. the staff, in the rod colour;
      5. each front quarter: its gap outline in the star colour, clipped to the staff's band, then
         that quarter again in the rod colour (there the snake passes in front);
      6. the head."""
    n = px * SS
    c = n / 2
    size = n * 0.996

    def place(pts):
        return [(c + x * size, c + y * size) for x, y in pts]

    def mask(draw_fn):
        m = Image.new('L', (n, n), 0)
        draw_fn(ImageDraw.Draw(m))
        return m

    def bars(d):
        for a in (0, 60, 120):
            d.polygon(_rot_rect(c, c, size * ARM_WIDTH, size, math.radians(a), size * ARM_CORNER), fill=255)

    star = mask(bars)
    staff = place([(0, STAFF_TOP), (0, STAFF_BOTTOM)])
    rod = Image.new('L', (n, n), 0)
    if snake:
        rod = ImageChops.lighter(rod, mask(lambda d: _stroke(d, place(snake_points()), SNAKE_WIDTH * size, 255)))
        behind = mask(lambda d: [_stroke(d, place(snake_points(t0, t1)), (SNAKE_WIDTH + 2 * GAP) * size, 255)
                                 for t0, t1 in BEHIND_QUARTERS])
        outline = mask(lambda d: _stroke(d, staff, (STAFF_WIDTH + 2 * GAP) * size, 255))
        rod = ImageChops.subtract(rod, ImageChops.multiply(outline, behind))
    rod = ImageChops.lighter(rod, mask(lambda d: _stroke(d, staff, STAFF_WIDTH * size, 255)))
    if snake:
        hw = (STAFF_WIDTH / 2 + GAP) * size
        band = mask(lambda d: d.rectangle([c - hw, 0, c + hw, n], fill=255))
        for t0, t1 in FRONT_QUARTERS:
            seg = place(snake_points(t0, t1))
            gap = mask(lambda d: _stroke(d, seg, (SNAKE_WIDTH + 2 * GAP) * size, 255))
            rod = ImageChops.subtract(rod, ImageChops.multiply(gap, band))
            rod = ImageChops.lighter(rod, mask(lambda d: _stroke(d, seg, SNAKE_WIDTH * size, 255)))
        rod = ImageChops.lighter(rod, mask(lambda d: d.polygon(place(head_polygon()), fill=255)))
    return star.resize((px, px), Image.LANCZOS), rod.resize((px, px), Image.LANCZOS)


def star_of_life(px, color, rod_color=None, snake=True):
    """RGBA, px x px: the star in `color`; the rod in `rod_color`, or cut out (transparent)."""
    star, rod = star_masks(px, snake)
    out = Image.new('RGBA', (px, px), color + (0,))
    if rod_color is None:
        out.putalpha(ImageChops.subtract(star, rod))
    else:
        out.putalpha(star)
        out.paste(Image.new('RGBA', (px, px), rod_color + (255,)), (0, 0), ImageChops.multiply(rod, star))
    return out


def rounded_mask(w, h, r):
    m = Image.new('L', (w * SS, h * SS), 0)
    ImageDraw.Draw(m).rounded_rectangle([0, 0, w * SS - 1, h * SS - 1], radius=r * SS, fill=255)
    return m.resize((w, h), Image.LANCZOS)


# ---- The three images ---------------------------------------------------------------------------
def icon(scale):
    """29 pt, full bleed and opaque (iOS rounds it). The snake only at @3x: below 60 px it smudges."""
    n = 29 * scale
    im = Image.new('RGBA', (n, n), SIGNAL_RED + (255,))
    star = round(n * 0.72)
    o = (n - star) // 2
    im.alpha_composite(star_of_life(star, WHITE, None, snake=scale >= 3), (o, o))
    return im


def logo(scale):
    """30 x 30 pt, transparent; the star 28 pt tip to tip, its rod showing the pass red through.
    The snake from @2x up."""
    n = 30 * scale
    im = Image.new('RGBA', (n, n), (0, 0, 0, 0))
    star = round(28 * scale)
    o = (n - star) // 2
    im.alpha_composite(star_of_life(star, WHITE, None, snake=scale >= 2), (o, o))
    return im


# Thumbnail geometry, in points (90 x 90 canvas).
PLATE_INSET = 2.0        # room for the plate's soft shadow
PLATE_RADIUS = 17.0
KEYLINE_INSET = 5.0      # from the plate's edge to the keyline's outer edge
KEYLINE_WIDTH = 1.25
STAR_PT = 56.0
SHADOW_COLOR = (40, 4, 2)
SHADOW_ALPHA, SHADOW_BLUR, SHADOW_DY = 0.30, 1.6, 0.9
WARM = (246, 241, 238)   # the plate's faint fall-off toward the bottom (card stock, not plastic)
WARM_MAX = 0.55


def thumbnail(scale):
    """The sign plate: a white rounded square lifted off the red by a soft shadow, a red keyline
    inside it, and the red Star of Life with a white rod. Transparent outside the plate."""
    n = 90 * scale
    im = Image.new('RGBA', (n, n), (0, 0, 0, 0))
    p0 = round(PLATE_INSET * scale)
    pw = n - 2 * p0
    plate = rounded_mask(pw, pw, round(PLATE_RADIUS * scale))

    shadow_alpha = Image.new('L', (n, n), 0)
    shadow_alpha.paste(plate, (p0, p0 + round(SHADOW_DY * scale)))
    shadow_alpha = shadow_alpha.filter(ImageFilter.GaussianBlur(SHADOW_BLUR * scale)).point(
        lambda v: int(v * SHADOW_ALPHA))
    shadow = Image.new('RGBA', (n, n), SHADOW_COLOR + (0,))
    shadow.putalpha(shadow_alpha)
    im.alpha_composite(shadow)

    ramp = Image.linear_gradient('L').resize((pw, pw)).point(lambda v: int(v * WARM_MAX))
    body = Image.composite(Image.new('RGBA', (pw, pw), WARM + (255,)),
                           Image.new('RGBA', (pw, pw), WHITE + (255,)), ramp)
    layer = Image.new('RGBA', (n, n), (0, 0, 0, 0))
    layer.paste(body, (p0, p0), plate)
    im.alpha_composite(layer)

    ring = Image.new('L', (n * SS, n * SS), 0)
    d = ImageDraw.Draw(ring)
    o = (PLATE_INSET + KEYLINE_INSET) * scale * SS
    w = KEYLINE_WIDTH * scale * SS
    rad = (PLATE_RADIUS - KEYLINE_INSET) * scale * SS
    d.rounded_rectangle([o, o, n * SS - o - 1, n * SS - o - 1], radius=rad, fill=255)
    d.rounded_rectangle([o + w, o + w, n * SS - o - w - 1, n * SS - o - w - 1], radius=rad - w, fill=0)
    im.paste(Image.new('RGBA', (n, n), SIGNAL_RED + (255,)), (0, 0), ring.resize((n, n), Image.LANCZOS))

    star = round(STAR_PT * scale)
    so = (n - star) // 2
    im.alpha_composite(star_of_life(star, SIGNAL_RED, WHITE, snake=True), (so, so))
    return im


IMAGES = (('icon', icon, 29, 29), ('logo', logo, 30, 30), ('thumbnail', thumbnail, 90, 90))


def write_all(out):
    os.makedirs(out, exist_ok=True)
    written = []
    for name, make, w, h in IMAGES:
        for scale in (1, 2, 3):
            im = make(scale)
            if im.size != (w * scale, h * scale):
                raise SystemExit('%s @%dx is %s px, PassKit wants %dx%d' % (name, scale, im.size, w * scale, h * scale))
            path = os.path.join(out, '%s%s.png' % (name, '' if scale == 1 else '@%dx' % scale))
            im.save(path, optimize=True)
            written.append(path)
    return written


def preview(path):
    """For review only (never embedded): the icon framed as iOS masks it, then @2x and @1x; the
    logo and the thumbnail on the pass red at @3x, @2x and @1x; the emblem enlarged."""
    sheet = Image.new('RGBA', (1500, 560), (236, 237, 241, 255))
    sheet.paste(Image.new('RGBA', (1150, 520), SIGNAL_RED + (255,)), (330, 20))
    framed = Image.new('RGBA', (87, 87), (0, 0, 0, 0))
    framed.paste(icon(3), (0, 0), rounded_mask(87, 87, 20))
    sheet.alpha_composite(framed, (40, 40))
    sheet.alpha_composite(icon(2), (150, 40))
    sheet.alpha_composite(icon(1), (230, 40))
    sheet.alpha_composite(logo(3), (360, 40))
    sheet.alpha_composite(logo(2), (470, 55))
    sheet.alpha_composite(logo(1), (550, 70))
    sheet.alpha_composite(thumbnail(3), (620, 40))
    sheet.alpha_composite(thumbnail(2), (910, 40))
    sheet.alpha_composite(thumbnail(1), (1110, 40))
    pad = Image.new('RGBA', (220, 220), WHITE + (255,))
    pad.alpha_composite(star_of_life(200, SIGNAL_RED, WHITE), (10, 10))
    sheet.alpha_composite(pad, (40, 320))
    sheet.alpha_composite(star_of_life(200, WHITE, None), (380, 330))
    sheet.convert('RGB').save(path)


def main():
    parser = argparse.ArgumentParser(description='Draw the Provisum Wallet pass art.')
    parser.add_argument('--out', default=OUT, help='directory for the nine PNGs (default assets/wallet-pass)')
    parser.add_argument('--preview', help='also write a review sheet to this PNG')
    args = parser.parse_args()
    for path in write_all(args.out):
        print('%s %s' % (os.path.relpath(path, ROOT), Image.open(path).size))
    if args.preview:
        preview(args.preview)


if __name__ == '__main__':
    main()
