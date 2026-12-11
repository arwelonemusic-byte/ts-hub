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
is baked in), an unknown lens, or no lens key (older shots, the game's own edge blur baked in). A negative whose shot
info names a flash of flash.json ("flash=fe15u") gets that flash's dust: random blobs and specks in the air its light
caught, the same for the same negative. Negatives of one roll and frame ("rollid" + "exposure") where all but the last
say "hold=1" (the film wasn't wound on) are a double exposure: their light is added up and printed as one picture
(frame_groups / develop_frame; the manifest lists them under "sources", with "exposures"). Progress goes to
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
MAX_PIXELS = 40_000_000  # the largest real negative, an 8K screen's crop, is ~23 Mpx (security hardening, 2026-12-10)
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
    """A JPEG's pixels as uint8 RGB, at most MAX_SIDE on the long side (the size every print is developed at).
    Only a JPEG is opened (never another format Pillow would recognise), and only up to MAX_PIXELS: the size is read
    from the header before any pixel is decoded, so a small file claiming a giant picture is refused at once."""
    img = Image.open(io.BytesIO(data), formats=["JPEG"])
    if img.width * img.height > MAX_PIXELS:
        raise Refused("tooLarge")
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


def flash_for(info, flashes=None):
    """The flash that lit the shot, from flash.json (or from the flashes given: the Film Builder), when its shot info
    names one there ("flash=fe15u"): its dust goes into the print. None without the key, for an unknown flash, and for
    a shot with no lens on the camera ("lens=none": the open mount spreads any dust over the whole frame)."""
    flash_id = info.get("flash", "")
    if not flash_id or info.get("lens", "") == filmlook.NO_LENS:
        return None
    return (filmlook.FLASHES if flashes is None else flashes).get(flash_id)


def develop(data, info, look=None, lenses=None, flashes=None):
    """The negative's bytes → the print as uint8 RGB, in the shot's look (or the look given: the Film Builder)."""
    return filmlook.develop(positive(decode(data), info), look or info["look"], seed_of(data), edge_for(info, lenses),
                            flash_for(info, flashes))


def save(rgb, path, quality, subsampling):
    buf = io.BytesIO()
    Image.fromarray(rgb).save(buf, "JPEG", quality=quality, subsampling=subsampling)
    data = buf.getvalue()
    with open(path, "wb") as f:
        f.write(data)
    return {"size": len(data), "crc": zlib.crc32(data)}


def frame_groups(frames):
    """The prints a set of negatives makes, as groups of (name, info): one negative each, except a double (multiple)
    exposure: negatives of the same roll ("rollid") and frame number, in the order taken, where every one but the last
    says the film was not wound on after it ("hold=1"). Two of the same number without the mark are a slip of the
    count (the game lost a shutter message), not an exposure the photographer meant: printed apart. A held frame whose
    next exposure isn't there is printed as it is."""
    groups, by_frame = [], {}
    for name, info in frames:
        roll_id, exposure = info.get("rollid", ""), info.get("exposure", "")
        if roll_id and exposure.isdigit() and int(exposure) > 0:
            by_frame.setdefault((roll_id, int(exposure)), []).append((name, info))
        else:
            groups.append([(name, info)])
    for members in by_frame.values():
        members.sort(key=lambda m: (m[1].get("taken", ""), m[0]))
        run = []
        for name, info in members:
            run.append((name, info))
            if info.get("hold") != "1":
                groups.append(run)
                run = []
        if run:
            groups.append(run)
    return groups


def develop_frame(exposures):
    """A frame's negatives as (bytes, decoded pixels, shot info): one, or several exposures of a double exposure → the
    print as uint8 RGB, in the first's look. Each exposure brings its own light (its base, flash dust and lens edges:
    filmlook.exposure_light); several are added up on the first's frame (filmlook.combine_exposures), then the stock
    prints them once."""
    lights = [filmlook.exposure_light(positive(pixels, info), seed_of(data), edge_for(info), flash_for(info))
              for data, pixels, info in exposures]
    light = lights[0] if len(lights) == 1 else filmlook.combine_exposures(lights)
    return filmlook.print_light(light, exposures[0][2]["look"], seed_of(exposures[0][0]))


def main(job):
    src = os.path.join(job, "in")
    out = os.path.join(job, "out")
    os.makedirs(out, exist_ok=True)
    names = sorted(n for n in os.listdir(src) if n.lower().endswith(".jpg"))
    total = len(names)
    developed, refused = [], []
    print(f"progress 0 {total}", flush=True)
    # The shot info of every negative first (the COM segment sits in the first 64 KB), so the exposures of one frame
    # can be found before anything is developed
    frames = []
    for name in names:
        try:
            with open(os.path.join(src, name), "rb") as f:
                frames.append((name, shot_info(f.read(65536))))
        except Refused as e:
            refused.append({"source": name, "reason": str(e)})
        except Exception as e:  # a broken file must not take the roll down with it
            refused.append({"source": name, "reason": "unreadable", "detail": f"{type(e).__name__}: {e}"[:200]})
    done = len(refused)
    for group in frame_groups(frames):
        # A frame's exposures are developed and added up one at a time (filmlook.add_exposure): only the running sum
        # stays in memory, however many negatives say they share the frame (security hardening, 2026-12-10: 72 crafted
        # "hold=1" negatives held ~4 GB at once). Same sums in the same order as develop_frame. (The sum is not called
        # `total`: that is the negatives' count for the progress lines, and a sum by that name broke them, 2026-12-11.)
        members, light_sum, first = [], None, None
        for name, info in group:
            try:
                with open(os.path.join(src, name), "rb") as f:
                    data = f.read()
                # a broken negative is refused alone; the frame's other exposures still print
                light = filmlook.exposure_light(positive(decode(data), info), seed_of(data), edge_for(info),
                                                flash_for(info))
            except Refused as e:
                refused.append({"source": name, "reason": str(e)})
                continue
            except Exception as e:
                refused.append({"source": name, "reason": "unreadable", "detail": f"{type(e).__name__}: {e}"[:200]})
                continue
            if light_sum is None:
                light_sum, first = light, (seed_of(data), info)
            else:
                if len(members) == 1:
                    light_sum = light_sum.astype(np.float32).copy()
                filmlook.add_exposure(light_sum, light)
            members.append((name, info))
            del data, light
        try:
            if members:
                infos = [info for _, info in members]
                light = light_sum if len(members) == 1 else filmlook.film_shoulder(light_sum)
                light_sum = None
                rgb = filmlook.print_light(light, first[1]["look"], first[0])
                del light
                name, info = members[0]
                stem = os.path.splitext(name)[0]
                full = save(rgb, os.path.join(out, stem + ".jpg"), 92, 0)
                thumb = Image.fromarray(rgb)
                thumb.thumbnail((THUMB_SIDE, THUMB_SIDE), Image.LANCZOS)
                small = save(np.asarray(thumb), os.path.join(out, stem + "_t.jpg"), 85, 0)
                photo = {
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
                    "filter": next((i.get("filter") for i in infos if i.get("filter")), ""),
                    "flash": next((i.get("flash") for i in infos if i.get("flash")), ""),
                }
                if len(members) > 1:
                    photo["exposures"] = len(members)
                    photo["sources"] = [n for n, _ in members]
                developed.append(photo)
        except Exception as e:  # a broken file must not take the roll down with it
            for name, _ in members:
                refused.append({"source": name, "reason": "unreadable", "detail": f"{type(e).__name__}: {e}"[:200]})
        done += len(group)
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
