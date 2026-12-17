"""Film Builder: a local editor for the KOKET film looks (looks.json beside this file).

Usage: python -I web/tools/develop/builder.py [--port 8790] [--no-browser] [--samples DIR ...]
(--port is the first port tried: when another app holds it, the next free one is used and printed.)
       python -I -u web/tools/develop/builder.py --stdio [--samples DIR ...]
(no web server: the Film Builder desktop app, a Claude artifact installed as an app, starts this itself and talks to
it over stdin / stdout; builder/bridge.js is its side.)

Serves the editor (builder/) on http://127.0.0.1:<port>/ for this machine only. Sample negatives come from the game's
and Workbench's TS_Photos folders (plus any --samples folder, or JPEGs dropped on the page); a JPEG without KOKET shot
info is used as a plain positive. The page previews a look live on the GPU; "Exact print" renders it here with the
hub's own developer (develop.py + filmlook.py), so what you see there is what the hub prints. Saving writes
looks.json; the hub uses a look once looks.json is committed and deployed AND a film roll in the game names it
(TS_FilmStockComponent.m_sLook). The Lens panel edits lens.json, each lens' edge blur (by the shot info's lens id,
shared by every stock): it shows the profile of the sample's lens, and applies to negatives whose shot info names a
lens there (the camera since 2026-12-05). None for "lens=none" (no lens on the camera, the lensless blur baked in),
an unknown lens, or older negatives without the key (the game's blur baked in). The Flash panel edits flash.json,
each flash's dust (by the shot info's flash id, shared by every stock): it applies to negatives whose shot info names
a flash there (the camera since 2026-12-07) and, while its "try" switch is on, to the sample on screen without the
key (preview and Exact print only). The page places the dust itself (filmlook.dust_particles, same hash, same
numbers), from each sample's seed (develop.seed_of).
"""
import argparse
import base64
import concurrent.futures
import hashlib
import http.server
import io
import json
import os
import re
import secrets
import socket
import sys
import threading
import time
import types
import urllib.parse
import webbrowser

# Run with -I (isolated): the script's own folder is not on the path, so add it for develop / filmlook.
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import numpy as np  # noqa: E402
from PIL import Image  # noqa: E402

import develop  # noqa: E402
import filmlook  # noqa: E402

STATIC = os.path.join(HERE, "builder")
STATIC_FILES = {"/": ("index.html", "text/html; charset=utf-8"),
                "/builder.js": ("builder.js", "text/javascript; charset=utf-8"),
                "/bridge.js": ("bridge.js", "text/javascript; charset=utf-8"),
                "/builder.css": ("builder.css", "text/css; charset=utf-8")}
DOCS = os.path.join(os.path.expanduser("~"), "Documents", "My Games")
DEFAULT_SAMPLE_DIRS = [("Game", os.path.join(DOCS, "ArmaReforger", "profile", "TS_Photos")),
                       ("Workbench", os.path.join(DOCS, "ArmaReforgerWorkbench", "profile", "TS_Photos"))]
MAX_SAMPLES = 400
MAX_UPLOAD = 20 * 1024 * 1024
THUMB_SIDE = 240
LOOK_ID = re.compile(r"^[a-z][a-z0-9_]{0,31}$")
LENS_ID = LOOK_ID  # the shot info's lens= value (helios44); never filmlook.NO_LENS

# Look fields the editor may set: number fields with their sane range, 3-vectors with theirs.
NUMBERS = {"sat": (0, 3), "halation": (0, 2), "soft": (0, 5), "clarity": (-2, 2), "clarity_radius": (1, 150),
           "diffusion": (0, 1), "diffusion_radius": (1, 80), "diffusion_threshold": (0, 0.95), "vignette": (0, 1), "vignette_radius": (0, 3),
           "vignette_smoothness": (0, 3), "grain": (0, 0.3), "grain_size": (0.1, 5), "chroma_grain": (0, 1),
           "grain_floor": (0, 1), "grain_center": (0, 1), "grain_width": (0.05, 2)}
