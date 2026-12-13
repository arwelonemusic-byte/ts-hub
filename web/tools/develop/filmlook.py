"""Film-print look for TS photos (the KOKET film stocks' processing).

Usage: python -I filmlook.py <in.jpg> <out.jpg> <look> [seed]
Looks: the ids in looks.json (portra, gold, trix, none = grain only, plus any made with the Film Builder)
develop.py calls `develop()` on a positive it has just inverted from a negative.
Deps: numpy, pillow, opencv-python-headless (blur, HSV saturation), scipy (the tone curve) — see requirements.txt.
"""
import json, math, os, sys, zlib
import numpy as np
import cv2
from PIL import Image

LOOKS_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "looks.json")
# The camera's lenses by the id the shot info names ("lens=helios44"), each the same for every stock (the Film
# Builder's Lens panel): their soft edges ("edge_blur"). NO_LENS is the id of a shot taken with no lens on the camera:
# the game baked its lensless blur into the negative, so it is never a lens here.
LENS_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "lens.json")
NO_LENS = "none"
EDGE_BLUR_FIELDS = ["amount", "radius", "smoothness"]
EDGE_BLUR_SPACING = 1.5  # px between the samples along the longest smear (bilinear, so no visible steps)
EDGE_BLUR_MAX_TAPS = 32  # samples along a smear at most
# The camera's flashes by the id the shot info names ("flash=fe15u"), each the same for every stock: the dust in the
# air its light catches ("dust"). A frame the flash lit has the flash's light in it already (a real light in the game);
# the dust is the hub's. A flash not in flash.json adds nothing.
FLASH_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "flash.json")
DUST_FIELDS = ["count", "variation", "blob_share", "blob_size", "blob_light", "blob_edge", "blob_rim", "speck_size",
               "speck_light"]
DEFAULT_FLASH_COLOR = [1.0, 0.97, 0.92]  # as the game's flash light (TS_FlashLight.et)

# A look's fields in the order looks.json keeps them (title and notes are for the Film Builder only).
LOOK_FIELDS = ["title", "notes", "mono", "curve", "wb", "sat", "mono_mix", "hsl_hue", "hsl_sat", "hsl_lum",
               "shadow_tint", "highlight_tint", "halation", "soft", "clarity", "clarity_radius", "diffusion",
               "diffusion_radius", "diffusion_threshold", "vignette", "vignette_radius", "vignette_smoothness", "grain",
               "grain_size", "chroma_grain", "grain_floor", "grain_center", "grain_width"]
LUM = np.array([0.2126, 0.7152, 0.0722], np.float32)

# The colour mixer (colour_mix, the Film Builder's Colour panel, like Lightroom's HSL): eight colours, each with a hue
# shift (hsl_hue, degrees of OKLab hue), a saturation (hsl_sat, OKLab chroma times this) and a luminance (hsl_lum, stops
# of light). HSL_HUES = each colour's OKLab hue: sRGB red, orange (1, .5, 0), yellow, green, aqua (0, 1, 1), blue,
# purple (.5, 0, 1) and magenta. Between two neighbouring colours a pixel's setting is a smoothstep blend of theirs.
HSL_COLOURS = ["red", "orange", "yellow", "green", "aqua", "blue", "purple", "magenta"]
HSL_HUES = np.array([29, 53, 110, 142, 195, 264, 294, 328], np.float32)
HSL_NEUTRAL = {"hsl_hue": [0.0] * 8, "hsl_sat": [1.0] * 8, "hsl_lum": [0.0] * 8}
# Luminance only moves colours: none on greys, full from LUM_GATE[1] of OKLab chroma (game foliage and sky ~0.08)
LUM_GATE = (0.015, 0.08)
# Linear sRGB → LMS → OKLab (Björn Ottosson's matrices) and back
OK_M1 = np.array([[0.4122214708, 0.5363325363, 0.0514459929],
                  [0.2119034982, 0.6806995451, 0.1073969566],
                  [0.0883024619, 0.2817188376, 0.6299787005]], np.float32)
