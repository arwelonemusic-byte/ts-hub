"""«Проявка плёнки» (/koket): develops one job's KOKET negatives into prints.

Usage: python -I develop.py <job dir>
  <job dir>/in/NN.jpg   the uploaded negatives, as the camera wrote them (Koket Camera addon, TS_PhotoNegative)
  <job dir>/out/        written here: NN.jpg (the print, q92 4:4:4) and NN_t.jpg (640 px, for the grid)
  <job dir>/manifest.json   written last: the prints in the order they were taken, and the files refused

Each negative carries its shot info in a JPEG COM segment ("look=..;stock=..;exposure=..;roll=..;taken=..;
neg=c41|bw;base=RRGGBB"). The negative is inverted with its own base (pos = 255 - neg * 255 / base; a bw negative
is grey already) and then given its stock's look by filmlook.develop. A negative whose shot info names a lens of
lens.json ("lens=helios44", the camera since 2026-12-05) has sharp edges: that lens' soft edges are added first, the
same for every stock. Any other negative gets none: "lens=none" (shot with no lens on the camera; its lensless blur
is baked in), an unknown lens, or no lens key (older shots, the game's own edge blur baked in). Progress goes to
stdout as "progress <done> <total>" lines; the hub reads them.
"""
import io
import json
import os
import re
import sys
import zlib

import numpy as np
from PIL import Image

# Run with -I (isolated): the script's own folder is not on the path, so add it for filmlook.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import filmlook  # noqa: E402

MAX_SIDE = 2400  # a 4K crop is developed at this size: same look, a quarter of the work
THUMB_SIDE = 640
KINDS = {"c41", "bw"}
DEFAULT_LOOK = {"c41": "portra", "bw": "trix"}
PLAIN = re.compile(r"^[A-Za-z0-9_:-]{0,48}$")


class Refused(Exception):
    pass


def read_comment(data):
    """The first COM segment before the scan, as text; None when there is none."""
    if data[:2] != b"\xff\xd8":
        raise Refused("notJpeg")
    i = 2
    while i + 4 <= len(data):
        if data[i] != 0xFF:
            return None
        marker = data[i + 1]
        if marker == 0xDA:
            return None
        length = (data[i + 2] << 8) | data[i + 3]
        if marker == 0xFE:
            return data[i + 4:i + 2 + length].decode("ascii", "replace")
        i += 2 + length
    return None


def shot_info(data):
    text = read_comment(data)
    if not text:
        raise Refused("noInfo")
    info = {}
    for part in text.split(";"):
        key, _, value = part.partition("=")
        if key and PLAIN.match(value):
            info[key] = value
    if info.get("neg") not in KINDS:
        raise Refused("notNegative")
    base = info.get("base", "")
    if not re.fullmatch(r"[0-9A-Fa-f]{6}", base):
        raise Refused("notNegative")
    info["baseRgb"] = [int(base[k:k + 2], 16) for k in (0, 2, 4)]
    if info.get("look") not in filmlook.LOOKS:
        info["look"] = DEFAULT_LOOK[info["neg"]]
    return info


def decode(data):
    """A JPEG's pixels as uint8 RGB, at most MAX_SIDE on the long side (the size every print is developed at)."""
    img = Image.open(io.BytesIO(data))
    img.load()
    img = img.convert("RGB")
    if max(img.size) > MAX_SIDE:
        k = MAX_SIDE / max(img.size)
        img = img.resize((round(img.width * k), round(img.height * k)), Image.LANCZOS)
    return np.asarray(img)


def positive(neg, info):
    """Decoded negative pixels → the plain positive (float32 RGB 0..1), inverted with the negative's own base."""
    neg = neg.astype(np.float32)
    base = np.maximum(np.array(info["baseRgb"], np.float32), 1)
    pos = 255.0 - neg * 255.0 / base
    if info["neg"] == "bw":
        pos = np.repeat(pos.mean(axis=2, keepdims=True), 3, axis=2)
    return np.clip(pos / 255.0, 0, 1).astype(np.float32)


def seed_of(data):
    """The grain pattern's seed: the same negative always gets the same grain."""
    return zlib.crc32(data[:65536])


def edge_for(info, lenses=None):
    """The edge blur a shot gets: its lens' from lens.json (or from the lenses given: the Film Builder) when its shot
    info names a lens there, i.e. the camera left the edges sharp. None for "lens=none" (no lens on the camera: the
    game baked the lensless blur in), an unknown lens, and older shots without the key (the game's own blur)."""
    lens_id = info.get("lens", "")
    if not lens_id or lens_id == filmlook.NO_LENS:
        return None
    lens = (filmlook.LENSES if lenses is None else lenses).get(lens_id)
    return lens.get("edge_blur") if lens else None


def develop(data, info, look=None, lenses=None):
    """The negative's bytes → the print as uint8 RGB, in the shot's look (or the look given: the Film Builder)."""
    return filmlook.develop(positive(decode(data), info), look or info["look"], seed_of(data), edge_for(info, lenses))


def save(rgb, path, quality, subsampling):
    buf = io.BytesIO()
    Image.fromarray(rgb).save(buf, "JPEG", quality=quality, subsampling=subsampling)
    data = buf.getvalue()
    with open(path, "wb") as f:
        f.write(data)
    return {"size": len(data), "crc": zlib.crc32(data)}


def main(job):
    src = os.path.join(job, "in")
    out = os.path.join(job, "out")
    os.makedirs(out, exist_ok=True)
    names = sorted(n for n in os.listdir(src) if n.lower().endswith(".jpg"))
    total = len(names)
    developed, refused = [], []
    print(f"progress 0 {total}", flush=True)
    for done, name in enumerate(names, 1):
        with open(os.path.join(src, name), "rb") as f:
            data = f.read()
        try:
            info = shot_info(data)
            rgb = develop(data, info)
            stem = os.path.splitext(name)[0]
            full = save(rgb, os.path.join(out, stem + ".jpg"), 92, 0)
            thumb = Image.fromarray(rgb)
            thumb.thumbnail((THUMB_SIDE, THUMB_SIDE), Image.LANCZOS)
            small = save(np.asarray(thumb), os.path.join(out, stem + "_t.jpg"), 85, 0)
            developed.append({
                "source": name,
                "file": stem + ".jpg",
                "thumb": stem + "_t.jpg",
                "width": int(rgb.shape[1]),
                "height": int(rgb.shape[0]),
                "size": full["size"],
                "crc": full["crc"],
                "look": info["look"],
                "negative": info["neg"],
                "stock": info.get("stock", ""),
                "exposure": int(info["exposure"]) if info.get("exposure", "").isdigit() else 0,
                "roll": int(info["roll"]) if info.get("roll", "").isdigit() else 0,
                "taken": info.get("taken", ""),
                "filter": info.get("filter", ""),
            })
        except Refused as e:
            refused.append({"source": name, "reason": str(e)})
        except Exception as e:  # a broken file must not take the roll down with it
            refused.append({"source": name, "reason": "unreadable", "detail": f"{type(e).__name__}: {e}"[:200]})
        print(f"progress {done} {total}", flush=True)

    developed.sort(key=lambda p: (p["taken"], p["exposure"], p["source"]))
    manifest = {"photos": developed, "refused": refused}
    tmp = os.path.join(job, "manifest.json.part")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False)
    os.replace(tmp, os.path.join(job, "manifest.json"))
    print(f"done {len(developed)} {len(refused)}", flush=True)


if __name__ == "__main__":
    main(sys.argv[1])