# Number fields a page from before them may not send, at the values the developer assumes without them
NUMBER_DEFAULTS = {"clarity": 0, "clarity_radius": 25}
VECTORS = {"wb": (0.5, 2), "shadow_tint": (-0.3, 0.3), "highlight_tint": (-0.3, 0.3), "mono_mix": (-1, 2)}
# The colour mixer: one number per colour (filmlook.HSL_COLOURS), neutral when a look lacks the field
MIXER = {"hsl_hue": (-90, 90), "hsl_sat": (0, 3), "hsl_lum": (-3, 3)}
# A lens' edge blur (lens.json): its fields with their sane range
EDGE_NUMBERS = {"amount": (0, 0.2), "radius": (0, 1.5), "smoothness": (0, 1.5)}
FLASH_ID = LOOK_ID  # the shot info's flash= value (fe15u)
# A flash's dust (flash.json): number fields and [min, max] range fields, with their sane range
DUST_NUMBERS = {"count": (0, 500), "variation": (0, 2), "blob_share": (0, 1), "blob_light": (0, 1),
                "blob_edge": (0, 1), "blob_rim": (0, 3), "speck_light": (0, 4)}
DUST_RANGES = {"blob_size": (0.0001, 0.5), "speck_size": (0.1, 10)}


class Samples:
    """The negatives the page can preview: files in the sample folders, and JPEGs dropped on the page."""

    def __init__(self, folders):
        self.folders = folders
        self.files = {}      # id -> {"path", ...entry}
        self.uploads = {}    # id -> {"data", ...entry}
        self.thumbs = {}     # (id, mtime) -> jpeg bytes
        self.lock = threading.Lock()

    @staticmethod
    def describe(data):
        """What the page needs to know about a JPEG (its first 64 KB are enough): negative kind, base, look, stock (or
        a plain positive), and the seed of its grain and dust (develop.seed_of)."""
        seed = develop.seed_of(data)
        try:
            info = develop.shot_info(data)
        except develop.Refused:
            return {"kind": "positive", "look": "", "stock": "", "base": "", "seed": seed}
        return {"kind": info["neg"], "look": info["look"], "stock": info.get("stock", ""),
                "base": "".join(f"{c:02X}" for c in info["baseRgb"]), "baseRgb": info["baseRgb"],
                "exposure": info.get("exposure", ""), "taken": info.get("taken", ""), "lens": info.get("lens", ""),
                "flash": info.get("flash", ""), "hold": info.get("hold") == "1", "seed": seed}

    def scan(self):
        found = []
        for label, folder in self.folders:
            try:
                names = os.listdir(folder)
            except OSError:
                continue
            for name in names:
                if not name.lower().endswith((".jpg", ".jpeg")):
                    continue
                path = os.path.join(folder, name)
                try:
                    mtime = os.path.getmtime(path)
                except OSError:
                    continue
                found.append((mtime, label, path, name))
        found.sort(reverse=True)
        entries = []
        with self.lock:
            for mtime, label, path, name in found[:MAX_SAMPLES]:
                sample_id = "f" + hashlib.sha1(path.encode("utf-8")).hexdigest()[:12]
                known = self.files.get(sample_id)
                if not known or known["mtime"] != mtime:
                    try:
                        with open(path, "rb") as f:
                            head = f.read(65536)
                    except OSError:
                        continue
                    known = {"id": sample_id, "name": name, "folder": label, "mtime": mtime, "path": path,
                             **self.describe(head)}
                    self.files[sample_id] = known
                entries.append({k: v for k, v in known.items() if k != "path"})
            entries += [{k: v for k, v in u.items() if k != "data"} for u in self.uploads.values()]
        return entries

    def add_upload(self, name, data):
        sample_id = "u" + hashlib.sha1(data).hexdigest()[:12]
        entry = {"id": sample_id, "name": name, "folder": "Dropped", "mtime": time.time(), **self.describe(data)}
        with self.lock:
            self.uploads[sample_id] = {**entry, "data": data}
        return entry

    def get(self, sample_id):
        """(entry, bytes) of a sample, or (None, None)."""
        with self.lock:
            if sample_id in self.uploads:
                u = self.uploads[sample_id]
                return u, u["data"]
            entry = self.files.get(sample_id)
        if not entry:
            return None, None
        with open(entry["path"], "rb") as f:
            return entry, f.read()

    def thumb(self, sample_id):
        entry, data = self.get(sample_id)
        if not entry:
            return None
        key = (sample_id, entry["mtime"])
        if key in self.thumbs:
            return self.thumbs[key]
        img = Image.open(io.BytesIO(data))
        img.draft("RGB", (THUMB_SIDE * 2, THUMB_SIDE * 2))
        img = img.convert("RGB")
        img.thumbnail((THUMB_SIDE, THUMB_SIDE), Image.LANCZOS)
        rgb = np.asarray(img)
        if entry["kind"] != "positive":
            rgb = (develop.positive(rgb, {"baseRgb": entry["baseRgb"], "neg": entry["kind"]}) * 255 + 0.5).astype(np.uint8)
        buf = io.BytesIO()
        Image.fromarray(rgb).save(buf, "JPEG", quality=82)
        self.thumbs[key] = buf.getvalue()
        return self.thumbs[key]