OK_M2 = np.array([[0.2104542553, 0.7936177850, -0.0040720468],
                  [1.9779984951, -2.4285922050, 0.4505937099],
                  [0.0259040371, 0.7827717662, -0.8086757660]], np.float32)
OK_M1_INV = np.linalg.inv(OK_M1.astype(np.float64)).astype(np.float32)
OK_M2_INV = np.linalg.inv(OK_M2.astype(np.float64)).astype(np.float32)

# Clarity (Lightroom's): local contrast of log2 luminance against a base layer that a self-guided filter keeps edge-aware.
# CLARITY_EPS (stops squared) = how big a brightness step the base follows instead of smoothing it over: an edge that
# much stronger than the neighbourhood's texture keeps no halo (tried on game photos 2026-12-13: a plain Gaussian base
# haloed roofs against the sky, 0.5 a little, 0.02..0.1 none). CLARITY_FLOOR keeps black out of log2.
CLARITY_EPS = 0.1
CLARITY_FLOOR = 1e-4


def load_looks(path=LOOKS_FILE):
    """The film looks by id (looks.json, edited with the Film Builder: builder.py)."""
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def dump_looks(looks):
    """looks.json text: one look per block, one field per line, in LOOK_FIELDS order."""
    blocks = []
    for look_id, look in looks.items():
        fields = [f for f in LOOK_FIELDS if f in look] + [f for f in look if f not in LOOK_FIELDS]
        body = ",\n".join(f"    {json.dumps(f)}: {json.dumps(look[f], ensure_ascii=False)}" for f in fields)
        blocks.append(f"  {json.dumps(look_id)}: {{\n{body}\n  }}")
    return "{\n" + ",\n".join(blocks) + "\n}\n"


LOOKS = load_looks()


def load_lenses(path=LENS_FILE):
    """The lenses by id (lens.json): {"helios44": {"title": ..., "edge_blur": {"amount", "radius", "smoothness"}}}."""
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def dump_lenses(lenses):
    """lens.json text: one lens per block, its title, then edge_blur with one field per line in EDGE_BLUR_FIELDS
    order."""
    blocks = []
    for lens_id, lens in lenses.items():
        blur = lens["edge_blur"]
        body = ",\n".join(f"      {json.dumps(f)}: {json.dumps(blur[f])}" for f in EDGE_BLUR_FIELDS)
        blocks.append(f"  {json.dumps(lens_id)}: {{\n"
                      + f'    "title": {json.dumps(lens.get("title", ""), ensure_ascii=False)},\n'
                      + f'    "edge_blur": {{\n{body}\n    }}\n  }}')
    return "{\n" + ",\n".join(blocks) + "\n}\n"


LENSES = load_lenses()


def load_flashes(path=FLASH_FILE):
    """The flashes by id (flash.json): {"fe15u": {"title": ..., "color": [r, g, b], "dust": {DUST_FIELDS}}}."""
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def dump_flashes(flashes):
    """flash.json text: one flash per block, its title and colour, then dust with one field per line in DUST_FIELDS
    order."""
    blocks = []
    for flash_id, flash in flashes.items():
        dust = flash["dust"]
        body = ",\n".join(f"      {json.dumps(f)}: {json.dumps(dust[f])}" for f in DUST_FIELDS)
        blocks.append(f"  {json.dumps(flash_id)}: {{\n"
                      + f'    "title": {json.dumps(flash.get("title", ""), ensure_ascii=False)},\n'
                      + f'    "color": {json.dumps(flash.get("color", DEFAULT_FLASH_COLOR))},\n'
                      + f'    "dust": {{\n{body}\n    }}\n  }}')
    return "{\n" + ",\n".join(blocks) + "\n}\n"


FLASHES = load_flashes()


def srgb_to_lin(x):
    return np.where(x <= 0.04045, x / 12.92, ((x + 0.055) / 1.055) ** 2.4)


def lin_to_srgb(x):
    x = np.clip(x, 0, 1)
    return np.where(x <= 0.0031308, x * 12.92, 1.055 * x ** (1 / 2.4) - 0.055)


