"""Film-print look for TS photos (the KOKET film stocks' processing).

Usage: python -I filmlook.py <in.jpg> <out.jpg> <look> [seed]
Looks: portra, gold, trix, none (grain only)
develop.py calls `develop()` on a positive it has just inverted from a negative.
Deps: numpy, pillow, opencv-python-headless (blur, HSV), scipy (the tone curve) — see requirements.txt.
"""
import sys, zlib
import numpy as np
import cv2
from PIL import Image

LOOKS = {
    # Soft professional colour negative: lifted blacks, gentle shoulder, muted olive greens,
    # cool shadows / warm highlights, fine grain.
    "portra": dict(
        curve=[(0, .055), (.10, .125), (.30, .325), (.50, .53), (.75, .77), (.90, .89), (1, .95)],
        wb=(1.02, 1.0, 0.97), sat=0.90,
        green_sat=0.74, green_shift=-9, sky_sat=0.95, sky_shift=-4,
        shadow_tint=(-0.012, 0.004, 0.018), highlight_tint=(0.020, 0.008, -0.016),
        halation=0.20, soft=0.55, grain=0.026, grain_size=0.75, chroma_grain=0.30, mono=False),
    # Warm 90s consumer film (Gold/Superia feel): punchier, yellow-green cast, more grain.
    "gold": dict(
        curve=[(0, .035), (.15, .13), (.35, .345), (.55, .585), (.80, .845), (1, .97)],
        wb=(1.05, 1.01, 0.90), sat=1.02,
        green_sat=0.82, green_shift=-14, sky_sat=0.95, sky_shift=-3,
        shadow_tint=(0.006, 0.0, 0.020), highlight_tint=(0.035, 0.020, -0.030),
        halation=0.28, soft=0.65, grain=0.040, grain_size=0.9, chroma_grain=0.40, mono=False),
    # Black-and-white Tri-X style: orange-filter mix (dark skies), firm contrast, coarse grain.
    "trix": dict(
        curve=[(0, .04), (.10, .085), (.30, .30), (.55, .585), (.80, .835), (1, .96)],
        wb=(1, 1, 1), sat=0.0, mono_mix=(0.34, 0.56, 0.10),
        green_sat=1, green_shift=0, sky_sat=1, sky_shift=0,
        shadow_tint=(0, 0, 0), highlight_tint=(0.010, 0.006, -0.004),
        halation=0.0, soft=0.6, grain=0.036, grain_size=0.85, chroma_grain=0.0, mono=True),
    "none": dict(
        curve=[(0, 0), (1, 1)], wb=(1, 1, 1), sat=1, green_sat=1, green_shift=0, sky_sat=1, sky_shift=0,
        shadow_tint=(0, 0, 0), highlight_tint=(0, 0, 0), halation=0, soft=0.55, grain=0.030,
        grain_size=0.75, chroma_grain=0.30, mono=False),
}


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


def process(path_in, path_out, look_name, seed=None):
    img = np.asarray(Image.open(path_in).convert("RGB"), dtype=np.float32) / 255.0
    if seed is None:
        seed = zlib.crc32(path_in.encode())
    out = Image.fromarray(develop(img, look_name, seed))
    # 4:4:4 chroma and q92 so the JPEG encoder doesn't smear the grain away
    out.save(path_out, quality=92, subsampling=0)


def develop(img, look_name, seed):
    """An RGB float32 image (0..1, sRGB) in the stock's look, as uint8 RGB."""
    look = LOOKS[look_name]
    hgt, wid = img.shape[:2]
    scale = max(hgt, wid) / 1500.0  # parameters are tuned for ~1500 px long side

    lin = srgb_to_lin(img)

    # 1. lens/film softness (game renders are razor sharp and aliased)
    if look["soft"] > 0:
        lin = cv2.GaussianBlur(lin, (0, 0), look["soft"] * scale)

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

    # 7. grain: strongest in the midtones, weaker in deep shadows and clean highlights
    if look["grain"] > 0:
        lum = np.clip(x @ np.array([0.2126, 0.7152, 0.0722], np.float32), 0, 1)
        amp = look["grain"] * (0.30 + 0.70 * (1 - (2 * lum - 1) ** 2))
        x = x + amp[..., None] * grain_field((hgt, wid), look["grain_size"] * scale, seed, look["chroma_grain"])

    return (np.clip(x, 0, 1) * 255 + 0.5).astype(np.uint8)


if __name__ == "__main__":
    process(sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4]) if len(sys.argv) > 4 else None)