def plain_positive(entry, data):
    """A sample's positive as the developer sees it (float32 RGB 0..1, at most develop.MAX_SIDE)."""
    pixels = develop.decode(data)
    if entry["kind"] == "positive":
        return pixels.astype(np.float32) / 255.0
    return develop.positive(pixels, {"baseRgb": entry["baseRgb"], "neg": entry["kind"]})


def check_look(look):
    """A cleaned copy of one look from the page, or raises ValueError naming what is wrong."""
    if not isinstance(look, dict):
        raise ValueError("not an object")
    out = {}
    for field in ("title", "notes"):
        value = look.get(field, "")
        if not isinstance(value, str) or len(value) > 2000:
            raise ValueError(f"{field}: text expected")
        if value:
            out[field] = value
    out["mono"] = bool(look.get("mono", False))
    curve = look.get("curve")
    if not isinstance(curve, list) or not 2 <= len(curve) <= 24:
        raise ValueError("curve: 2..24 points expected")
    points = []
    for p in curve:
        if not (isinstance(p, list) and len(p) == 2 and all(isinstance(v, (int, float)) for v in p)):
            raise ValueError("curve: [x, y] pairs expected")
        if not (0 <= p[0] <= 1 and 0 <= p[1] <= 1):
            raise ValueError("curve: values must be 0..1")
        points.append([p[0], p[1]])
    xs = [p[0] for p in points]
    if xs[0] != 0 or xs[-1] != 1 or any(b <= a for a, b in zip(xs, xs[1:])):
        raise ValueError("curve: x must run from 0 to 1, strictly increasing")
    out["curve"] = points
    for field, (lo, hi) in VECTORS.items():
        if field == "mono_mix" and field not in look:
            if out["mono"]:
                raise ValueError("mono_mix: needed for a black-and-white look")
            continue
        v = look.get(field)
        if not (isinstance(v, list) and len(v) == 3 and all(isinstance(c, (int, float)) and lo <= c <= hi for c in v)):
            raise ValueError(f"{field}: three numbers in {lo}..{hi} expected")
        out[field] = list(v)
    count = len(filmlook.HSL_COLOURS)
    for field, (lo, hi) in MIXER.items():
        v = look.get(field, filmlook.HSL_NEUTRAL[field])
        if not (isinstance(v, list) and len(v) == count
                and all(isinstance(c, (int, float)) and not isinstance(c, bool) and lo <= c <= hi for c in v)):
            raise ValueError(f"{field}: {count} numbers in {lo}..{hi} expected")
        out[field] = list(v)
    for field, (lo, hi) in NUMBERS.items():
        v = look.get(field, NUMBER_DEFAULTS.get(field))
        if not (isinstance(v, (int, float)) and not isinstance(v, bool) and lo <= v <= hi):
            raise ValueError(f"{field}: a number in {lo}..{hi} expected")
        out[field] = v
    # Keep the file's field order
    return {f: out[f] for f in filmlook.LOOK_FIELDS if f in out}