def tone_curve(x, pts):
    xs, ys = zip(*pts)
    # monotone cubic through the control points, sampled into a 4096-entry LUT
    from scipy.interpolate import PchipInterpolator
    lut = PchipInterpolator(xs, ys)(np.linspace(0, 1, 4096)).astype(np.float32)
    idx = np.clip((x * 4095).astype(np.int32), 0, 4095)
    return lut[idx]


def saturate(rgb, sat):
    """The look's overall saturation: OpenCV's HSV saturation of the sRGB-encoded colour, times sat."""
    hsv = cv2.cvtColor(rgb.astype(np.float32), cv2.COLOR_RGB2HSV)  # H 0..360, S 0..1, V 0..1
    hsv[..., 1] = np.clip(hsv[..., 1] * sat, 0, 1)
    return cv2.cvtColor(hsv, cv2.COLOR_HSV2RGB)


def hsl_settings(look):
    """The look's colour mixer settings as three float32 arrays in HSL_COLOURS order: hue, saturation, luminance."""
    return tuple(np.array(look.get(f, HSL_NEUTRAL[f]), np.float32) for f in ("hsl_hue", "hsl_sat", "hsl_lum"))


def hsl_blend(h, values):
    """Each pixel's setting at its OKLab hue h (degrees, 0..360) from the eight colours' values (HSL_COLOURS order): a
    smoothstep blend of the two colours its hue lies between, so a colour's setting fades out at its neighbours' hues
    and every hue's weights add up to one. Between magenta and red the blend wraps round."""
    hues = np.concatenate([HSL_HUES[-1:] - 360, HSL_HUES, HSL_HUES[:1] + 360])
    vals = np.concatenate([values[-1:], values, values[:1]]).astype(np.float32)
    i = np.clip(np.searchsorted(hues, h, side="right") - 1, 0, len(hues) - 2)
    t = np.clip((h - hues[i]) / (hues[i + 1] - hues[i]), 0, 1)
    return vals[i] + (vals[i + 1] - vals[i]) * (t * t * (3 - 2 * t))


def colour_mix(lin, look):
    """The colour mixer (HSL_COLOURS, the look's hsl_hue / hsl_sat / hsl_lum) on linear light. In OKLab each pixel's
    hue turns by its hue setting and its chroma is multiplied by its saturation, at the same lightness; then its light
    is multiplied by 2^luminance, which keeps its OKLab hue and its chroma for its lightness, faded out towards grey
    (LUM_GATE: a grey's hue is noise). Every setting is read at the pixel's own hue (hsl_blend). A colour pushed below
    black in a channel is pulled towards its own grey (Rec. 709 luminance) until it fits. Neutral settings return lin
    itself, untouched."""
    hue, sat, lum = hsl_settings(look)
    if not (hue.any() or (sat != 1).any() or lum.any()):
        return lin
    lab = np.cbrt(lin @ OK_M1.T) @ OK_M2.T
    chroma = np.hypot(lab[..., 1], lab[..., 2])
    h = np.degrees(np.arctan2(lab[..., 2], lab[..., 1])) % np.float32(360)
    turn = np.radians(h + hsl_blend(h, hue))
    c = chroma * np.maximum(hsl_blend(h, sat), 0)
    lab = np.stack([lab[..., 0], c * np.cos(turn), c * np.sin(turn)], axis=-1)
    out = ((lab @ OK_M2_INV.T) ** 3) @ OK_M1_INV.T
    t = np.clip((chroma - np.float32(LUM_GATE[0])) / np.float32(LUM_GATE[1] - LUM_GATE[0]), 0, 1)
    out *= np.exp2(hsl_blend(h, lum) * (t * t * (3 - 2 * t)))[..., None]
    y = np.maximum(out @ LUM, 0)[..., None]
    low = out.min(axis=-1, keepdims=True)
    fit = np.where(low < 0, y / np.maximum(y - low, np.float32(1e-9)), 1)
    return (y + (out - y) * fit).astype(np.float32)


