"""Film-print look for TS photos (the KOKET film stocks' processing).

Usage: python -I filmlook.py <in.jpg> <out.jpg> <look> [seed]
Looks: the ids in looks.json (portra, gold, trix, none = grain only, plus any made with the Film Builder)
develop.py calls `develop()` on a positive it has just inverted from a negative.
Deps: numpy, pillow, opencv-python-headless (blur, HSV), scipy (the tone curve) — see requirements.txt.
"""
import json, os, sys, zlib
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

# A look's fields in the order looks.json keeps them (title and notes are for the Film Builder only).
LOOK_FIELDS = ["title", "notes", "mono", "curve", "wb", "sat", "mono_mix", "green_sat", "green_shift", "sky_sat",
               "sky_shift", "shadow_tint", "highlight_tint", "halation", "soft", "diffusion", "diffusion_radius",
               "diffusion_threshold", "vignette", "vignette_radius", "vignette_smoothness", "grain", "grain_size",
               "chroma_grain", "grain_floor", "grain_center", "grain_width"]
LUM = np.array([0.2126, 0.7152, 0.0722], np.float32)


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


def hue_adjust(rgb, look):
    """Mute and shift foliage greens and sky blues (game colours are far more saturated than film)."""
    hsv = cv2.cvtColor(rgb.astype(np.float32), cv2.COLOR_RGB2HSV)  # H 0..360, S 0..1, V 0..1
    h, s = hsv[..., 0], hsv[..., 1]

    def band(center, width):
        d = np.abs(((h - center + 180) % 360) - 180)
        return np.clip(1 - d / width, 0, 1) ** 1.5

    g = band(105, 55)   # yellow-green .. green
    b = band(210, 40)   # sky blue
    s *= 1 + g * (look["green_sat"] - 1) + b * (look["sky_sat"] - 1)
    h += g * look["green_shift"] + b * look["sky_shift"]
    hsv[..., 0] = h % 360
    hsv[..., 1] = np.clip(s * look["sat"], 0, 1)
    return cv2.cvtColor(hsv, cv2.COLOR_HSV2RGB)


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


def process(path_in, path_out, look_name, seed=None):
    img = np.asarray(Image.open(path_in).convert("RGB"), dtype=np.float32) / 255.0
    if seed is None:
        seed = zlib.crc32(path_in.encode())
    out = Image.fromarray(develop(img, look_name, seed))
    # 4:4:4 chroma and q92 so the JPEG encoder doesn't smear the grain away
    out.save(path_out, quality=92, subsampling=0)


def develop(img, look, seed, edge=None):
    """An RGB float32 image (0..1, sRGB) in a look (its id in LOOKS, or the look itself), as uint8 RGB. edge: the lens'
    edge blur to add first (lens.json "edge_blur"), or None for a photo whose edges the camera already blurred."""
    if isinstance(look, str):
        look = LOOKS[look]
    hgt, wid = img.shape[:2]
    scale = max(hgt, wid) / 1500.0  # parameters are tuned for ~1500 px long side

    lin = srgb_to_lin(img)

    # 0. the lens' soft edges, the same for every stock (lens.json): the optics, before anything the film does
    if edge:
        lin = edge_blur(lin, edge)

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

    x = lin_to_srgb(lin).astype(np.float32)

    # 4. colour: mono mix or hue-selective mute
    if look["mono"]:
        m = x @ np.array(look["mono_mix"], np.float32)
        x = np.repeat(m[..., None], 3, axis=2)
    else:
        x = hue_adjust(x, look)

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