def check_lenses(lenses):
    """A cleaned copy of the lenses by id from the page (lens.json), or raises ValueError naming what is wrong."""
    if not isinstance(lenses, dict) or not lenses:
        raise ValueError("no lenses")
    cleaned = {}
    for lens_id, lens in lenses.items():
        if not LENS_ID.match(lens_id) or lens_id == filmlook.NO_LENS:
            raise ValueError(f"{lens_id}: a lens id is a-z, 0-9 and _, starting with a letter "
                             f"(and never '{filmlook.NO_LENS}')")
        try:
            cleaned[lens_id] = check_lens(lens)
        except ValueError as e:
            raise ValueError(f"{lens_id}: {e}")
    return cleaned


def check_lens(lens):
    """A cleaned copy of one lens' settings from the page, or raises ValueError naming what is wrong."""
    if not isinstance(lens, dict):
        raise ValueError("lens: not an object")
    title = lens.get("title", "")
    if not isinstance(title, str) or len(title) > 200:
        raise ValueError("lens title: text expected")
    blur = lens.get("edge_blur")
    if not isinstance(blur, dict):
        raise ValueError("edge_blur: an object expected")
    out = {}
    for field, (lo, hi) in EDGE_NUMBERS.items():
        v = blur.get(field)
        if not (isinstance(v, (int, float)) and not isinstance(v, bool) and lo <= v <= hi):
            raise ValueError(f"edge_blur {field}: a number in {lo}..{hi} expected")
        out[field] = v
    return {"title": title, "edge_blur": out}


def check_flashes(flashes):
    """A cleaned copy of the flashes by id from the page (flash.json; may be empty), or raises ValueError naming what is
    wrong."""
    if not isinstance(flashes, dict):
        raise ValueError("flashes: an object expected")
    cleaned = {}
    for flash_id, flash in flashes.items():
        if not FLASH_ID.match(flash_id):
            raise ValueError(f"{flash_id}: a flash id is a-z, 0-9 and _, starting with a letter")
        try:
            cleaned[flash_id] = check_flash(flash)
        except ValueError as e:
            raise ValueError(f"{flash_id}: {e}")
    return cleaned


def check_flash(flash):
    """A cleaned copy of one flash's settings from the page, or raises ValueError naming what is wrong."""
    if not isinstance(flash, dict):
        raise ValueError("flash: not an object")
    title = flash.get("title", "")
    if not isinstance(title, str) or len(title) > 200:
        raise ValueError("flash title: text expected")
    color = flash.get("color", filmlook.DEFAULT_FLASH_COLOR)
    if not (isinstance(color, list) and len(color) == 3
            and all(isinstance(c, (int, float)) and not isinstance(c, bool) and 0 <= c <= 2 for c in color)):
        raise ValueError("color: three numbers in 0..2 expected")
    dust = flash.get("dust")
    if not isinstance(dust, dict):
        raise ValueError("dust: an object expected")
    out = {}
    for field, (lo, hi) in DUST_NUMBERS.items():
        v = dust.get(field)
        if not (isinstance(v, (int, float)) and not isinstance(v, bool) and lo <= v <= hi):
            raise ValueError(f"dust {field}: a number in {lo}..{hi} expected")
        out[field] = v
    for field, (lo, hi) in DUST_RANGES.items():
        v = dust.get(field)
        if not (isinstance(v, list) and len(v) == 2
                and all(isinstance(c, (int, float)) and not isinstance(c, bool) and lo <= c <= hi for c in v)):
            raise ValueError(f"dust {field}: [min, max] in {lo}..{hi} expected")
        out[field] = list(v)
    return {"title": title, "color": list(color), "dust": {f: out[f] for f in filmlook.DUST_FIELDS}}