def grain_field(shape, size, seed, chroma):
    rng = np.random.default_rng(seed)
    hgt, wid = shape

    def octave(sigma):
        n = rng.standard_normal((hgt, wid)).astype(np.float32)
        n = cv2.GaussianBlur(n, (0, 0), sigma)
        return n / (n.std() + 1e-6)

    mono = octave(size) + 0.45 * octave(size * 2.2)
    mono /= mono.std()
    out = np.repeat(mono[..., None], 3, axis=2)
    if chroma > 0:
        for c in range(3):
            out[..., c] = (1 - chroma) * out[..., c] + chroma * octave(size * 1.3)
    return out


def vignette_mask(shape, look):
    """The share of light reaching each pixel: 1 inside vignette_radius, falling with a smoothstep over
    vignette_smoothness to 1 - vignette. Distances are in half-diagonals from the centre (1 = the corners), so the
    falloff is round like a lens', whatever the frame's shape."""
    hgt, wid = shape
    y = np.arange(hgt, dtype=np.float32) + np.float32(0.5) - np.float32(hgt / 2)
    x = np.arange(wid, dtype=np.float32) + np.float32(0.5) - np.float32(wid / 2)
    half_diag = np.float32(np.hypot(hgt, wid) / 2)
    r = np.sqrt(x[None, :] * x[None, :] + y[:, None] * y[:, None]) / half_diag
    start = look.get("vignette_radius", 0.5)
    width = max(look.get("vignette_smoothness", 0.5), 1e-4)
    t = np.clip((r - start) / width, 0, 1)
    return (1 - look["vignette"] * (t * t * (3 - 2 * t))).astype(np.float32)


def clarity(lin, look, scale):
    """The look's clarity on linear light: each pixel's log2 luminance moved away from (clarity > 0) or towards
    (clarity < 0) a base layer, by clarity × the difference, weighted to the midtones (4t(1 - t), t = the base's
    sRGB-encoded brightness: none at black and white). The base is a self-guided filter of the log2 luminance (He et
    al., with Gaussian windows of clarity_radius px at 1500 px long side: OpenCV's kernel and reflect-101 border, as
    every blur here), so a strong edge keeps no halo (CLARITY_EPS). Only the light changes: the colour's ratios stay.
    clarity 0 returns lin itself, untouched."""
    amount = float(look.get("clarity", 0))
    if amount == 0:
        return lin
    sigma = float(look.get("clarity_radius", 25)) * scale
    i = np.log2(np.maximum(lin @ LUM, np.float32(CLARITY_FLOOR))).astype(np.float32)
    mean = cv2.GaussianBlur(i, (0, 0), sigma)
    var = np.maximum(cv2.GaussianBlur(i * i, (0, 0), sigma) - mean * mean, 0)
    a = var / (var + np.float32(CLARITY_EPS))
    b = mean - a * mean
    base = cv2.GaussianBlur(a, (0, 0), sigma) * i + cv2.GaussianBlur(b, (0, 0), sigma)
    t = lin_to_srgb(np.exp2(base)).astype(np.float32)
    weight = 4 * t * (1 - t)
    return (lin * np.exp2(np.float32(amount) * weight * (i - base))[..., None]).astype(np.float32)


def edge_taps(blur, shape):
    """How many samples edge_blur takes along a smear: one per EDGE_BLUR_SPACING px of the longest one (the corners')."""
    half_diag = np.hypot(shape[0], shape[1]) / 2
    return int(min(EDGE_BLUR_MAX_TAPS, max(1, np.ceil(blur["amount"] * half_diag / EDGE_BLUR_SPACING))))