def check_looks(looks):
    if not isinstance(looks, dict) or not looks:
        raise ValueError("no looks")
    cleaned = {}
    for look_id, look in looks.items():
        if not LOOK_ID.match(look_id):
            raise ValueError(f"{look_id}: an id is a-z, 0-9 and _, starting with a letter")
        try:
            cleaned[look_id] = check_look(look)
        except ValueError as e:
            raise ValueError(f"{look_id}: {e}") from None
    return cleaned


def file_version(path):
    """A fingerprint of a file's bytes ("" when it doesn't exist). The page gets it with the file and sends it back
    with a save: a save over a file that changed since (saved from another Film Builder window, the app, or edited by
    hand) is refused, since the page writes every stock it holds and would silently undo those changes."""
    try:
        with open(path, "rb") as f:
            return hashlib.sha256(f.read()).hexdigest()[:16]
    except FileNotFoundError:
        return ""


# The files a page saves, by the name its save requests use
SAVED_FILES = {"looks": filmlook.LOOKS_FILE, "lens": filmlook.LENS_FILE, "flash": filmlook.FLASH_FILE}


class Handler(http.server.BaseHTTPRequestHandler):
    server_version = "FilmBuilder/1"

    def log_message(self, fmt, *args):  # quiet: only errors are printed
        pass

    # -- plumbing ------------------------------------------------------------------------------------------------
    def allowed_host(self):
        port = self.server.server_address[1]
        return self.headers.get("Host", "") in (f"127.0.0.1:{port}", f"localhost:{port}")

    def authorised(self, query):
        token = self.headers.get("X-Builder-Token") or query.get("t", [""])[0]
        return secrets.compare_digest(token, self.server.token)

    def send(self, status, body=b"", content_type="application/json", headers=None):
        if isinstance(body, (dict, list)):
            body = json.dumps(body, ensure_ascii=False).encode("utf-8")
        elif isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def read_body(self, limit):
        length = int(self.headers.get("Content-Length") or 0)
        if length > limit:
            raise ValueError("too big")
        return self.rfile.read(length)

    def route(self, method):
        url = urllib.parse.urlsplit(self.path)
        query = urllib.parse.parse_qs(url.query)
        if not self.allowed_host():
            return self.send(403, {"error": "host"})
        if method == "GET" and url.path in STATIC_FILES:
            name, content_type = STATIC_FILES[url.path]
            with open(os.path.join(STATIC, name), "rb") as f:
                body = f.read()
            if name == "index.html":
                body = body.replace(b"__BUILDER_TOKEN__", self.server.token.encode())
            return self.send(200, body, content_type)
        if not url.path.startswith("/api/"):
            return self.send(404, {"error": "not found"})
        if not self.authorised(query):
            return self.send(403, {"error": "token"})
        try:
            handler = getattr(self, f"api_{method.lower()}_{url.path[5:].replace('/', '_')}", None)
            if not handler:
                return self.send(404, {"error": "not found"})
            return handler(query)
        except ValueError as e:
            return self.send(400, {"error": str(e)})
        except Exception as e:  # the editor stays up whatever one request does
            print(f"[builder] {method} {url.path}: {type(e).__name__}: {e}", file=sys.stderr)
            return self.send(500, {"error": f"{type(e).__name__}: {e}"})

    def do_GET(self):
        self.route("GET")

    def do_POST(self):
        self.route("POST")

    def do_PUT(self):
        self.route("PUT")

    def stale(self, body, name):
        """Refuses (409) a save of SAVED_FILES[name] whose page loaded another version of the file than the one on
        disk, or sent none (a page from before the check). True when refused."""
        path = SAVED_FILES[name]
        if body.get("version") == file_version(path):
            return False
        self.send(409, {"error": f"{os.path.basename(path)} changed on disk since this page loaded it: reload the "
                                 "page before saving", "stale": name})
        return True

    def write_saved(self, name, text):
        """One of SAVED_FILES, replaced in one step (a .part file, then a rename)."""
        path = SAVED_FILES[name]
        tmp = path + ".part"
        with open(tmp, "w", encoding="utf-8", newline="\n") as f:
            f.write(text)
        os.replace(tmp, path)

    # -- API -----------------------------------------------------------------------------------------------------
    def api_get_versions(self, query):
        self.send(200, {name: file_version(path) for name, path in SAVED_FILES.items()})

    def api_get_looks(self, query):
        self.send(200, {"looks": filmlook.load_looks(), "file": filmlook.LOOKS_FILE,
                        "version": file_version(filmlook.LOOKS_FILE)})

    def api_put_looks(self, query):
        body = json.loads(self.read_body(4 * 1024 * 1024))
        looks = check_looks(body.get("looks"))
        if self.stale(body, "looks"):
            return
        self.write_saved("looks", filmlook.dump_looks(looks))
        filmlook.LOOKS = filmlook.load_looks()
        self.send(200, {"looks": filmlook.LOOKS, "version": file_version(filmlook.LOOKS_FILE)})

    def api_get_lens(self, query):
        self.send(200, {"lenses": filmlook.load_lenses(), "file": filmlook.LENS_FILE,
                        "version": file_version(filmlook.LENS_FILE)})

    def api_put_lens(self, query):
        body = json.loads(self.read_body(64 * 1024))
        lenses = check_lenses(body.get("lenses"))
        if self.stale(body, "lens"):
            return
        self.write_saved("lens", filmlook.dump_lenses(lenses))
        filmlook.LENSES = filmlook.load_lenses()
        self.send(200, {"lenses": filmlook.LENSES, "version": file_version(filmlook.LENS_FILE)})

    def api_get_flash(self, query):
        self.send(200, {"flashes": filmlook.load_flashes(), "file": filmlook.FLASH_FILE,
                        "version": file_version(filmlook.FLASH_FILE)})

    def api_put_flash(self, query):
        body = json.loads(self.read_body(64 * 1024))
        flashes = check_flashes(body.get("flashes"))
        if self.stale(body, "flash"):
            return
        self.write_saved("flash", filmlook.dump_flashes(flashes))
        filmlook.FLASHES = filmlook.load_flashes()
        self.send(200, {"flashes": filmlook.FLASHES, "version": file_version(filmlook.FLASH_FILE)})

    def api_get_samples(self, query):
        self.send(200, {"samples": self.server.samples.scan(),
                        "folders": [{"label": label, "path": path, "exists": os.path.isdir(path)}
                                    for label, path in self.server.samples.folders]})

    def api_get_thumb(self, query):
        body = self.server.samples.thumb(query.get("id", [""])[0])
        if body is None:
            return self.send(404, {"error": "no such sample"})
        self.send(200, body, "image/jpeg")

    def api_get_pixels(self, query):
        """The sample exactly as the developer decodes it: raw RGB bytes (X-Width / X-Height)."""
        entry, data = self.server.samples.get(query.get("id", [""])[0])
        if not entry:
            return self.send(404, {"error": "no such sample"})
        pixels = np.ascontiguousarray(develop.decode(data))
        self.send(200, pixels.tobytes(), "application/octet-stream",
                  {"X-Width": str(pixels.shape[1]), "X-Height": str(pixels.shape[0])})

    def api_post_upload(self, query):
        name = os.path.basename(query.get("name", ["dropped.jpg"])[0])[:120]
        data = self.read_body(MAX_UPLOAD)
        if data[:2] != b"\xff\xd8":
            raise ValueError("not a JPEG")
        self.send(200, self.server.samples.add_upload(name, data))

    def api_post_render(self, query):
        """The print the hub would make of a sample in the look sent (JPEG q92 4:4:4 like the hub, or lossless PNG).
        try_flash: a flash id to treat a sample without the flash key as lit by (the Flash panel's try switch)."""
        req = json.loads(self.read_body(1024 * 1024))
        entry, data = self.server.samples.get(req.get("id", ""))
        if not entry:
            return self.send(404, {"error": "no such sample"})
        look = check_look(req.get("look"))
        lenses = check_lenses(req["lenses"]) if "lenses" in req else None
        flashes = check_flashes(req["flashes"]) if "flashes" in req else None
        edge = develop.edge_for({"lens": entry.get("lens", "")}, lenses)
        flash_id = entry.get("flash", "") or str(req.get("try_flash", ""))
        flash = develop.flash_for({"flash": flash_id, "lens": entry.get("lens", "")}, flashes)
        started = time.perf_counter()
        rgb = filmlook.develop(plain_positive(entry, data), look, develop.seed_of(data), edge, flash)
        ms = round((time.perf_counter() - started) * 1000)
        buf = io.BytesIO()
        if req.get("format") == "png":
            Image.fromarray(rgb).save(buf, "PNG", compress_level=1)
            content_type = "image/png"
        else:
            Image.fromarray(rgb).save(buf, "JPEG", quality=92, subsampling=0)
            content_type = "image/jpeg"
        self.send(200, buf.getvalue(), content_type, {"X-Render-Ms": str(ms)})


class StdioExchange(Handler):
    """One request from the Film Builder desktop app (--stdio), handled by the same api_ methods as an HTTP one. The
    pipe is the app's own, so there is no host or token check. Bodies travel as text, or base64 for bytes."""

    def __init__(self, server, req):  # not a socket: BaseHTTPRequestHandler's own __init__ is never run
        self.server = server
        self.req = req
        self.path = str(req.get("path", ""))
        self.headers = {}
        self.reply = None

    def allowed_host(self):
        return True

    def authorised(self, query):
        return True

    def read_body(self, limit):
        if "b64" in self.req:
            data = base64.b64decode(self.req["b64"])
        else:
            data = str(self.req.get("body", "")).encode("utf-8")
        if len(data) > limit:
            raise ValueError("too big")
        return data

    def send(self, status, body=b"", content_type="application/json", headers=None):
        if isinstance(body, (dict, list)):
            body = json.dumps(body, ensure_ascii=False).encode("utf-8")
        elif isinstance(body, str):
            body = body.encode("utf-8")
        self.reply = {"status": status, "type": content_type, "headers": headers or {}}
        if content_type.startswith("application/json"):
            self.reply["text"] = body.decode("utf-8")
        else:
            self.reply["b64"] = base64.b64encode(body).decode("ascii")