def edge_blur(lin, blur):
    """The lens' soft edges (lens.json "edge_blur"): each pixel smeared along the line through the frame's centre, over
    `amount` × its distance from the centre (centred on the pixel), faded in from `radius` over `smoothness` with a
    smoothstep. Distances are in half-diagonals (1 = the corners), so the blur is round like a lens' and turns with the
    frame: a portrait print gets a landscape one's blur, rotated. Sampled evenly along the smear (edge_taps), bilinear,
    OpenCV's reflect-101 border; the Film Builder's EDGE GLSL does the same."""
    amount = float(blur.get("amount", 0))
    if amount <= 0:
        return lin
    hgt, wid = lin.shape[:2]
    y = np.arange(hgt, dtype=np.float32) + np.float32(0.5) - np.float32(hgt / 2)
    x = np.arange(wid, dtype=np.float32) + np.float32(0.5) - np.float32(wid / 2)
    half_diag = np.float32(np.hypot(hgt, wid) / 2)
    r = np.sqrt(x[None, :] * x[None, :] + y[:, None] * y[:, None]) / half_diag
    t = np.clip((r - np.float32(blur.get("radius", 0.5))) / np.float32(max(blur.get("smoothness", 0.5), 1e-4)), 0, 1)
    length = np.float32(amount) * (t * t * (3 - 2 * t))   # the smear, as a share of the distance from the centre
    # A sample at s (-0.5 .. 0.5 along the smear) reads the pixel's own position scaled about the centre by 1 + s·length:
    # map = at + step·s, with at = the pixel itself and step = its offset from the centre times the smear
    at_x = np.ascontiguousarray(np.broadcast_to(x[None, :] + np.float32(wid / 2 - 0.5), (hgt, wid)))
    at_y = np.ascontiguousarray(np.broadcast_to(y[:, None] + np.float32(hgt / 2 - 0.5), (hgt, wid)))
    step_x = (x[None, :] * length).astype(np.float32)
    step_y = (y[:, None] * length).astype(np.float32)
    taps = edge_taps(blur, (hgt, wid))
    acc = np.zeros_like(lin)
    for i in range(taps):
        s = (i + 0.5) / taps - 0.5
        acc += cv2.remap(lin, cv2.scaleAdd(step_x, s, at_x), cv2.scaleAdd(step_y, s, at_y), cv2.INTER_LINEAR,
                         borderMode=cv2.BORDER_REFLECT_101)
    return acc / np.float32(taps)


def hash32(x):
    """A 32-bit integer hash (Chris Wellons' lowbias32): the dust's random numbers. The Film Builder's hash32 is the
    same, so its live preview places the same dust as the developer."""
    x &= 0xFFFFFFFF
    x ^= x >> 16
    x = (x * 0x7FEB352D) & 0xFFFFFFFF
    x ^= x >> 15
    x = (x * 0x846CA68B) & 0xFFFFFFFF
    x ^= x >> 16
    return x


DUST_SALT = 0xD0571E55  # keeps the dust's numbers apart from anything else seeded by the negative
MAX_DUST = 2000         # particles in one frame at most


def dust_particles(shape, dust, seed):
    """The dust a flash lit in one frame, as (blob, x, y, size, light) in px of a frame this shape (y from the top):
    blob True = an out-of-focus blob (size = its radius), False = a sharp speck (size = its Gaussian sigma); light =
    linear light added at its middle. Random, but the same for the same negative (seed): how dusty the air was (count,
    times a log-normal spread per frame: some frames clean, some thick with it), then each particle's place (anywhere
    in the frame), kind (blob_share of them are blobs), size (blob_size: radius range as a share of the frame's short
    side, log-uniform; speck_size: sigma range in px at 1500 px long side) and light (blob_light / speck_light at most;
    specks mostly faint, a few bright).
    The numbers are hash32 of the seed and a running index: the count takes indices 0-2, particle i takes 3 + 5i ..
    7 + 5i whatever the settings, so a change of count only adds or drops particles at the end, and a change of
    blob_share turns some into the other kind in place. Plain double arithmetic, step for step as the Film Builder's
    dustParticles."""
    hgt, wid = shape
    short = min(hgt, wid)
    scale = max(hgt, wid) / 1500.0
    base = hash32(seed ^ DUST_SALT)

    def u(n):
        return (hash32(base ^ n) + 0.5) / 4294967296.0

    spread = float(dust.get("variation", 0))
    z = math.sqrt(-2.0 * math.log(u(0))) * math.cos(2.0 * math.pi * u(1))
    mean = float(dust.get("count", 0)) * math.exp(spread * z - spread * spread / 2.0)
    n = min(int(max(mean, 0.0) + u(2)), MAX_DUST)
    blob_lo, blob_hi = (max(float(v), 1e-6) for v in dust.get("blob_size", [0.01, 0.05]))
    speck_lo, speck_hi = (float(v) for v in dust.get("speck_size", [0.6, 1.4]))
    share = float(dust.get("blob_share", 0))
    blob_light = float(dust.get("blob_light", 0))
    speck_light = float(dust.get("speck_light", 0))
    out = []
    for i in range(n):
        k = 3 + 5 * i
        ux, uy, kind, size, light = u(k), u(k + 1), u(k + 2), u(k + 3), u(k + 4)
        if kind < share:
            radius = math.exp(math.log(blob_lo) + size * (math.log(blob_hi) - math.log(blob_lo))) * short
            out.append((True, ux * wid, uy * hgt, radius, blob_light * (0.35 + 0.65 * light)))
        else:
            sigma = (speck_lo + size * (speck_hi - speck_lo)) * scale
            out.append((False, ux * wid, uy * hgt, sigma, speck_light * (0.1 + 0.9 * light * light)))
    return out


def dust_spots(particles, dust, shape):
    """What drawing each particle takes, as (blob, x, y, size, light, edge, x0, x1, y0, y1): a speck's sigma is at least
    half a pixel, a blob's edge is blob_edge × its radius (at least a pixel), and x0..x1 / y0..y1 (end excluded) the
    pixels it reaches (a blob to its edge's end, a speck to 4 sigma). The Film Builder's dustSpots is the same."""
    hgt, wid = shape
    edge_share = float(dust.get("blob_edge", 0.2))
    out = []
    for blob, x, y, size, light in particles:
        if blob:
            edge = max(edge_share * size, 1.0)
            reach = size + edge
        else:
            edge = 0.0
            size = max(size, 0.5)
            reach = 4 * size
        x0, x1 = max(int(x - reach), 0), min(math.ceil(x + reach), wid)
        y0, y1 = max(int(y - reach), 0), min(math.ceil(y + reach), hgt)
        if x0 < x1 and y0 < y1:
            out.append((blob, x, y, size, light, edge, x0, x1, y0, y1))
    return out


def add_dust(lin, particles, dust, color):
    """The particles' light added to the linear image, in the flash's colour, in float32 (as the Film Builder's DUST
    GLSL). A blob is a translucent disc, its edge softened with a smoothstep over its edge width, brighter towards the
    rim by blob_rim (a defocused point through a real lens isn't evenly lit); a speck is a small Gaussian dot."""
    hgt, wid = lin.shape[:2]
    acc = np.zeros((hgt, wid), np.float32)
    rim = np.float32(dust.get("blob_rim", 0))
    for blob, x, y, size, light, edge, x0, x1, y0, y1 in dust_spots(particles, dust, (hgt, wid)):
        dx = (np.arange(x0, x1, dtype=np.float32) + np.float32(0.5)) - np.float32(x)
        dy = (np.arange(y0, y1, dtype=np.float32) + np.float32(0.5)) - np.float32(y)
        d = np.sqrt(dx[None, :] * dx[None, :] + dy[:, None] * dy[:, None])
        size = np.float32(size)
        if blob:
            edge = np.maximum(np.float32(dust.get("blob_edge", 0.2)) * size, np.float32(1))
            t = np.clip((d - (size - edge / np.float32(2))) / edge, 0, 1)
            inside = 1 - t * t * (3 - 2 * t)
            r = np.clip((d / size - np.float32(0.5)) / np.float32(0.5), 0, 1)
            spot = inside * (1 + rim * r * r * (3 - 2 * r))
        else:
            spot = np.exp(-(d * d) / (np.float32(2) * size * size))
        acc[y0:y1, x0:x1] += np.float32(light) * spot
    return lin + acc[..., None] * np.array(color, np.float32)