def private_stdin():
    """The app's pipe, read through a handle of our own, with the process' standard input turned to NUL. On Windows a
    thread blocked reading a pipe holds up every other use of that pipe, and a DLL loading in another thread asks the
    standard handles about themselves as it starts: the first exact print (scipy, imported lazily) waited behind the
    read for good."""
    fd = os.dup(0)
    null = os.open(os.devnull, os.O_RDONLY)
    os.dup2(null, 0)
    os.close(null)
    if sys.platform == "win32":
        import ctypes
        import msvcrt
        ctypes.windll.kernel32.SetStdHandle(-10, msvcrt.get_osfhandle(0))  # STD_INPUT_HANDLE
    sys.stdin = open(os.devnull, encoding="utf-8")
    return open(fd, encoding="utf-8")


def serve_stdio(folders):
    """The desktop app's helper: one JSON request per line on stdin, one JSON reply per line on stdout (with the
    request's id; replies may come out of order, up to 4 run at once). The first line out says it is ready."""
    requests = private_stdin()
    server = types.SimpleNamespace(samples=Samples(folders), token="", server_address=("stdio", 0))
    lock = threading.Lock()

    def write(obj):
        line = json.dumps(obj, ensure_ascii=True) + "\n"  # ASCII: no code page can garble it
        with lock:
            sys.stdout.write(line)
            sys.stdout.flush()

    def handle(req):
        try:
            exchange = StdioExchange(server, req)
            exchange.route(str(req.get("method", "GET")).upper())
            reply = exchange.reply or {"status": 500, "type": "application/json", "text": '{"error": "no reply"}'}
        except Exception as e:  # the helper stays up whatever one request does
            reply = {"status": 500, "type": "application/json", "text": json.dumps({"error": f"{type(e).__name__}: {e}"})}
        reply["id"] = req.get("id")
        write(reply)

    write({"ready": True, "looks": filmlook.LOOKS_FILE, "python": sys.version.split()[0],
           "folders": [{"label": label, "path": path, "exists": os.path.isdir(path)} for label, path in folders]})
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        for line in requests:
            line = line.strip()
            if not line:
                continue
            try:
                req = json.loads(line)
            except ValueError:
                continue
            pool.submit(handle, req)