def process(path_in, path_out, look_name, seed=None):
    img = np.asarray(Image.open(path_in).convert("RGB"), dtype=np.float32) / 255.0
    if seed is None:
        seed = zlib.crc32(path_in.encode())
    out = Image.fromarray(develop(img, look_name, seed))
    # 4:4:4 chroma and q92 so the JPEG encoder doesn't smear the grain away
    out.save(path_out, quality=92, subsampling=0)


def develop(img, look, seed, edge=None, flash=None):
    """An RGB float32 image (0..1, sRGB) in a look (its id in LOOKS, or the look itself), as uint8 RGB. edge: the lens'
    edge blur to add first (lens.json "edge_blur"), or None for a photo whose edges the camera already blurred. flash:
    the flash that lit the frame (a flash.json entry: its dust and colour), or None."""
    return print_light(exposure_light(img, seed, edge, flash), look, seed)


def exposure_light(img, seed, edge=None, flash=None):
    """One exposure's light on the film, in linear light: the positive (RGB float32 0..1, sRGB), the dust its flash
    lit and its lens' soft edges. A double exposure sums these, one per exposure (combine_exposures)."""
    hgt, wid = img.shape[:2]
    lin = srgb_to_lin(img)

    # 0-. the dust in the air the flash lit: light in front of the lens, so the lens and the film treat it as the scene
    if flash and flash.get("dust"):
        dust = flash["dust"]
        lin = add_dust(lin, dust_particles((hgt, wid), dust, seed), dust, flash.get("color", DEFAULT_FLASH_COLOR))

    # 0. the lens' soft edges, the same for every stock (lens.json): the optics, before anything the film does
    if edge:
        lin = edge_blur(lin, edge)
    return lin


SHOULDER_KNEE = np.float32(0.8)  # combine_exposures: summed light above this is compressed towards 1


def combine_exposures(lights):
    """Several exposures on one frame (a double exposure), as one frame's light: each exposure's light (exposure_light)
    turned and scaled onto the first's frame, then added up. The film adds light: where either exposure was bright the
    frame is bright, and the dark of one shows the other. The sum can pass white, so above SHOULDER_KNEE it is
    compressed towards 1 (a film's shoulder, smooth and with the same slope at the knee) instead of clipping.
    A frame of the other orientation was taken with the camera turned: a portrait exposure on a landscape frame is
    turned a quarter clockwise (the camera turned anticlockwise, as seen by the photographer), a landscape one on a
    portrait frame anticlockwise. Exposures of another size are resized to the first's."""
    total = lights[0].astype(np.float32).copy()
    for lin in lights[1:]:
        add_exposure(total, lin)
    return film_shoulder(total)


def add_exposure(total, lin):
    """One more exposure's light added onto a frame's running sum (float32, changed in place), turned and resized onto
    its frame as combine_exposures says. develop.py adds a frame's exposures one at a time this way, so a frame of
    many exposures never holds them all in memory at once (the same sums, in the same order, as combine_exposures)."""
    hgt, wid = total.shape[:2]
    if (lin.shape[0] > lin.shape[1]) != (hgt > wid):
        lin = np.rot90(lin, k=-1 if wid > hgt else 1)
    if lin.shape[:2] != (hgt, wid):
        shrink = lin.shape[0] * lin.shape[1] > hgt * wid
        lin = cv2.resize(np.ascontiguousarray(lin), (wid, hgt),
                         interpolation=cv2.INTER_AREA if shrink else cv2.INTER_LINEAR)
    total += lin
    return total


def film_shoulder(total):
    """The summed light of several exposures, compressed towards 1 above SHOULDER_KNEE (combine_exposures)."""
    span = np.float32(1) - SHOULDER_KNEE
    over = np.maximum(total - SHOULDER_KNEE, 0)
    return np.where(total > SHOULDER_KNEE, SHOULDER_KNEE + span * (1 - np.exp(-over / span)), total).astype(np.float32)