class Server(http.server.ThreadingHTTPServer):
    # http.server binds with SO_REUSEADDR, which on Windows lets a second server bind a port another app already
    # listens on, and the two then share its connections. Bind exclusively instead, so a busy port fails to bind.
    allow_reuse_address = False

    def server_bind(self):
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


def port_in_use(port):
    """Whether another app already listens on the port on this machine (IPv4 or IPv6 loopback). Binding is no test on
    Windows: 127.0.0.1:port binds fine next to another app's 0.0.0.0:port and then takes its local traffic."""
    for family, host in ((socket.AF_INET, "127.0.0.1"), (socket.AF_INET6, "::1")):
        try:
            with socket.socket(family, socket.SOCK_STREAM) as s:
                s.settimeout(0.3)
                if s.connect_ex((host, port)) == 0:
                    return True
        except OSError:
            continue
    return False


def open_server(first_port, tries=40):
    """The server on the first free port from first_port on."""
    for port in range(first_port, first_port + tries):
        if port_in_use(port):
            continue
        try:
            return Server(("127.0.0.1", port), Handler)
        except OSError:
            continue
    raise SystemExit(f"Film Builder: no free port in {first_port}..{first_port + tries - 1}; try --port with another one")


def main():
    parser = argparse.ArgumentParser(description="Film Builder: edit the KOKET film looks (looks.json)")
    parser.add_argument("--port", type=int, default=8790, help="first port to try; the next free one is used if taken")
    parser.add_argument("--no-browser", action="store_true", help="don't open the page")
    parser.add_argument("--samples", action="append", default=[], metavar="DIR", help="another folder of negatives")
    parser.add_argument("--stdio", action="store_true",
                        help="no web server: answer the Film Builder desktop app over stdin / stdout (builder/bridge.js)")
    args = parser.parse_args()

    folders = DEFAULT_SAMPLE_DIRS + [(os.path.basename(os.path.normpath(d)) or d, os.path.abspath(d)) for d in args.samples]
    if args.stdio:
        return serve_stdio(folders)
    server = open_server(args.port)
    server.token = secrets.token_urlsafe(24)
    server.samples = Samples(folders)
    port = server.server_address[1]
    url = f"http://127.0.0.1:{port}/"
    if port != args.port:
        print(f"Port {args.port} is taken by another app; using {port}.")
    print(f"Film Builder: {url}  (looks: {filmlook.LOOKS_FILE})")
    for label, path in folders:
        print(f"  samples [{label}] {path}{'' if os.path.isdir(path) else '  (not found)'}")
    print("Ctrl+C to stop.", flush=True)
    if not args.no_browser:
        threading.Timer(0.5, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