def print_light(lin, look, seed):
    """A frame's light (linear, exposure_light / combine_exposures) through a look (its id in LOOKS, or the look
    itself): the stock's softness, diffusion, vignette, halation, colour, curve and grain. uint8 RGB."""
    if isinstance(look, str):
        look = LOOKS[look]
    hgt, wid = lin.shape[:2]
    scale = max(hgt, wid) / 1500.0  # parameters are tuned for ~1500 px long side

    # 1. lens/film softness (game renders are razor sharp and aliased)
    if look["soft"] > 0:
        lin = cv2.GaussianBlur(lin, (0, 0), look["soft"] * scale)

    # 1a. diffusion: a soft-focus filter (Softar / Pro-Mist) in front of the lens scatters a share of the light into a
    #     wide halo: bright areas spill into the dark around them and the whole frame loses contrast. Only the light
    #     above diffusion_threshold (linear luminance; 0 = all of it) scatters, keeping its colour, and what spills out
    #     of a pixel is taken from it, so the frame's total light stays the same.
    if look.get("diffusion", 0) > 0:
        lum = lin @ LUM
        above = np.maximum(lum - np.float32(look.get("diffusion_threshold", 0.3)), 0) / np.maximum(lum, np.float32(1e-6))
        src = lin * above[..., None]
        halo = cv2.GaussianBlur(src, (0, 0), look.get("diffusion_radius", 20) * scale)
        lin = lin + np.float32(look["diffusion"]) * (halo - src)

    # 1c. clarity: midtone local contrast, on the light as the lens left it (before the vignette and halation)
    lin = clarity(lin, look, scale)

    # 1b. vignette: the lens' light falloff towards the corners, on the light itself (before the film responds)
    if look.get("vignette", 0) > 0:
        lin = lin * vignette_mask((hgt, wid), look)[..., None]

    # 2. halation: a red-orange glow bleeding from bright highlights into the dark around them
    if look["halation"] > 0:
        lum = lin @ np.array([0.2126, 0.7152, 0.0722], np.float32)
        hi = np.clip((lum - 0.55) / 0.45, 0, 1) ** 2
        glow = cv2.GaussianBlur(hi, (0, 0), 7 * scale)
        lin = lin + look["halation"] * glow[..., None] * np.array([1.0, 0.38, 0.14], np.float32) * (1 - lin)

    # 3. white balance in linear light
    lin = lin * np.array(look["wb"], np.float32)

    # 4. colour: the colour mixer (a colour look), then the mono mix or the overall saturation
    if not look["mono"]:
        lin = colour_mix(lin, look)
    x = lin_to_srgb(lin).astype(np.float32)
    if look["mono"]:
        m = x @ np.array(look["mono_mix"], np.float32)
        x = np.repeat(m[..., None], 3, axis=2)
    else:
        x = saturate(x, look["sat"])

    # 5. tone curve (lifted blacks, rolled-off whites = print paper, not a monitor)
    x = tone_curve(np.clip(x, 0, 1), look["curve"])

    # 6. split toning
    lum = x @ np.array([0.2126, 0.7152, 0.0722], np.float32)
    x = x + (1 - lum)[..., None] ** 2 * np.array(look["shadow_tint"], np.float32) \
          + lum[..., None] ** 2 * np.array(look["highlight_tint"], np.float32)

    # 7. grain: full strength at grain_center, fading over grain_width either side to grain_floor (a share of the
    #    full strength); 0.30 / 0.5 / 0.5 = strongest in the midtones, weaker in deep shadows and clean highlights
    if look["grain"] > 0:
        lum = np.clip(x @ np.array([0.2126, 0.7152, 0.0722], np.float32), 0, 1)
        floor = look.get("grain_floor", 0.30)
        d = (lum - look.get("grain_center", 0.5)) / look.get("grain_width", 0.5)
        amp = look["grain"] * (floor + (1 - floor) * np.maximum(0, 1 - d * d))
        x = x + amp[..., None] * grain_field((hgt, wid), look["grain_size"] * scale, seed, look["chroma_grain"])

    return (np.clip(x, 0, 1) * 255 + 0.5).astype(np.uint8)


if __name__ == "__main__":
    process(sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4]) if len(sys.argv) > 4 else None)
