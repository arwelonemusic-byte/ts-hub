"use strict";
/*
 * Film Builder, the page. builder.py keeps looks.json and renders exact prints with the hub's own developer; this page
 * previews a look live on the GPU with the same steps as filmlook.develop(), in the same order and with the same maths:
 *   negative → positive (its own base) → linear → the lens' edge blur → softness blur → diffusion → clarity → vignette
 *   → halation
 *   → white balance → the colour mixer (OKLab) → sRGB → B&W mix or the overall saturation (OpenCV's HSV)
 *   → tone curve (scipy's PCHIP, 4096-entry LUT) → split toning → grain.
 * Blurs use OpenCV's Gaussian kernel and border (reflect 101). Only the grain's random pattern differs from the print
 * (same strength, size, colour and tone weighting); "Check preview accuracy" compares the rest with grain off.
 * The edge blur is a lens' (lens.json by lens id, the Lens panel), shared by every stock, and only applies to negatives
 * whose shot info names a lens there: the camera left their edges sharp. "lens=none" (no lens on the camera), unknown
 * lenses and older negatives without the key have their blur baked in and get none (develop.edge_for).
 */

const TOKEN = window.BUILDER_TOKEN;
// The looks the game's film rolls name (TS_FilmRoll_*.et m_sLook) + the developer's fallback
const PROTECTED = new Set(["portra", "gold", "chrome", "kosmos", "trix", "kino", "none"]);
const LOOK_ID = /^[a-z][a-z0-9_]{0,31}$/;
const NO_LENS = "none"; // the shot info's lens id for a shot with no lens on the camera (filmlook.NO_LENS)
const DEFAULT_MONO_MIX = [0.34, 0.56, 0.1];
// The colour mixer's colours and their OKLab hues (filmlook.HSL_COLOURS / HSL_HUES)
const HSL_COLOURS = ["Red", "Orange", "Yellow", "Green", "Aqua", "Blue", "Purple", "Magenta"];
const HSL_HUES = [29, 53, 110, 142, 195, 264, 294, 328];
// Fields a look in an older looks.json may lack, at the values the developer assumes for them
const LOOK_DEFAULTS = {
  diffusion: 0, diffusion_radius: 20, diffusion_threshold: 0.3,
  vignette: 0, vignette_radius: 0.5, vignette_smoothness: 0.5, grain_floor: 0.3, grain_center: 0.5, grain_width: 0.5,
  hsl_hue: [0, 0, 0, 0, 0, 0, 0, 0], hsl_sat: [1, 1, 1, 1, 1, 1, 1, 1], hsl_lum: [0, 0, 0, 0, 0, 0, 0, 0],
  clarity: 0, clarity_radius: 25,
};

function withDefaults(looks) {
  for (const look of Object.values(looks)) {
    for (const [k, v] of Object.entries(LOOK_DEFAULTS)) {
      if (look[k] === undefined) look[k] = Array.isArray(v) ? v.slice() : v;
    }
  }
  return looks;
}

/** The colour mixer leaves the look's colours as they are (filmlook.colour_mix skips it). */
function mixerNeutral(look) {
  return look.hsl_hue.every((v) => v === 0) && look.hsl_sat.every((v) => v === 1) && look.hsl_lum.every((v) => v === 0);
}
const MONO_PRESETS = [
  ["Neutral", [0.2126, 0.7152, 0.0722]],
  ["Yellow", [0.3, 0.62, 0.08]],
  ["Orange", [0.34, 0.56, 0.1]],
  ["Red", [0.5, 0.45, 0.05]],
  ["Green", [0.15, 0.8, 0.05]],
];

const $ = (id) => document.getElementById(id);
const clone = (v) => JSON.parse(JSON.stringify(v));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** builder.py's API: over HTTP when it serves this page, through bridge.js (builder.py --stdio) in the desktop app. */
const BRIDGE = window.FILM_BUILDER_BRIDGE || null;

async function api(path, opts = {}) {
  const res = BRIDGE
    ? await BRIDGE.fetch(path, opts)
    : await fetch(path, { ...opts, headers: { ...(opts.headers || {}), "X-Builder-Token": TOKEN } });
  if (!res.ok) {
    let msg = `${res.status} ${res.statusText}`;
    try { msg = (await res.json()).error || msg; } catch { /* not JSON */ }
    throw new Error(msg);
  }
  return res;
}

/**
 * A question in the page (a Claude artifact refuses prompt() and confirm()): resolves the text typed when `input` is
 * given, true for OK without one, null for Cancel or Escape.
 */
function ask(text, { input = null, ok = "OK", danger = false } = {}) {
  return new Promise((resolve) => {
    const back = el("div", "dialog-back");
    const box = el("div", "dialog");
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-modal", "true");
    const field = input === null ? null : el("input");
    if (field) {
      field.type = "text";
      field.value = input;
      field.spellcheck = false;
    }
    const cancel = el("button", "", "Cancel");
    const go = el("button", danger ? "danger" : "primary", ok);
    const row = el("div", "dialog-actions");
    row.append(cancel, go);
    box.append(el("p", "", text), ...(field ? [field] : []), row);
    back.append(box);
    const done = (value) => {
      removeEventListener("keydown", onKey, true);
      back.remove();
      resolve(value);
    };
    const onKey = (e) => {
      if (e.key !== "Escape" && e.key !== "Enter") return;
      e.preventDefault();
      e.stopPropagation();
      done(e.key === "Escape" ? null : field ? field.value : true);
    };
    cancel.onclick = () => done(null);
    go.onclick = () => done(field ? field.value : true);
    back.onmousedown = (e) => { if (e.target === back) done(null); };
    addEventListener("keydown", onKey, true);
    document.body.append(back);
    (field || go).focus();
    field?.select();
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Maths shared with filmlook.py

/** scipy.interpolate.PchipInterpolator through the points, as a function of x (same derivatives, same PPoly form). */
function pchip(points) {
  const n = points.length;
  const x = points.map((p) => p[0]);
  const y = points.map((p) => p[1]);
  const h = [];
  const m = [];
  for (let k = 0; k < n - 1; k++) {
    h.push(x[k + 1] - x[k]);
    m.push((y[k + 1] - y[k]) / h[k]);
  }
  const d = new Array(n).fill(0);
  if (n === 2) {
    d[0] = d[1] = m[0];
  } else {
    for (let k = 1; k < n - 1; k++) {
      const m0 = m[k - 1];
      const m1 = m[k];
      if (Math.sign(m0) !== Math.sign(m1) || m0 === 0 || m1 === 0) continue;
      const w1 = 2 * h[k] + h[k - 1];
      const w2 = h[k] + 2 * h[k - 1];
      d[k] = 1 / ((w1 / m0 + w2 / m1) / (w1 + w2));
    }
    d[0] = pchipEdge(h[0], h[1], m[0], m[1]);
    d[n - 1] = pchipEdge(h[n - 2], h[n - 3], m[n - 2], m[n - 3]);
  }
  const c = [];
  for (let k = 0; k < n - 1; k++) {
    const t = (d[k] + d[k + 1] - 2 * m[k]) / h[k];
    c.push([y[k], d[k], (m[k] - d[k]) / h[k] - t, t / h[k]]); // lowest order first
  }
  return (v) => {
    let k = 0;
    while (k < n - 2 && x[k + 1] <= v) k++;
    const s = v - x[k];
    let res = 0;
    let z = 1;
    for (let i = 0; i < 4; i++) {
      res += c[k][i] * z;
      z *= s;
    }
    return res;
  };
}

function pchipEdge(h0, h1, m0, m1) {
  let d = ((2 * h0 + h1) * m0 - h0 * m1) / (h0 + h1);
  if (Math.sign(d) !== Math.sign(m0)) d = 0;
  else if (Math.sign(m0) !== Math.sign(m1) && Math.abs(d) > 3 * Math.abs(m0)) d = 3 * m0;
  return d;
}

/** filmlook.tone_curve's LUT: the curve at np.linspace(0, 1, 4096), as float32. */
function curveLut(points) {
  const f = pchip(points);
  const lut = new Float32Array(4096);
  const step = 1 / 4095;
  for (let i = 0; i < 4096; i++) lut[i] = f(i === 4095 ? 1 : i * step);
  return lut;
}

function roundHalfEven(v) {
  const r = Math.round(v);
  return Math.abs(v % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

const KERNEL_MAX = 2049; // the blur weights texture: a kernel's centre and one side, so radii up to 2048 px

/** cv2.getGaussianKernel for cv2.GaussianBlur(float image, (0, 0), sigma): the centre and one side of it. */
function gaussKernel(sigma) {
  const n = Math.min(roundHalfEven(sigma * 4 * 2 + 1) | 1, 2 * KERNEL_MAX - 1);
  const half = (n - 1) / 2;
  const s2 = -0.5 / (sigma * sigma);
  const f = new Float32Array(n);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const xx = i - half;
    f[i] = Math.exp(s2 * xx * xx);
    sum += f[i];
  }
  sum = 1 / sum;
  for (let i = 0; i < n; i++) f[i] = f[i] * sum;
  return f.slice(half);
}

/** Seeded standard normals (mulberry32 + Box–Muller): the preview's grain noise. */
function normals(count, seed) {
  const out = new Float32Array(count);
  let s = seed >>> 0;
  const rnd = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = 0; i < count; i += 2) {
    const u = Math.max(rnd(), 1e-12);
    const v = rnd();
    const r = Math.sqrt(-2 * Math.log(u));
    out[i] = r * Math.cos(2 * Math.PI * v);
    if (i + 1 < count) out[i + 1] = r * Math.sin(2 * Math.PI * v);
  }
  return out;
}

/** Grain strength by brightness, as a share of the full amount (filmlook step 7). */
function grainWeight(look, lum) {
  const floor = look.grain_floor ?? 0.3;
  const d = (lum - (look.grain_center ?? 0.5)) / (look.grain_width ?? 0.5);
  return floor + (1 - floor) * Math.max(0, 1 - d * d);
}

// ---------------------------------------------------------------------------------------------------------------------
// The GPU pipeline

const VERT = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const HEAD = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
out vec4 o;
`;

// The decoded negative (top row first) → linear positive, flipped so row 0 is the image's bottom like the canvas.
const FRAG_INVERT = HEAD + `
uniform sampler2D u_neg;
uniform vec3 u_base;
uniform int u_kind;   // 0 colour negative, 1 B&W negative, 2 positive
uniform int u_h;
float s2l(float x) { return x <= 0.04045 ? x / 12.92 : pow((x + 0.055) / 1.055, 2.4); }
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  p.y = u_h - 1 - p.y;
  vec3 n = floor(texelFetch(u_neg, p, 0).rgb * 255.0 + 0.5);
  vec3 pos;
  if (u_kind == 2) {
    pos = n / 255.0;
  } else {
    vec3 q = 255.0 - n * 255.0 / u_base;
    if (u_kind == 1) q = vec3((q.r + q.g + q.b) / 3.0);
    pos = clamp(q / 255.0, 0.0, 1.0);
  }
  o = vec4(s2l(pos.r), s2l(pos.g), s2l(pos.b), 1.0);
}`;

// One direction of a Gaussian blur, OpenCV's border (reflect 101).
const FRAG_BLUR = HEAD + `
uniform sampler2D u_src;
uniform ivec2 u_dir;
uniform int u_r;
uniform sampler2D u_k;   // the kernel's centre and one side, one weight per texel
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  ivec2 size = textureSize(u_src, 0);
  bool horizontal = u_dir.x != 0;
  int n = horizontal ? size.x : size.y;
  int c = horizontal ? p.x : p.y;
  vec4 acc = vec4(0.0);
  for (int i = -u_r; i <= u_r; i++) {
    int j = c + i;
    if (j < 0) j = -j;
    if (j >= n) j = 2 * n - 2 - j;
    acc += texelFetch(u_k, ivec2(abs(i), 0), 0).r * texelFetch(u_src, horizontal ? ivec2(j, p.y) : ivec2(p.x, j), 0);
  }
  o = acc;
}`;

// filmlook.edge_blur: each pixel smeared along the line through the centre, over u_edge.x × its distance from it,
// faded in with a smoothstep; samples read bilinearly like cv2.remap (index coordinates, reflect-101 border).
const EDGE_SPACING = 1.5; // filmlook.EDGE_BLUR_SPACING
const EDGE_MAX_TAPS = 32; // filmlook.EDGE_BLUR_MAX_TAPS
const FRAG_EDGE = HEAD + `
uniform sampler2D u_lin;
uniform vec3 u_edge;     // amount, radius, smoothness (half-diagonals from the centre)
uniform vec3 u_edgeGeo;  // centre x, centre y, half-diagonal (px)
uniform int u_taps;
vec3 at(ivec2 q, ivec2 size) {
  if (q.x < 0) q.x = -q.x;
  if (q.x >= size.x) q.x = 2 * size.x - 2 - q.x;
  if (q.y < 0) q.y = -q.y;
  if (q.y >= size.y) q.y = 2 * size.y - 2 - q.y;
  return texelFetch(u_lin, q, 0).rgb;
}
vec3 bilinear(vec2 u, ivec2 size) {
  vec2 f0 = floor(u);
  vec2 f = u - f0;
  ivec2 i = ivec2(f0);
  vec3 a = mix(at(i, size), at(i + ivec2(1, 0), size), f.x);
  vec3 b = mix(at(i + ivec2(0, 1), size), at(i + ivec2(1, 1), size), f.x);
  return mix(a, b, f.y);
}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  ivec2 size = textureSize(u_lin, 0);
  float x = float(p.x) + 0.5 - u_edgeGeo.x;
  float y = float(p.y) + 0.5 - u_edgeGeo.y;
  float r = sqrt(x * x + y * y) / u_edgeGeo.z;
  float t = clamp((r - u_edge.y) / max(u_edge.z, 1e-4), 0.0, 1.0);
  float len = u_edge.x * (t * t * (3.0 - 2.0 * t));
  if (len <= 0.0) { o = vec4(texelFetch(u_lin, p, 0).rgb, 1.0); return; }
  vec3 acc = vec3(0.0);
  for (int i = 0; i < u_taps; i++) {
    float k = 1.0 + len * ((float(i) + 0.5) / float(u_taps) - 0.5);
    acc += bilinear(vec2(u_edgeGeo.x - 0.5 + x * k, u_edgeGeo.y - 0.5 + y * k), size);
  }
  o = vec4(acc / float(u_taps), 1.0);
}`;

/** filmlook.edge_taps: samples along the longest smear (the corners'), one per EDGE_SPACING px. */
function edgeTaps(amount, w, h) {
  return Math.min(EDGE_MAX_TAPS, Math.max(1, Math.ceil((amount * Math.hypot(h, w)) / 2 / EDGE_SPACING)));
}

/** The smear at r half-diagonals from the centre, as a share of that distance (filmlook.edge_blur). */
function edgeShare(blur, r) {
  const t = Math.min(1, Math.max(0, (r - blur.radius) / Math.max(blur.smoothness, 1e-4)));
  return blur.amount * t * t * (3 - 2 * t);
}

// filmlook step 0-, the flash's dust. The particles are worked out here exactly as filmlook.dust_particles does (the
// same hash, the same double arithmetic), so the preview places the same dust as the developer without asking it.
const DUST_SALT = 0xd0571e55; // filmlook.DUST_SALT
const MAX_DUST = 2000; // filmlook.MAX_DUST

/** filmlook.hash32: Chris Wellons' lowbias32 on unsigned 32-bit integers. */
function hash32(x) {
  x >>>= 0;
  x = (x ^ (x >>> 16)) >>> 0;
  x = Math.imul(x, 0x7feb352d) >>> 0;
  x = (x ^ (x >>> 15)) >>> 0;
  x = Math.imul(x, 0x846ca68b) >>> 0;
  return (x ^ (x >>> 16)) >>> 0;
}

/** filmlook.dust_particles: [blob, x, y, size, light] per particle, in px of a w × h frame (y from the top). */
function dustParticles(w, h, dust, seed) {
  const short = Math.min(h, w);
  const scale = Math.max(h, w) / 1500;
  const base = hash32((seed ^ DUST_SALT) >>> 0);
  const u = (n) => (hash32((base ^ n) >>> 0) + 0.5) / 4294967296;
  const spread = dust.variation || 0;
  const z = Math.sqrt(-2 * Math.log(u(0))) * Math.cos(2 * Math.PI * u(1));
  const mean = (dust.count || 0) * Math.exp(spread * z - (spread * spread) / 2);
  const n = Math.min(Math.trunc(Math.max(mean, 0) + u(2)), MAX_DUST);
  const [blobLo, blobHi] = (dust.blob_size || [0.01, 0.05]).map((v) => Math.max(v, 1e-6));
  const [speckLo, speckHi] = dust.speck_size || [0.6, 1.4];
  const share = dust.blob_share || 0;
  const out = [];
  for (let i = 0; i < n; i++) {
    const k = 3 + 5 * i;
    const ux = u(k), uy = u(k + 1), kind = u(k + 2), size = u(k + 3), light = u(k + 4);
    if (kind < share) {
      const radius = Math.exp(Math.log(blobLo) + size * (Math.log(blobHi) - Math.log(blobLo))) * short;
      out.push([true, ux * w, uy * h, radius, (dust.blob_light || 0) * (0.35 + 0.65 * light)]);
    } else {
      const sigma = (speckLo + size * (speckHi - speckLo)) * scale;
      out.push([false, ux * w, uy * h, sigma, (dust.speck_light || 0) * (0.1 + 0.9 * light * light)]);
    }
  }
  return out;
}

/** filmlook.dust_spots: [blob, x, y, size, light, x0, x1, y0, y1] of the particles that reach the frame. */
function dustSpots(parts, dust, w, h) {
  const edgeShare = dust.blob_edge ?? 0.2;
  const out = [];
  for (const [blob, x, y, raw, light] of parts) {
    let size = raw;
    let reach;
    if (blob) reach = size + Math.max(edgeShare * size, 1);
    else {
      size = Math.max(size, 0.5);
      reach = 4 * size;
    }
    const x0 = Math.max(Math.trunc(x - reach), 0), x1 = Math.min(Math.ceil(x + reach), w);
    const y0 = Math.max(Math.trunc(y - reach), 0), y1 = Math.min(Math.ceil(y + reach), h);
    if (x0 < x1 && y0 < y1) out.push([blob, x, y, size, light, x0, x1, y0, y1]);
  }
  return out;
}

// filmlook.add_dust: every spot's light added to the linear image, in the flash's colour. u_parts holds two texels per
// spot: (x, y, size: + a blob's radius / - a speck's sigma, light) and the pixels it reaches (x0, x1, y0, y1), in image
// px with rows from the top (the canvas' row 0 is the image's bottom).
const FRAG_DUST = HEAD + `
uniform sampler2D u_lin;
uniform sampler2D u_parts;
uniform int u_n;
uniform vec3 u_color;
uniform float u_bedge;   // blob_edge: a blob's edge as a share of its radius (at least a pixel)
uniform float u_rim;     // blob_rim
uniform int u_h;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  float col = float(p.x);
  float row = float(u_h - 1 - p.y);
  float acc = 0.0;
  for (int k = 0; k < u_n; k++) {
    vec4 b = texelFetch(u_parts, ivec2(k, 1), 0);
    if (col < b.x || col >= b.y || row < b.z || row >= b.w) continue;
    vec4 a = texelFetch(u_parts, ivec2(k, 0), 0);
    float dx = (col + 0.5) - a.x;
    float dy = (row + 0.5) - a.y;
    float d = sqrt(dx * dx + dy * dy);
    float spot;
    if (a.z > 0.0) {
      float size = a.z;
      float edge = max(u_bedge * size, 1.0);
      float t = clamp((d - (size - edge / 2.0)) / edge, 0.0, 1.0);
      float inside = 1.0 - t * t * (3.0 - 2.0 * t);
      float r = clamp((d / size - 0.5) / 0.5, 0.0, 1.0);
      spot = inside * (1.0 + u_rim * r * r * (3.0 - 2.0 * r));
    } else {
      float s = -a.z;
      spot = exp(-(d * d) / (2.0 * s * s));
    }
    acc += a.w * spot;
  }
  o = vec4(texelFetch(u_lin, p, 0).rgb + acc * u_color, 1.0);
}`;

// filmlook step 1a, diffusion: the light above the threshold, which the filter scatters (keeping its colour)
const DIFFUSION = `
uniform float u_dthr;
vec3 scattered(vec3 l) {
  float lum = dot(l, vec3(0.2126, 0.7152, 0.0722));
  return l * (max(lum - u_dthr, 0.0) / max(lum, 1e-6));
}
`;
const FRAG_DSRC = HEAD + DIFFUSION + `
uniform sampler2D u_lin;
void main() {
  o = vec4(scattered(texelFetch(u_lin, ivec2(gl_FragCoord.xy), 0).rgb), 1.0);
}`;
// What leaves each pixel is replaced by the blurred halo of everything scattered.
const FRAG_DMIX = HEAD + DIFFUSION + `
uniform sampler2D u_lin;
uniform sampler2D u_halo;
uniform float u_diff;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec3 l = texelFetch(u_lin, p, 0).rgb;
  o = vec4(l + u_diff * (texelFetch(u_halo, p, 0).rgb - scattered(l)), 1.0);
}`;

// filmlook.clarity: log2 luminance (FRAG_CSRC: it and its square, both blurred), the self-guided filter's a and b
// (FRAG_CAB, blurred again), then each pixel's light moved away from the base by u_clar × the midtone weight.
const CLARITY = `
const float CLARITY_EPS = 0.1;     // filmlook.CLARITY_EPS
const float CLARITY_FLOOR = 1e-4;  // filmlook.CLARITY_FLOOR
float logLum(vec3 l) { return log2(max(dot(l, vec3(0.2126, 0.7152, 0.0722)), CLARITY_FLOOR)); }
`;
const FRAG_CSRC = HEAD + CLARITY + `
uniform sampler2D u_lin;
void main() {
  float i = logLum(texelFetch(u_lin, ivec2(gl_FragCoord.xy), 0).rgb);
  o = vec4(i, i * i, 0.0, 1.0);
}`;
const FRAG_CAB = HEAD + CLARITY + `
uniform sampler2D u_m;  // the blurred log2 luminance and its blurred square
void main() {
  vec2 m = texelFetch(u_m, ivec2(gl_FragCoord.xy), 0).rg;
  float v = max(m.y - m.x * m.x, 0.0);
  float a = v / (v + CLARITY_EPS);
  o = vec4(a, m.x - a * m.x, 0.0, 1.0);
}`;
const FRAG_CMIX = HEAD + CLARITY + `
uniform sampler2D u_lin;
uniform sampler2D u_ab;  // the blurred a and b
uniform float u_clar;
float l2s(float x) { x = clamp(x, 0.0, 1.0); return x <= 0.0031308 ? x * 12.92 : 1.055 * pow(x, 1.0 / 2.4) - 0.055; }
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec3 l = texelFetch(u_lin, p, 0).rgb;
  vec2 ab = texelFetch(u_ab, p, 0).rg;
  float i = logLum(l);
  float base = ab.x * i + ab.y;
  float t = l2s(exp2(base));
  o = vec4(l * exp2(u_clar * (4.0 * t * (1.0 - t)) * (i - base)), 1.0);
}`;

// filmlook.vignette_mask: the share of light reaching a pixel (symmetric, so the flipped rows don't matter).
const VIGNETTE = `
uniform vec3 u_vig;      // intensity, radius, smoothness (half-diagonals from the centre)
uniform vec3 u_vigGeo;   // centre x, centre y, half-diagonal (px)
float vignette(ivec2 p) {
  if (u_vig.x <= 0.0) return 1.0;
  float x = float(p.x) + 0.5 - u_vigGeo.x;
  float y = float(p.y) + 0.5 - u_vigGeo.y;
  float r = sqrt(x * x + y * y) / u_vigGeo.z;
  float t = clamp((r - u_vig.y) / max(u_vig.z, 1e-4), 0.0, 1.0);
  return 1.0 - u_vig.x * (t * t * (3.0 - 2.0 * t));
}
`;

// Halation source: how far past the highlight threshold each pixel is (after the vignette, like the print).
const FRAG_HI = HEAD + VIGNETTE + `
uniform sampler2D u_lin;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec3 l = texelFetch(u_lin, p, 0).rgb * vignette(p);
  float lum = dot(l, vec3(0.2126, 0.7152, 0.0722));
  float h = clamp((lum - 0.55) / 0.45, 0.0, 1.0);
  o = vec4(h * h, 0.0, 0.0, 1.0);
}`;

const FRAG_MAIN = HEAD + VIGNETTE + `
uniform sampler2D u_lin;
uniform sampler2D u_glow;
uniform sampler2D u_lut;
uniform sampler2D u_g1;
uniform sampler2D u_g2;
uniform sampler2D u_gc;
uniform int u_mode;          // 0 the look, 1 the plain positive
uniform float u_halation;
uniform vec3 u_wb;
uniform int u_mono;
uniform vec3 u_mix;
uniform float u_sat;
uniform int u_hmix;           // 1: the colour mixer isn't neutral (filmlook.colour_mix leaves a neutral one out)
uniform float u_hhue[8];      // hsl_hue, hsl_sat, hsl_lum in HSL_COLOURS order
uniform float u_hsat[8];
uniform float u_hlum[8];
uniform vec3 u_shadow;
uniform vec3 u_high;
uniform float u_grain;
uniform float u_gfloor;
uniform float u_gcenter;
uniform float u_gwidth;
uniform float u_chroma;
uniform vec4 u_gstd;          // the blurred noises' std: size, size*2.2, size*1.3, and of the two-octave mix
const vec3 W = vec3(0.2126, 0.7152, 0.0722);
const float EPS = 1.1920929e-7;

float l2s(float x) { x = clamp(x, 0.0, 1.0); return x <= 0.0031308 ? x * 12.92 : 1.055 * pow(x, 1.0 / 2.4) - 0.055; }
vec3 l2s3(vec3 v) { return vec3(l2s(v.r), l2s(v.g), l2s(v.b)); }

// cv2.COLOR_RGB2HSV / COLOR_HSV2RGB on float images: H 0..360, S and V 0..1
vec3 rgb2hsv(vec3 c) {
  float r = c.r, g = c.g, b = c.b;
  float v = max(max(r, g), b);
  float vmin = min(min(r, g), b);
  float diff = v - vmin;
  float s = diff / (abs(v) + EPS);
  float k = 60.0 / (diff + EPS);
  float h;
  if (v == r) h = (g - b) * k;
  else if (v == g) h = (b - r) * k + 120.0;
  else h = (r - g) * k + 240.0;
  if (h < 0.0) h += 360.0;
  return vec3(h, s, v);
}
vec3 hsv2rgb(vec3 c) {
  float h = c.x, s = c.y, v = c.z;
  if (s == 0.0) return vec3(v);
  h *= 6.0 / 360.0;
  h = mod(h, 6.0);
  int sector = int(floor(h));
  h -= float(sector);
  if (sector < 0 || sector >= 6) { sector = 0; h = 0.0; }
  float t0 = v, t1 = v * (1.0 - s), t2 = v * (1.0 - s * h), t3 = v * (1.0 - s * (1.0 - h));
  if (sector == 0) return vec3(t0, t3, t1);
  if (sector == 1) return vec3(t2, t0, t1);
  if (sector == 2) return vec3(t1, t0, t3);
  if (sector == 3) return vec3(t1, t2, t0);
  if (sector == 4) return vec3(t3, t1, t0);
  return vec3(t0, t1, t2);
}
// filmlook.saturate: OpenCV's HSV saturation times the look's
vec3 saturate(vec3 rgb) {
  vec3 hsv = rgb2hsv(rgb);
  return hsv2rgb(vec3(hsv.x, clamp(hsv.y * u_sat, 0.0, 1.0), hsv.z));
}

// filmlook.colour_mix: the colour mixer in OKLab (Ottosson's matrices, rows; inverses as numpy's)
const float HSL_HUES[8] = float[8](29.0, 53.0, 110.0, 142.0, 195.0, 264.0, 294.0, 328.0);
const vec2 LUM_GATE = vec2(0.015, 0.08);
vec3 toOklab(vec3 c) {
  vec3 lms = vec3(dot(c, vec3(0.4122214708, 0.5363325363, 0.0514459929)),
                  dot(c, vec3(0.2119034982, 0.6806995451, 0.1073969566)),
                  dot(c, vec3(0.0883024619, 0.2817188376, 0.6299787005)));
  lms = sign(lms) * pow(abs(lms), vec3(1.0 / 3.0));
  return vec3(dot(lms, vec3(0.2104542553, 0.7936177850, -0.0040720468)),
              dot(lms, vec3(1.9779984951, -2.4285922050, 0.4505937099)),
              dot(lms, vec3(0.0259040371, 0.7827717662, -0.8086757660)));
}
vec3 fromOklab(vec3 lab) {
  vec3 lms = vec3(dot(lab, vec3(0.9999999985, 0.3963377922, 0.2158037580)),
                  dot(lab, vec3(1.0000000089, -0.1055613423, -0.0638541748)),
                  dot(lab, vec3(1.0000000546, -0.0894841821, -1.2914855380)));
  lms = lms * lms * lms;
  return vec3(dot(lms, vec3(4.0767419429, -3.3077119912, 0.2309699769)),
              dot(lms, vec3(-1.2684381262, 2.6097576043, -0.3413194243)),
              dot(lms, vec3(-0.0041960551, -0.7034186762, 1.7076146700)));
}
// filmlook.hsl_blend: the setting at hue h, a smoothstep blend of the two colours it lies between
float hslBlend(float h, float v[8]) {
  float lo = HSL_HUES[7] - 360.0, hi = HSL_HUES[0], vlo = v[7], vhi = v[0];
  for (int i = 0; i < 8; i++) {
    if (h >= HSL_HUES[i]) {
      lo = HSL_HUES[i];
      vlo = v[i];
      hi = i < 7 ? HSL_HUES[i + 1] : HSL_HUES[0] + 360.0;
      vhi = i < 7 ? v[i + 1] : v[0];
    }
  }
  float t = clamp((h - lo) / (hi - lo), 0.0, 1.0);
  return vlo + (vhi - vlo) * (t * t * (3.0 - 2.0 * t));
}
vec3 colourMix(vec3 lin) {
  vec3 lab = toOklab(lin);
  float chroma = length(lab.yz);
  float h = chroma > 0.0 ? mod(degrees(atan(lab.z, lab.y)), 360.0) : 0.0;  // numpy's arctan2(0, 0) = 0
  float turn = radians(h + hslBlend(h, u_hhue));
  float c = chroma * max(hslBlend(h, u_hsat), 0.0);
  vec3 m = fromOklab(vec3(lab.x, c * cos(turn), c * sin(turn)));
  float t = clamp((chroma - LUM_GATE.x) / (LUM_GATE.y - LUM_GATE.x), 0.0, 1.0);
  m *= exp2(hslBlend(h, u_hlum) * (t * t * (3.0 - 2.0 * t)));
  float y = max(dot(m, W), 0.0);
  float low = min(min(m.r, m.g), m.b);
  if (low < 0.0) m = y + (m - y) * (y / max(y - low, 1e-9));
  return m;
}
float lut(float v) { return texelFetch(u_lut, ivec2(clamp(int(v * 4095.0), 0, 4095), 0), 0).r; }

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec3 lin = texelFetch(u_lin, p, 0).rgb;
  if (u_mode == 1) { o = vec4(l2s3(lin), 1.0); return; }
  lin *= vignette(p);
  if (u_halation > 0.0) {
    float glow = texelFetch(u_glow, p, 0).r;
    lin = lin + u_halation * glow * vec3(1.0, 0.38, 0.14) * (1.0 - lin);
  }
  lin *= u_wb;
  if (u_mono == 0 && u_hmix == 1) lin = colourMix(lin);
  vec3 x = l2s3(lin);
  if (u_mono == 1) x = vec3(dot(x, u_mix));
  else x = saturate(x);
  x = clamp(x, 0.0, 1.0);
  x = vec3(lut(x.r), lut(x.g), lut(x.b));
  float lum = dot(x, W);
  x = x + (1.0 - lum) * (1.0 - lum) * u_shadow + lum * lum * u_high;
  if (u_grain > 0.0) {
    float L = clamp(dot(x, W), 0.0, 1.0);
    float d = (L - u_gcenter) / u_gwidth;
    float amp = u_grain * (u_gfloor + (1.0 - u_gfloor) * max(0.0, 1.0 - d * d));
    float mono = (texelFetch(u_g1, p, 0).r / u_gstd.x + 0.45 * texelFetch(u_g2, p, 0).r / u_gstd.y) / u_gstd.w;
    vec3 grain = (1.0 - u_chroma) * vec3(mono) + u_chroma * texelFetch(u_gc, p, 0).rgb / u_gstd.z;
    x += amp * grain;
  }
  o = vec4(clamp(x, 0.0, 1.0), 1.0);
}`;

class Engine {
  constructor(canvas) {
    const gl = canvas.getContext("webgl2", {
      alpha: false, antialias: false, depth: false, premultipliedAlpha: false, preserveDrawingBuffer: true,
    });
    if (!gl) throw new Error("WebGL 2 isn't available in this browser.");
    if (!gl.getExtension("EXT_color_buffer_float")) throw new Error("This GPU can't render to float textures.");
    this.gl = gl;
    this.canvas = canvas;
    this.vao = gl.createVertexArray();
    this.progs = {
      invert: this.program(FRAG_INVERT),
      blur: this.program(FRAG_BLUR),
      edge: this.program(FRAG_EDGE),
      dust: this.program(FRAG_DUST),
      hi: this.program(FRAG_HI),
      dsrc: this.program(FRAG_DSRC),
      dmix: this.program(FRAG_DMIX),
      csrc: this.program(FRAG_CSRC),
      cab: this.program(FRAG_CAB),
      cmix: this.program(FRAG_CMIX),
      main: this.program(FRAG_MAIN),
    };
    this.fbos = new Map();
    this.sized = [];
    this.dummy = this.texture(1, 1, gl.RGBA32F, gl.RGBA, gl.FLOAT, new Float32Array(4));
    this.lutTex = this.texture(4096, 1, gl.R32F, gl.RED, gl.FLOAT, null);
    this.kernTex = this.texture(KERNEL_MAX, 1, gl.R32F, gl.RED, gl.FLOAT, null);
    this.partsTex = null; // the dust's spots, two texels each (FRAG_DUST)
    this.partsCap = 0;
    this.w = 0;
    this.h = 0;
    this.cache = {};
  }

  program(frag) {
    const gl = this.gl;
    const compile = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const p = gl.createProgram();
    gl.attachShader(p, compile(gl.VERTEX_SHADER, VERT));
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, frag));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    p.loc = {};
    return p;
  }

  texture(w, h, internal, format, type, data) {
    const gl = this.gl;
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, format, type, data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }

  sizedTexture(internal, format, type, data = null) {
    const t = this.texture(this.w, this.h, internal, format, type, data);
    this.sized.push(t);
    return t;
  }

  fbo(tex) {
    if (!tex) return null;
    let f = this.fbos.get(tex);
    if (!f) {
      const gl = this.gl;
      f = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, f);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      this.fbos.set(tex, f);
    }
    return f;
  }

  /** Draws one pass into target (a texture, or null for the canvas). uniforms: name → [type, value]. */
  pass(prog, target, uniforms) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo(target));
    gl.viewport(0, 0, this.w, this.h);
    gl.useProgram(prog);
    gl.bindVertexArray(this.vao);
    let unit = 0;
    for (const [name, [type, value]] of Object.entries(uniforms)) {
      let loc = prog.loc[name];
      if (loc === undefined) loc = prog.loc[name] = gl.getUniformLocation(prog, name);
      if (loc === null) continue;
      if (type === "tex") {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, value || this.dummy);
        gl.uniform1i(loc, unit++);
      } else if (type === "i") gl.uniform1i(loc, value);
      else if (type === "f") gl.uniform1f(loc, value);
      else if (type === "v3") gl.uniform3fv(loc, value);
      else if (type === "v4") gl.uniform4fv(loc, value);
      else if (type === "iv2") gl.uniform2iv(loc, value);
      else if (type === "fv") gl.uniform1fv(loc, value);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /** src → dst through tmp; returns the std a unit white noise has after this blur (sum of squared weights, 2D). */
  blur(src, dst, tmp, sigma) {
    const gl = this.gl;
    const k = gaussKernel(sigma);
    const r = k.length - 1;
    gl.bindTexture(gl.TEXTURE_2D, this.kernTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, k.length, 1, gl.RED, gl.FLOAT, k);
    this.pass(this.progs.blur, tmp, { u_src: ["tex", src], u_dir: ["iv2", [1, 0]], u_r: ["i", r], u_k: ["tex", this.kernTex] });
    this.pass(this.progs.blur, dst, { u_src: ["tex", tmp], u_dir: ["iv2", [0, 1]], u_r: ["i", r], u_k: ["tex", this.kernTex] });
    let sq = k[0] * k[0];
    for (let i = 1; i <= r; i++) sq += 2 * k[i] * k[i];
    return sq;
  }

  /** A new sample: rgb = the developer's decoded pixels (top row first), kind c41 / bw / positive. */
  setImage(rgb, w, h, kind, baseRgb, seed) {
    const gl = this.gl;
    if (w !== this.w || h !== this.h) {
      for (const t of this.sized) {
        const f = this.fbos.get(t);
        if (f) gl.deleteFramebuffer(f);
        this.fbos.delete(t);
        gl.deleteTexture(t);
      }
      this.sized = [];
      this.w = w;
      this.h = h;
      this.canvas.width = w;
      this.canvas.height = h;
      const F4 = [gl.RGBA32F, gl.RGBA, gl.FLOAT];
      const F1 = [gl.R32F, gl.RED, gl.FLOAT];
      const F2 = [gl.RG32F, gl.RG, gl.FLOAT];
      this.neg = this.sizedTexture(gl.RGB8, gl.RGB, gl.UNSIGNED_BYTE);
      this.csrc = this.sizedTexture(...F2);
      this.cblur = this.sizedTexture(...F2);
      this.tmp2 = this.sizedTexture(...F2);
      this.clar = this.sizedTexture(...F4);
      this.lin = this.sizedTexture(...F4);
      this.dusty = this.sizedTexture(...F4);
      this.edge = this.sizedTexture(...F4);
      this.soft = this.sizedTexture(...F4);
      this.dsrc = this.sizedTexture(...F4);
      this.dhalo = this.sizedTexture(...F4);
      this.diff = this.sizedTexture(...F4);
      this.tmp4 = this.sizedTexture(...F4);
      this.hiTex = this.sizedTexture(...F1);
      this.glow = this.sizedTexture(...F1);
      this.tmp1 = this.sizedTexture(...F1);
      this.g1 = this.sizedTexture(...F1);
      this.g2 = this.sizedTexture(...F1);
      this.gc = this.sizedTexture(...F4);
      this.n1 = this.sizedTexture(gl.R32F, gl.RED, gl.FLOAT, normals(w * h, seed));
      this.n2 = this.sizedTexture(gl.R32F, gl.RED, gl.FLOAT, normals(w * h, seed + 1));
      this.nc = this.sizedTexture(gl.RGB32F, gl.RGB, gl.FLOAT, normals(w * h * 3, seed + 2));
    }
    gl.bindTexture(gl.TEXTURE_2D, this.neg);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGB, gl.UNSIGNED_BYTE, rgb);
    const kindId = kind === "positive" ? 2 : kind === "bw" ? 1 : 0;
    const base = (baseRgb || [255, 255, 255]).map((c) => Math.max(c, 1));
    this.pass(this.progs.invert, this.lin, { u_neg: ["tex", this.neg], u_base: ["v3", base], u_kind: ["i", kindId], u_h: ["i", h] });
    this.cache = {};
  }

  /** The dust's spots (dustSpots) into the texture FRAG_DUST reads. */
  uploadDust(spots) {
    const gl = this.gl;
    const n = Math.max(spots.length, 1);
    const data = new Float32Array(n * 8);
    spots.forEach(([blob, x, y, size, light, x0, x1, y0, y1], k) => {
      data.set([x, y, blob ? size : -size, light], k * 4);
      data.set([x0, x1, y0, y1], (n + k) * 4);
    });
    if (n > this.partsCap || !this.partsTex) {
      if (this.partsTex) gl.deleteTexture(this.partsTex);
      this.partsCap = Math.max(n, 64);
      this.partsTex = this.texture(this.partsCap, 2, gl.RGBA32F, gl.RGBA, gl.FLOAT, null);
    }
    gl.bindTexture(gl.TEXTURE_2D, this.partsTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, n, 1, gl.RGBA, gl.FLOAT, data.subarray(0, n * 4));
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 1, n, 1, gl.RGBA, gl.FLOAT, data.subarray(n * 4));
  }

  /** edge: the lens' edge blur to add first (lens.json edge_blur), or null when the negative has it baked in.
   *  dust: the flash's dust to add before it (dustFor), or null. */
  render(look, mode, edge = null, dust = null) {
    if (!this.w) return;
    const scale = Math.max(this.w, this.h) / 1500;
    if (mode === "before") {
      this.pass(this.progs.main, null, { u_lin: ["tex", this.lin], u_mode: ["i", 1] });
      return;
    }
    // 0-. the flash's dust: light in front of the lens, so everything after treats it as the scene
    let src = this.lin;
    const dustKey = dust ? dust.key : "";
    if (this.cache.dust !== dustKey) {
      if (dustKey) {
        this.uploadDust(dust.spots);
        this.pass(this.progs.dust, this.dusty, {
          u_lin: ["tex", this.lin],
          u_parts: ["tex", this.partsTex],
          u_n: ["i", dust.spots.length],
          u_color: ["v3", dust.color],
          u_bedge: ["f", dust.edge],
          u_rim: ["f", dust.rim],
          u_h: ["i", this.h],
        });
      }
      this.cache.dust = dustKey;
      this.cache.edge = undefined;
    }
    if (dustKey) src = this.dusty;
    // 0. the lens' edge blur, the same for every stock
    let lin = src;
    const edgeKey = edge && edge.amount > 0 ? JSON.stringify([edge.amount, edge.radius, edge.smoothness]) : "";
    if (this.cache.edge !== edgeKey) {
      if (edgeKey) {
        this.pass(this.progs.edge, this.edge, {
          u_lin: ["tex", src],
          u_edge: ["v3", [edge.amount, edge.radius, edge.smoothness]],
          u_edgeGeo: ["v3", [this.w / 2, this.h / 2, Math.hypot(this.h, this.w) / 2]],
          u_taps: ["i", edgeTaps(edge.amount, this.w, this.h)],
        });
      }
      this.cache.edge = edgeKey;
      this.cache.soft = undefined;
      this.cache.diff = undefined;
      this.cache.glow = undefined;
    }
    if (edgeKey) lin = this.edge;
    // 1. softness
    const soft = look.soft > 0 ? look.soft * scale : 0;
    if (soft > 0) {
      if (this.cache.soft !== soft) {
        this.blur(lin, this.soft, this.tmp4, soft);
        this.cache.soft = soft;
        this.cache.glow = undefined;
      }
      lin = this.soft;
    } else if (this.cache.soft !== 0) {
      this.cache.soft = 0;
      this.cache.glow = undefined;
    }
    // 1a. diffusion: the scattered light's halo, mixed back in
    if (look.diffusion > 0) {
      const diffKey = JSON.stringify([soft, look.diffusion, look.diffusion_radius, look.diffusion_threshold]);
      if (this.cache.diff !== diffKey) {
        const thr = { u_dthr: ["f", look.diffusion_threshold] };
        this.pass(this.progs.dsrc, this.dsrc, { u_lin: ["tex", lin], ...thr });
        this.blur(this.dsrc, this.dhalo, this.tmp4, look.diffusion_radius * scale);
        this.pass(this.progs.dmix, this.diff, {
          u_lin: ["tex", lin], u_halo: ["tex", this.dhalo], u_diff: ["f", look.diffusion], ...thr,
        });
        this.cache.diff = diffKey;
        this.cache.glow = undefined;
      }
      lin = this.diff;
    } else if (this.cache.diff !== null) {
      this.cache.diff = null;
      this.cache.glow = undefined;
    }
    // 1c. clarity: midtone local contrast against an edge-aware base, on the light before the vignette
    if (look.clarity) {
      const sigma = look.clarity_radius * scale;
      const clarKey = JSON.stringify([this.cache.dust, this.cache.edge, soft, this.cache.diff, look.clarity, sigma]);
      if (this.cache.clar !== clarKey) {
        this.pass(this.progs.csrc, this.csrc, { u_lin: ["tex", lin] });
        this.blur(this.csrc, this.cblur, this.tmp2, sigma);
        this.pass(this.progs.cab, this.csrc, { u_m: ["tex", this.cblur] });
        this.blur(this.csrc, this.cblur, this.tmp2, sigma);
        this.pass(this.progs.cmix, this.clar, {
          u_lin: ["tex", lin], u_ab: ["tex", this.cblur], u_clar: ["f", look.clarity],
        });
        this.cache.clar = clarKey;
        this.cache.glow = undefined;
      }
      lin = this.clar;
    } else if (this.cache.clar !== null) {
      this.cache.clar = null;
      this.cache.glow = undefined;
    }
    // 1b. vignette (applied in the shaders), on the light before halation sees it
    const vig = {
      u_vig: ["v3", [look.vignette || 0, look.vignette_radius ?? 0.5, look.vignette_smoothness ?? 0.5]],
      u_vigGeo: ["v3", [this.w / 2, this.h / 2, Math.hypot(this.h, this.w) / 2]],
    };
    // 2. halation glow, from the softened, vignetted image
    const glowKey = JSON.stringify([soft, vig.u_vig[1]]);
    if (look.halation > 0 && this.cache.glow !== glowKey) {
      this.pass(this.progs.hi, this.hiTex, { u_lin: ["tex", lin], ...vig });
      this.blur(this.hiTex, this.glow, this.tmp1, 7 * scale);
      this.cache.glow = glowKey;
    }
    // 7. grain field: two mono octaves and three colour ones
    const grainSigma = look.grain_size * scale;
    if (look.grain > 0 && this.cache.grain !== grainSigma) {
      const s1 = this.blur(this.n1, this.g1, this.tmp1, grainSigma);
      const s2 = this.blur(this.n2, this.g2, this.tmp1, grainSigma * 2.2);
      const sc = this.blur(this.nc, this.gc, this.tmp4, grainSigma * 1.3);
      this.gstd = [s1, s2, sc, Math.sqrt(1 + 0.45 * 0.45)];
      this.cache.grain = grainSigma;
    }
    // 5. the tone curve's LUT
    const lutKey = JSON.stringify(look.curve);
    if (this.cache.lut !== lutKey) {
      const gl = this.gl;
      gl.bindTexture(gl.TEXTURE_2D, this.lutTex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 4096, 1, gl.RED, gl.FLOAT, curveLut(look.curve));
      this.cache.lut = lutKey;
    }
    this.pass(this.progs.main, null, {
      u_lin: ["tex", lin],
      u_glow: ["tex", this.glow],
      u_lut: ["tex", this.lutTex],
      u_g1: ["tex", this.g1],
      u_g2: ["tex", this.g2],
      u_gc: ["tex", this.gc],
      u_mode: ["i", 0],
      ...vig,
      u_halation: ["f", look.halation],
      u_wb: ["v3", look.wb],
      u_mono: ["i", look.mono ? 1 : 0],
      u_mix: ["v3", look.mono_mix || DEFAULT_MONO_MIX],
      u_sat: ["f", look.sat],
      u_hmix: ["i", mixerNeutral(look) ? 0 : 1],
      u_hhue: ["fv", look.hsl_hue],
      u_hsat: ["fv", look.hsl_sat],
      u_hlum: ["fv", look.hsl_lum],
      u_shadow: ["v3", look.shadow_tint],
      u_high: ["v3", look.highlight_tint],
      u_grain: ["f", look.grain],
      u_gfloor: ["f", look.grain_floor ?? 0.3],
      u_gcenter: ["f", look.grain_center ?? 0.5],
      u_gwidth: ["f", look.grain_width ?? 0.5],
      u_chroma: ["f", look.chroma_grain],
      u_gstd: ["v4", this.gstd || [1, 1, 1, 1]],
    });
  }

  /** The canvas as RGBA bytes, top row first. */
  read() {
    const gl = this.gl;
    const px = new Uint8Array(this.w * this.h * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.readPixels(0, 0, this.w, this.h, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const row = this.w * 4;
    const out = new Uint8Array(px.length);
    for (let y = 0; y < this.h; y++) out.set(px.subarray((this.h - 1 - y) * row, (this.h - y) * row), y * row);
    return out;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Tone curve editor

class CurveEditor {
  constructor(canvas, info, pointBox, onChange) {
    this.canvas = canvas;
    this.info = info;
    this.pointBox = pointBox;
    this.onChange = onChange; // (points, commit)
    this.points = [[0, 0], [1, 1]];
    this.sel = -1;
    this.drag = -1;
    this.hover = null;
    canvas.addEventListener("pointerdown", (e) => this.down(e));
    canvas.addEventListener("pointermove", (e) => this.move(e));
    canvas.addEventListener("pointerup", (e) => this.up(e));
    canvas.addEventListener("pointercancel", (e) => this.up(e));
    canvas.addEventListener("pointerleave", () => { this.hover = null; this.draw(); });
    canvas.addEventListener("dblclick", (e) => this.remove(e));
    new ResizeObserver(() => this.draw()).observe(canvas);
  }

  set(points) {
    this.points = clone(points);
    if (this.sel >= this.points.length) this.sel = -1;
    this.draw();
    this.showPoint();
  }

  geom() {
    const r = this.canvas.getBoundingClientRect();
    const pad = 10;
    return { r, pad, w: r.width - 2 * pad, h: r.height - 2 * pad };
  }

  toXY(e) {
    const g = this.geom();
    return [
      Math.min(1, Math.max(0, (e.clientX - g.r.left - g.pad) / g.w)),
      Math.min(1, Math.max(0, 1 - (e.clientY - g.r.top - g.pad) / g.h)),
    ];
  }

  hit(e) {
    const g = this.geom();
    for (let i = 0; i < this.points.length; i++) {
      const px = g.r.left + g.pad + this.points[i][0] * g.w;
      const py = g.r.top + g.pad + (1 - this.points[i][1]) * g.h;
      if (Math.hypot(e.clientX - px, e.clientY - py) <= 9) return i;
    }
    return -1;
  }

  down(e) {
    let i = this.hit(e);
    if (i < 0) {
      const [x, y] = this.toXY(e);
      const at = this.points.findIndex((p) => p[0] > x);
      if (at <= 0 || x - this.points[at - 1][0] < 0.02 || this.points[at][0] - x < 0.02 || this.points.length >= 24) return;
      this.points.splice(at, 0, [round(x, 3), round(y, 3)]);
      i = at;
      this.onChange(this.points, false);
    }
    this.sel = this.drag = i;
    this.canvas.setPointerCapture(e.pointerId);
    this.draw();
    this.showPoint();
  }

  move(e) {
    const [x, y] = this.toXY(e);
    this.hover = x;
    if (this.drag < 0) return this.draw();
    const i = this.drag;
    const last = this.points.length - 1;
    let nx = x;
    if (i === 0) nx = 0;
    else if (i === last) nx = 1;
    else nx = Math.min(this.points[i + 1][0] - 0.01, Math.max(this.points[i - 1][0] + 0.01, x));
    this.points[i] = [round(nx, 3), round(y, 3)];
    this.onChange(this.points, false);
    this.draw();
    this.showPoint();
  }

  up() {
    if (this.drag < 0) return;
    this.drag = -1;
    this.onChange(this.points, true);
  }

  remove(e) {
    const i = this.hit(e);
    if (i <= 0 || i >= this.points.length - 1) return;
    this.points.splice(i, 1);
    this.sel = -1;
    this.onChange(this.points, true);
    this.draw();
    this.showPoint();
  }

  showPoint() {
    const box = this.pointBox;
    box.replaceChildren();
    if (this.sel < 0) {
      box.append(el("span", "", "click to add · drag · double-click removes"));
      return;
    }
    const p = this.points[this.sel];
    const input = (v, idx) => {
      const n = el("input");
      n.type = "number";
      n.step = "0.005";
      n.min = "0";
      n.max = "1";
      n.value = v;
      const fixedX = idx === 0 && (this.sel === 0 || this.sel === this.points.length - 1);
      n.disabled = fixedX;
      n.onchange = () => {
        let val = Math.min(1, Math.max(0, parseFloat(n.value)));
        if (!Number.isFinite(val)) return this.showPoint();
        if (idx === 0) val = Math.min(this.points[this.sel + 1][0] - 0.01, Math.max(this.points[this.sel - 1][0] + 0.01, val));
        this.points[this.sel][idx] = round(val, 3);
        this.onChange(this.points, true);
        this.draw();
        this.showPoint();
      };
      return n;
    };
    box.append(el("span", "", `point ${this.sel + 1}`), input(p[0], 0), el("span", "", "→"), input(p[1], 1));
  }

  draw() {
    const c = this.canvas;
    const dpr = devicePixelRatio || 1;
    const r = c.getBoundingClientRect();
    if (!r.width) return;
    c.width = Math.round(r.width * dpr);
    c.height = Math.round(r.height * dpr);
    const ctx = c.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const pad = 10;
    const w = r.width - 2 * pad;
    const h = r.height - 2 * pad;
    const X = (x) => pad + x * w;
    const Y = (y) => pad + (1 - y) * h;
    ctx.clearRect(0, 0, r.width, r.height);
    ctx.strokeStyle = "#262626";
    ctx.lineWidth = 1;
    for (let i = 0; i <= 4; i++) {
      ctx.beginPath(); ctx.moveTo(X(i / 4), Y(0)); ctx.lineTo(X(i / 4), Y(1)); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(X(0), Y(i / 4)); ctx.lineTo(X(1), Y(i / 4)); ctx.stroke();
    }
    ctx.setLineDash([3, 4]);
    ctx.strokeStyle = "#444";
    ctx.beginPath(); ctx.moveTo(X(0), Y(0)); ctx.lineTo(X(1), Y(1)); ctx.stroke();
    ctx.setLineDash([]);
    const f = pchip(this.points);
    ctx.strokeStyle = "#f4db50";
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (let i = 0; i <= 200; i++) {
      const x = i / 200;
      const y = Math.min(1, Math.max(0, f(x)));
      if (i === 0) ctx.moveTo(X(x), Y(y)); else ctx.lineTo(X(x), Y(y));
    }
    ctx.stroke();
    this.points.forEach((p, i) => {
      ctx.beginPath();
      ctx.arc(X(p[0]), Y(p[1]), i === this.sel ? 6 : 4.5, 0, Math.PI * 2);
      ctx.fillStyle = i === this.sel ? "#f4db50" : "#121212";
      ctx.fill();
      ctx.strokeStyle = "#f4db50";
      ctx.lineWidth = 1.5;
      ctx.stroke();
    });
    if (this.hover !== null) {
      const y = f(this.hover);
      ctx.strokeStyle = "rgba(255,255,255,0.18)";
      ctx.beginPath(); ctx.moveTo(X(this.hover), Y(0)); ctx.lineTo(X(this.hover), Y(1)); ctx.stroke();
      this.info.textContent = `in ${this.hover.toFixed(3)} → out ${y.toFixed(3)}`;
    } else {
      this.info.textContent = `${this.points.length} points`;
    }
  }
}

function round(v, digits) {
  const k = 10 ** digits;
  return Math.round(v * k) / k;
}

function decimals(step) {
  const s = String(step);
  return s.includes(".") ? s.length - s.indexOf(".") - 1 : 0;
}

// ---------------------------------------------------------------------------------------------------------------------
// State

const S = {
  saved: {},       // id → look, as in looks.json
  work: {},        // id → look, as edited
  order: [],       // ids, in file order (new ones after their source)
  cur: null,
  committed: {},   // id → JSON of the look at its last undo step
  undo: {},
  redo: {},
  samples: [],
  sample: null,
  filter: "all",
  fit: true,
  hold: null,      // "before" | "saved" while B / V is held
  exact: null,     // { ms } while the exact print is shown
  lenses: null,      // lens id → lens (lens.json) as edited: its edge blur, shared by every stock
  lensesSaved: null, // ... as in lens.json
  lensId: "",        // the lens the Lens panel shows: the sample's, else the one shown last
  flashes: null,      // flash id → flash (flash.json) as edited: its dust, shared by every stock
  flashesSaved: null, // ... as in flash.json
  flashId: "",        // the flash the Flash panel shows: the sample's, else the one shown last
  flashTry: false,    // also show the shown flash's dust on negatives without the flash key (preview only)
  versions: {},       // looks / lens / flash → the fingerprint of the file as this page loaded or last saved it
  leaving: false,     // reloading on purpose: no unsaved-changes question
};
// The files a save writes, by the name the server's fingerprints use
const SAVED_FILES = { looks: "looks.json", lens: "lens.json", flash: "flash.json" };
let engine = null;
let curve = null;
let showers = []; // refreshers of the parameter panel's controls

const cur = () => S.work[S.cur];
/** The lens.json id of the sample on screen's lens, or "" when it gets no edge blur (develop.edge_for): a positive,
 *  "lens=none" (no lens on the camera, its lensless blur baked in), an unknown lens, or an older negative without the
 *  key (the game's blur baked in). */
const sampleLensId = () => {
  const id = S.sample ? S.sample.lens : "";
  return id && id !== NO_LENS && S.lenses && Object.hasOwn(S.lenses, id) ? id : "";
};
const sampleTakesLens = () => !!sampleLensId();
/** The lens the Lens panel shows, as edited / as in lens.json. */
const shownLens = () => (S.lenses ? S.lenses[S.lensId] : undefined);
const shownLensSaved = () => (S.lensesSaved ? S.lensesSaved[S.lensId] : undefined);
const lensDirty = () => !!S.lenses && !same(S.lenses, S.lensesSaved);
/** The flash.json id of the flash that lit the sample on screen (develop.flash_for), or "": its shot info names a flash
 *  there and it had a lens. */
const sampleFlashId = () => {
  const s = S.sample;
  const id = s ? s.flash : "";
  return id && s.lens !== NO_LENS && S.flashes && Object.hasOwn(S.flashes, id) ? id : "";
};
/** The flash whose dust the sample on screen gets in the preview and Exact print: its own, or the shown one while
 *  the try switch is on and the sample has no flash key (never with lens=none, like the developer). */
const sampleDustFlashId = () => {
  const own = sampleFlashId();
  if (own) return own;
  const s = S.sample;
  return S.flashTry && s && !s.flash && s.lens !== NO_LENS && shownFlash() ? S.flashId : "";
};
/** The flash the Flash panel shows, as edited / as in flash.json. */
const shownFlash = () => (S.flashes ? S.flashes[S.flashId] : undefined);
const shownFlashSaved = () => (S.flashesSaved ? S.flashesSaved[S.flashId] : undefined);
const flashDirty = () => !!S.flashes && !same(S.flashes, S.flashesSaved);

let dustMemo = { key: null, value: null };
/** What the engine needs to draw the dust of this flash (flash.json entry) on the sample on screen, or null. */
function dustFor(flash) {
  const s = S.sample;
  if (!flash || !s || !engine || !engine.w || s.seed === undefined) return null;
  const key = JSON.stringify([s.id, s.seed, engine.w, engine.h, flash.dust, flash.color]);
  if (dustMemo.key !== key) {
    const parts = dustParticles(engine.w, engine.h, flash.dust, s.seed);
    dustMemo = {
      key,
      value: {
        key,
        particles: parts.length,
        blobs: parts.filter((p) => p[0]).length,
        spots: dustSpots(parts, flash.dust, engine.w, engine.h),
        color: flash.color || [1, 0.97, 0.92],
        edge: flash.dust.blob_edge ?? 0.2,
        rim: flash.dust.blob_rim || 0,
      },
    };
  }
  return dustMemo.value;
}

function status(text, error = false) {
  const s = $("status");
  s.textContent = text;
  s.className = error ? "err" : "";
}

// ---------------------------------------------------------------------------------------------------------------------
// Rendering

let frameQueued = false;
function render() {
  if (frameQueued) return;
  frameQueued = true;
  requestAnimationFrame(() => {
    frameQueued = false;
    draw();
  });
}

function draw() {
  if (!engine || !engine.w || !S.cur) return;
  const savedLook = S.saved[S.cur];
  const lensId = sampleLensId();
  const flashId = sampleDustFlashId();
  if (S.hold === "saved" && savedLook) {
    engine.render(savedLook, "look", lensId ? S.lensesSaved[lensId].edge_blur : null,
      flashId ? dustFor(S.flashesSaved[flashId]) : null);
  } else {
    engine.render(cur(), S.hold === "before" ? "before" : "look", lensId ? S.lenses[lensId].edge_blur : null,
      flashId ? dustFor(S.flashes[flashId]) : null);
  }
  const badge = $("badge");
  const text = S.hold === "before" ? "BEFORE · the plain positive"
    : S.hold === "saved" ? (savedLook ? "SAVED · as in looks.json, lens.json and flash.json" : "not saved yet")
      : S.exact ? `EXACT PRINT · the hub's developer, ${S.exact.ms} ms` : "";
  badge.textContent = text;
  badge.hidden = !text;
  badge.classList.toggle("exact", !!S.exact && !S.hold);
  $("exactImg").hidden = !S.exact || !!S.hold;
}

function changed(commitNow) {
  if (S.exact) hideExact();
  render();
  refreshMeta();
  if (commitNow) commit();
}

function hideExact() {
  S.exact = null;
  const img = $("exactImg");
  if (img.src) URL.revokeObjectURL(img.src);
  img.removeAttribute("src");
  img.hidden = true;
  draw();
}

function layoutFrame() {
  const frame = $("frame");
  if (!engine || !engine.w) return;
  const stage = $("stage");
  stage.classList.toggle("one", !S.fit);
  let w;
  let h;
  if (S.fit) {
    const k = Math.min((stage.clientWidth - 24) / engine.w, (stage.clientHeight - 24) / engine.h, 2);
    w = engine.w * k;
    h = engine.h * k;
  } else {
    const dpr = devicePixelRatio || 1;
    w = engine.w / dpr;
    h = engine.h / dpr;
  }
  frame.style.width = `${w}px`;
  frame.style.height = `${h}px`;
  $("fit").classList.toggle("on", S.fit);
  $("one").classList.toggle("on", !S.fit);
}

// ---------------------------------------------------------------------------------------------------------------------
// Undo / save

function commit() {
  const id = S.cur;
  if (!id || !S.work[id]) return;
  const now = JSON.stringify(S.work[id]);
  if (S.committed[id] === now) return;
  if (S.committed[id] !== undefined) (S.undo[id] ||= []).push(S.committed[id]);
  S.redo[id] = [];
  S.committed[id] = now;
  refreshMeta();
}

function undo() {
  commit();
  const id = S.cur;
  const stack = S.undo[id];
  if (!stack || !stack.length) return;
  (S.redo[id] ||= []).push(JSON.stringify(cur()));
  const prev = stack.pop();
  S.work[id] = JSON.parse(prev);
  S.committed[id] = prev;
  lookReplaced();
}

function redo() {
  const id = S.cur;
  const stack = S.redo[id];
  if (!stack || !stack.length) return;
  (S.undo[id] ||= []).push(JSON.stringify(cur()));
  const next = stack.pop();
  S.work[id] = JSON.parse(next);
  S.committed[id] = next;
  lookReplaced();
}

function revert() {
  const id = S.cur;
  if (!S.saved[id]) return;
  commit();
  S.work[id] = clone(S.saved[id]);
  commit();
  lookReplaced();
}

function lookReplaced() {
  buildPanel();
  renderStocks();
  changed(false);
}

function unsavedIds() {
  const ids = new Set();
  for (const id of S.order) if (!same(S.work[id], S.saved[id])) ids.add(id);
  for (const id of Object.keys(S.saved)) if (!S.work[id]) ids.add(id);
  if (!same(S.order, Object.keys(S.saved)) && ids.size === 0) ids.add("(order)");
  return ids;
}

/**
 * The files this save would write that changed on disk since the page loaded them (saved from another Film Builder
 * window or the app, or edited by hand). Saving over them would undo those changes, since the page writes every
 * stock it holds: the user is asked to reload instead. True when the save may go ahead.
 */
async function freshForSave(names) {
  const now = await (await api("/api/versions")).json();
  const stale = names.filter((n) => now[n] !== S.versions[n]).map((n) => SAVED_FILES[n]);
  if (!stale.length) return true;
  const list = stale.length === 1 ? stale[0] : `${stale.slice(0, -1).join(", ")} and ${stale.at(-1)}`;
  status(`Not saved: ${list} changed on disk since this page loaded ${stale.length === 1 ? "it" : "them"}.`, true);
  const reload = await ask(`${list} changed on disk since this page loaded ${stale.length === 1 ? "it" : "them"}: `
    + "saved from another Film Builder window or the app, or edited by hand. Saving now would undo those changes.\n\n"
    + "Reload the page to get the files as they are now? Your unsaved changes here are lost; to keep some, note "
    + "them down first and press Cancel.", { ok: "Reload" });
  if (reload) {
    S.leaving = true;
    location.reload();
  }
  return false;
}

async function save() {
  commit();
  const looks = {};
  for (const id of S.order) looks[id] = S.work[id];
  try {
    const names = ["looks", ...(lensDirty() ? ["lens"] : []), ...(flashDirty() ? ["flash"] : [])];
    if (!(await freshForSave(names))) return;
    const res = await api("/api/looks", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ looks, version: S.versions.looks }),
    });
    const data = await res.json();
    S.versions.looks = data.version;
    S.saved = withDefaults(clone(data.looks));
    for (const id of S.order) {
      S.work[id] = clone(data.looks[id]);
      S.committed[id] = JSON.stringify(S.work[id]);
    }
    let lensNote = "";
    if (lensDirty()) {
      const lres = await api("/api/lens", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ lenses: S.lenses, version: S.versions.lens }),
      });
      const ldata = await lres.json();
      S.versions.lens = ldata.version;
      S.lensesSaved = clone(ldata.lenses);
      S.lenses = clone(ldata.lenses);
      lensNote = ", the lens to lens.json";
    }
    if (flashDirty()) {
      const fres = await api("/api/flash", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ flashes: S.flashes, version: S.versions.flash }),
      });
      const fdata = await fres.json();
      S.versions.flash = fdata.version;
      S.flashesSaved = clone(fdata.flashes);
      S.flashes = clone(fdata.flashes);
      lensNote += ", the flash to flash.json";
    }
    buildPanel();
    renderStocks();
    refreshMeta();
    status(`Saved ${S.order.length} stocks to looks.json${lensNote}. The hub uses them after a commit and a deploy.`);
  } catch (e) {
    status(`Not saved: ${e.message}`, true);
  }
}

function refreshMeta() {
  const id = S.cur;
  const look = cur();
  if (!look) return;
  const title = $("title");
  if (document.activeElement !== title) title.value = look.title || "";
  $("lookId").textContent = id;
  const dirty = unsavedIds();
  const u = $("unsaved");
  const lens = lensDirty();
  const flash = flashDirty();
  u.hidden = dirty.size === 0 && !lens && !flash;
  const stocks = dirty.size === 1 ? "1 stock" : dirty.size ? `${dirty.size} stocks` : "";
  u.textContent = `${[stocks, lens ? "the lens" : "", flash ? "the flash" : ""].filter(Boolean).join(" + ")} unsaved`;
  $("undo").disabled = !(S.undo[id] && S.undo[id].length) && S.committed[id] === JSON.stringify(look);
  $("redo").disabled = !(S.redo[id] && S.redo[id].length);
  $("revert").disabled = !S.saved[id] || same(S.saved[id], look);
  $("savedBtn").disabled = !S.saved[id];
  $("del").disabled = S.order.length <= 1;
  for (const li of $("stocks").children) {
    const dot = li.querySelector(".dot");
    if (dot) dot.hidden = !dirty.has(li.dataset.id);
  }
  for (const fn of showers) fn();
}

// ---------------------------------------------------------------------------------------------------------------------
// Stocks list

/** A stock's swatch: its tone curve from black to white, with the split toning exaggerated (x6) so it shows. */
function chipStyle(look) {
  const f = pchip(look.curve);
  const stop = (v, pct) => {
    const y = Math.min(1, Math.max(0, f(v)));
    const rgb = [0, 1, 2].map((c) => {
      const tint = (1 - y) * (1 - y) * look.shadow_tint[c] + y * y * look.highlight_tint[c];
      return Math.round(Math.min(1, Math.max(0, y + tint * 6)) * 255);
    });
    return `rgb(${rgb.join(",")}) ${pct}%`;
  };
  return `linear-gradient(135deg, ${stop(0.02, 0)}, ${stop(0.5, 50)}, ${stop(0.98, 100)})`;
}

function renderStocks() {
  const ul = $("stocks");
  ul.replaceChildren();
  for (const id of S.order) {
    const look = S.work[id];
    const li = el("li");
    li.dataset.id = id;
    if (id === S.cur) li.classList.add("on");
    const chip = el("span", "chip");
    chip.style.background = chipStyle(look);
    const names = el("div", "names");
    names.append(el("div", "t", look.title || id), el("div", "i", `${id} · ${look.mono ? "B&W" : "colour"}`));
    const dot = el("span", "dot");
    dot.title = "unsaved";
    li.append(chip, names, dot);
    li.onclick = () => selectLook(id);
    ul.append(li);
  }
  refreshMeta();
}

function selectLook(id) {
  commit();
  S.cur = id;
  if (S.committed[id] === undefined) S.committed[id] = JSON.stringify(S.work[id]);
  if (S.exact) hideExact();
  buildPanel();
  renderStocks();
  render();
}

// A stock from scratch ("New"): every step off or neutral, so it prints the plain positive (the lens' edge blur and a
// flash's dust aside: they belong to the lens and the flash, not to a stock). "No look" (none) is not this: it is the
// developer's fallback for unknown looks, with softness and grain.
const VANILLA_LOOK = {
  mono: false, curve: [[0, 0], [1, 1]], wb: [1, 1, 1], sat: 1,
  hsl_hue: [0, 0, 0, 0, 0, 0, 0, 0], hsl_sat: [1, 1, 1, 1, 1, 1, 1, 1], hsl_lum: [0, 0, 0, 0, 0, 0, 0, 0],
  shadow_tint: [0, 0, 0], highlight_tint: [0, 0, 0], halation: 0, soft: 0, clarity: 0, clarity_radius: 25,
  diffusion: 0, diffusion_radius: 20, diffusion_threshold: 0.3, vignette: 0, vignette_radius: 0.5,
  vignette_smoothness: 0.5, grain: 0, grain_size: 0.75, chroma_grain: 0, grain_floor: 0.3, grain_center: 0.5,
  grain_width: 0.5,
};

/** Asks for a new stock's id (suggestion first); the id, or null after a cancel, a refused id or a stock change. */
async function askNewId(text, suggestion, ok) {
  const from = S.cur;
  const answer = await ask(text, { input: suggestion, ok });
  if (answer === null || S.cur !== from) return null;
  const id = answer.trim();
  if (!LOOK_ID.test(id)) {
    status(`"${id}" won't do: a-z, 0-9 and _, starting with a letter, up to 32.`, true);
    return null;
  }
  if (S.work[id]) {
    status(`There is a stock "${id}" already.`, true);
    return null;
  }
  return id;
}

async function newStock() {
  commit();
  const from = S.cur;
  let suggestion = "stock_1";
  for (let i = 2; S.work[suggestion]; i++) suggestion = `stock_${i}`;
  const id = await askNewId("Id of the new stock, which starts from scratch: every setting off or neutral "
    + "(a-z, 0-9 and _; a film roll in the game names it):", suggestion, "Create");
  if (!id) return;
  S.work[id] = clone(VANILLA_LOOK);
  S.order.splice(S.order.indexOf(from) + 1, 0, id);
  selectLook(id);
  status(`New stock "${id}" from scratch: the plain positive, every step off. Name it above; `
    + "Save writes it to looks.json.");
}

async function duplicate() {
  commit();
  const base = S.cur;
  let suggestion = `${base}_2`;
  for (let i = 2; S.work[suggestion]; i++) suggestion = `${base}_${i}`;
  const id = await askNewId("Id of the new stock (a-z, 0-9 and _; a film roll in the game names it):", suggestion,
    "Duplicate");
  if (!id) return;
  const look = clone(S.work[base]);
  look.title = `${look.title || base} (copy)`;
  S.work[id] = look;
  S.order.splice(S.order.indexOf(base) + 1, 0, id);
  selectLook(id);
  status(`New stock "${id}" from "${base}". Save writes it to looks.json.`);
}

async function deleteStock() {
  const id = S.cur;
  if (S.order.length <= 1) return;
  const warn = PROTECTED.has(id)
    ? `"${id}" is a look the game's film rolls use: without it their photos fall back to the default look.\n\nDelete it anyway?`
    : `Delete the stock "${id}"? It goes from looks.json on Save.`;
  if (!(await ask(warn, { ok: "Delete", danger: true })) || S.cur !== id || !S.work[id]) return;
  const at = S.order.indexOf(id);
  S.order.splice(at, 1);
  delete S.work[id];
  selectLook(S.order[Math.max(0, at - 1)]);
}

// ---------------------------------------------------------------------------------------------------------------------
// Parameter panel

const GROUPS = [
  { title: "Stock", build: buildIdentity },
  { title: "Tone curve", build: buildCurve },
  {
    title: "White balance",
    note: "In linear light, before everything else but the optics.",
    rows: [["wb", 0, "Red", 0.8, 1.2, 0.005], ["wb", 1, "Green", 0.8, 1.2, 0.005], ["wb", 2, "Blue", 0.8, 1.2, 0.005]],
  },
  {
    title: "Colour",
    when: (l) => !l.mono,
    build: buildColour,
    note: "Each colour's hue shift (degrees), saturation (× its colourfulness, 1 = unchanged) and luminance (stops of "
      + "light; greys stay as they are), in OKLab after the white balance. Between two colours a hue gets a blend of "
      + "both settings, so each fades out at its neighbours. Saturation above the tabs is the overall one, after the mixer.",
  },
  {
    title: "B&W filter",
    when: (l) => l.mono,
    build: buildMonoPresets,
    note: "How much each colour counts in the grey. More red = darker skies, like an orange or red filter.",
    rows: [["mono_mix", 0, "Red", 0, 1, 0.01], ["mono_mix", 1, "Green", 0, 1, 0.01], ["mono_mix", 2, "Blue", 0, 1, 0.01]],
  },
  {
    title: "Split toning",
    note: "Added to the shadows (fading out towards white) and to the highlights (fading out towards black).",
    rows: [
      ["shadow_tint", 0, "Shadows: red", -0.05, 0.05, 0.001],
      ["shadow_tint", 1, "Shadows: green", -0.05, 0.05, 0.001],
      ["shadow_tint", 2, "Shadows: blue", -0.05, 0.05, 0.001],
      ["highlight_tint", 0, "Highlights: red", -0.05, 0.05, 0.001],
      ["highlight_tint", 1, "Highlights: green", -0.05, 0.05, 0.001],
      ["highlight_tint", 2, "Highlights: blue", -0.05, 0.05, 0.001],
    ],
  },
  {
    title: "Optics",
    note: "Softness: blur in pixels at 1500 px wide. Halation: the red-orange glow around bright highlights.",
    rows: [["soft", null, "Softness", 0, 2, 0.05], ["halation", null, "Halation", 0, 0.6, 0.01]],
  },
  {
    title: "Clarity",
    note: "Local contrast in the midtones, like Lightroom's Clarity: + brings out texture and shape, − melts it into a "
      + "soft glow. Edge-aware, so a strong edge (a roof against the sky) gets no halo. Radius: the size of the detail "
      + "it works on, in pixels at 1500 px wide. On the light before the vignette; nothing changes at black or white.",
    rows: [["clarity", null, "Amount", -1, 1, 0.01], ["clarity_radius", null, "Radius", 5, 80, 1]],
  },
  {
    title: "Diffusion filter",
    note: "A soft-focus filter (Softar, Pro-Mist) in front of the lens: light brighter than 'Threshold' scatters into a "
      + "wide halo, so bright areas spill into the dark around them and the frame loses contrast. Amount: the share of "
      + "that light scattered. Spread: the halo's blur in pixels at 1500 px wide. Threshold: linear brightness where "
      + "scattering starts (0 = all light, like a white mist filter; 0.2-0.4 = mostly sky and highlights).",
    rows: [
      ["diffusion", null, "Amount", 0, 1, 0.01],
      ["diffusion_radius", null, "Spread", 2, 60, 0.5],
      ["diffusion_threshold", null, "Threshold", 0, 0.9, 0.01],
    ],
  },
  {
    title: "Vignette",
    build: buildVignetteGraph,
    note: "The lens' light falloff towards the corners, applied to the light before the film, so the stock's curve shapes it. "
      + "Intensity: light lost at full falloff. Radius: where it starts, and Smoothness: how far it takes, "
      + "both in half-diagonals from the centre (1 = the corners).",
    rows: [
      ["vignette", null, "Intensity", 0, 1, 0.01],
      ["vignette_radius", null, "Radius", 0, 1.5, 0.01],
      ["vignette_smoothness", null, "Smoothness", 0, 1.5, 0.01],
    ],
  },
  {
    title: "Grain",
    build: buildWeightGraph,
    note: "Full strength at 'Strongest at' brightness, fading over 'Spread' either side down to 'Floor' (a share of the full strength).",
    rows: [
      ["grain", null, "Amount", 0, 0.08, 0.001],
      ["grain_size", null, "Size", 0.3, 2.5, 0.05],
      ["chroma_grain", null, "Colour grain", 0, 1, 0.01, (l) => !l.mono],
      ["grain_center", null, "Strongest at", 0.05, 0.95, 0.01],
      ["grain_width", null, "Spread", 0.1, 1.5, 0.01],
      ["grain_floor", null, "Floor", 0, 1, 0.01],
    ],
  },
];

const openGroups = new Map(GROUPS.map((g) => [g.title, true]));

function buildPanel() {
  const root = $("params");
  root.replaceChildren();
  showers = [];
  curve = null;
  const look = cur();
  if (!look) return;
  buildLensPanel(root);
  buildFlashPanel(root);
  const stockHead = el("div", "lens-head stock-head-row");
  stockHead.append(el("span", "", "Stock"), el("span", "lens-name", S.cur));
  root.append(stockHead);
  for (const g of GROUPS) {
    if (g.when && !g.when(look)) continue;
    const det = el("details");
    det.open = openGroups.get(g.title) !== false;
    det.addEventListener("toggle", () => openGroups.set(g.title, det.open));
    det.append(el("summary", "", g.title));
    const body = el("div", "group");
    if (g.build) g.build(body, look);
    for (const r of g.rows || []) {
      if (r[6] && !r[6](look)) continue;
      body.append(slider(...r));
    }
    if (g.note) body.append(el("div", "sub", g.note));
    det.append(body);
    root.append(det);
  }
  for (const fn of showers) fn();
}

function savedValue(key, idx) {
  const s = S.saved[S.cur];
  if (!s || s[key] === undefined) return undefined;
  return idx === null ? s[key] : s[key][idx];
}

/** A slider for one field of the stock on screen (key, or key[idx] of a vector field). */
function slider(key, idx, label, min, max, step) {
  return makeSlider(label, min, max, step, {
    get: () => {
      const l = cur();
      if (l[key] === undefined) return undefined;
      return idx === null ? l[key] : l[key][idx];
    },
    set: (v) => {
      const l = cur();
      if (idx === null) l[key] = v;
      else l[key][idx] = v;
    },
    saved: () => savedValue(key, idx),
    commit,
  });
}

/** A slider for one field of the shown lens' edge blur (no undo steps: "As saved" and double-click bring it back). */
function lensSlider(field, label, min, max, step) {
  return makeSlider(label, min, max, step, {
    get: () => shownLens()?.edge_blur[field],
    set: (v) => { shownLens().edge_blur[field] = v; },
    saved: () => shownLensSaved()?.edge_blur[field],
    commit: () => {},
  });
}

/** A labelled range + number row. src: get / set the value, saved (its saved value), commit (an undo step). */
function makeSlider(label, min, max, step, src) {
  const row = el("div", "row");
  const lab = el("label", "", label);
  lab.title = "Double-click: back to the saved value";
  const range = el("input");
  range.type = "range";
  range.min = min;
  range.max = max;
  range.step = step;
  const num = el("input");
  num.type = "number";
  num.step = step;
  const digits = decimals(step);
  const show = () => {
    const v = src.get();
    if (v === undefined) return;
    if (document.activeElement !== num) num.value = round(v, Math.max(digits, 4));
    range.value = v;
    lab.classList.toggle("changed", src.saved() !== undefined && src.saved() !== v);
  };
  range.addEventListener("input", () => {
    const v = round(parseFloat(range.value), digits);
    src.set(v);
    num.value = v;
    changed(false);
  });
  range.addEventListener("change", () => src.commit());
  num.addEventListener("change", () => {
    const v = parseFloat(num.value);
    if (Number.isFinite(v)) {
      src.set(v);
      changed(false);
      src.commit();
    }
    show();
  });
  lab.addEventListener("dblclick", () => {
    const v = src.saved();
    if (v === undefined) return;
    src.set(v);
    changed(false);
    src.commit();
  });
  showers.push(show);
  row.append(lab, range, num);
  return row;
}

// ---------------------------------------------------------------------------------------------------------------------
// Lens panel: a lens of lens.json (the sample's), the same for every stock

function buildLensPanel(root) {
  if (!shownLens()) return;
  const box = el("div", "lens-box");
  const head = el("div", "lens-head");
  const name = el("span", "lens-name");
  showers.push(() => {
    name.textContent = `${shownLens().title || S.lensId} · every stock`;
    name.title = `lens.json "${S.lensId}": negatives whose shot info says lens=${S.lensId}`;
  });
  head.append(el("span", "", "Lens"), name);
  box.append(head);
  const det = el("details");
  det.open = openGroups.get("Edge blur") !== false;
  det.addEventListener("toggle", () => openGroups.set("Edge blur", det.open));
  det.append(el("summary", "", "Edge blur"));
  const body = el("div", "group");
  buildEdgeGraph(body);
  body.append(lensSlider("amount", "Amount", 0, 0.1, 0.001));
  body.append(lensSlider("radius", "Radius", 0, 1.5, 0.01));
  body.append(lensSlider("smoothness", "Smoothness", 0, 1.5, 0.01));
  const applies = el("div", "sub lens-applies");
  showers.push(() => {
    const s = S.sample;
    applies.classList.toggle("off", !sampleTakesLens());
    applies.textContent = !s ? ""
      : sampleTakesLens() ? `On this negative: its shot info names the lens (${s.lens}), so the camera left the edges sharp.`
        : s.kind === "positive" ? "Not on this sample: a plain positive, with no shot info."
          : s.lens === NO_LENS ? "Not on this negative: shot with no lens on the camera (lens=none), its lensless blur baked in."
            : s.lens ? `Not on this negative: its lens (${s.lens}) has no profile in lens.json.`
              : "Not on this negative: it was shot before the lens key (2026-12-05), with the game's own edge blur baked in.";
  });
  const chips = el("div", "chips");
  const asSaved = el("button", "", "As saved");
  asSaved.title = "Back to lens.json";
  asSaved.onclick = () => { S.lenses[S.lensId] = clone(shownLensSaved()); changed(false); };
  const none = el("button", "", "Off");
  none.title = "No edge blur (Amount 0)";
  none.onclick = () => { shownLens().edge_blur.amount = 0; changed(false); };
  chips.append(asSaved, none);
  body.append(applies, chips);
  body.append(el("div", "sub", "The lens' soft edges, the same for every stock: each point is smeared along the line "
    + "through the centre (a radial blur). Amount: the smear's length as a share of the distance from the centre, at full "
    + "strength. Radius: where it starts, and Smoothness: how far it takes to reach full strength, both in half-diagonals "
    + "(1 = the corners), so portrait and landscape prints get the same blur, turned."));
  det.append(body);
  box.append(det);
  root.append(box);
}

function buildEdgeGraph(body) {
  const c = el("canvas", "weight-canvas");
  body.append(c);
  const drawGraph = () => {
    if (!shownLens()) return;
    const blur = shownLens().edge_blur;
    const dpr = devicePixelRatio || 1;
    const r = c.getBoundingClientRect();
    if (!r.width) return;
    c.width = Math.round(r.width * dpr);
    c.height = Math.round(r.height * dpr);
    const ctx = c.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const pad = 6;
    const w = r.width - 2 * pad;
    const h = r.height - 2 * pad - 10;
    const X = (v) => pad + v * w;
    // The frame's edges for the sample on screen (3:2 when there is none): the short side's and the long side's
    const fw = engine && engine.w ? engine.w : 3;
    const fh = engine && engine.h ? engine.h : 2;
    const half = Math.hypot(fw, fh) / 2;
    ctx.strokeStyle = "#3a3a3a";
    ctx.setLineDash([3, 3]);
    ctx.lineWidth = 1;
    for (const edge of [Math.min(fw, fh) / 2 / half, Math.max(fw, fh) / 2 / half]) {
      ctx.beginPath(); ctx.moveTo(X(edge), pad); ctx.lineTo(X(edge), pad + h); ctx.stroke();
    }
    ctx.setLineDash([]);
    // The smear in px (of this sample, or a 1500 px wide print) against distance; full height = the corners' at 0.1
    const px = (v) => edgeShare(blur, v) * v * half * (engine && engine.w ? 1 : 1500 / 3);
    const top = 0.1 * half * (engine && engine.w ? 1 : 1500 / 3);
    ctx.strokeStyle = blur.amount > 0 ? "#f4db50" : "#555";
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (let i = 0; i <= 100; i++) {
      const y = pad + (1 - Math.min(1, px(i / 100) / top)) * h;
      if (i === 0) ctx.moveTo(X(i / 100), y); else ctx.lineTo(X(i / 100), y);
    }
    ctx.stroke();
    ctx.fillStyle = "#8a8a8a";
    ctx.font = "10px system-ui";
    const size = engine && engine.w ? `this ${fw}×${fh} print` : "a 1500 px print";
    ctx.fillText(`corners smeared over ${Math.round(px(1))} px on ${size}`, pad + 4, pad + h + 10);
    ctx.fillText("centre", pad + 2, pad + 10);
    ctx.textAlign = "right";
    ctx.fillText("corner", pad + w - 2, pad + 10);
    ctx.textAlign = "left";
  };
  showers.push(drawGraph);
  new ResizeObserver(drawGraph).observe(c);
}

// ---------------------------------------------------------------------------------------------------------------------
// Flash panel: a flash of flash.json (the sample's), the same for every stock

/** A slider for one field of the shown flash's dust (field, or field[idx] of a [min, max] range); no undo steps, like
 *  the lens': "As saved" and double-click bring it back. */
function flashSlider(field, idx, label, min, max, step) {
  const pick = (flash) => {
    const d = flash?.dust;
    if (!d || d[field] === undefined) return undefined;
    return idx === null ? d[field] : d[field][idx];
  };
  return makeSlider(label, min, max, step, {
    get: () => pick(shownFlash()),
    set: (v) => {
      const d = shownFlash().dust;
      if (idx === null) d[field] = v;
      else d[field][idx] = v;
    },
    saved: () => pick(shownFlashSaved()),
    commit: () => {},
  });
}

function buildFlashPanel(root) {
  if (!shownFlash()) return;
  const box = el("div", "lens-box");
  const head = el("div", "lens-head");
  const name = el("span", "lens-name");
  showers.push(() => {
    name.textContent = `${shownFlash().title || S.flashId} · every stock`;
    name.title = `flash.json "${S.flashId}": negatives whose shot info says flash=${S.flashId}`;
  });
  head.append(el("span", "", "Flash"), name);
  box.append(head);
  const det = el("details");
  det.open = openGroups.get("Dust") !== false;
  det.addEventListener("toggle", () => openGroups.set("Dust", det.open));
  det.append(el("summary", "", "Dust"));
  const body = el("div", "group");
  const applies = el("div", "sub lens-applies");
  showers.push(() => {
    const s = S.sample;
    const flashId = sampleDustFlashId();
    const dust = flashId ? dustFor(S.flashes[flashId]) : null;
    const counted = dust ? `: ${dust.particles} particles, ${dust.blobs} of them blobs` : "";
    applies.classList.toggle("off", !flashId);
    applies.textContent = !s ? ""
      : sampleFlashId() ? `On this negative: its shot info names the flash (${s.flash})${counted}.`
        : s.lens === NO_LENS ? "Not on this negative: shot with no lens on the camera (lens=none), which spreads any dust over the whole frame."
          : s.flash ? `Not on this negative: its flash (${s.flash}) has no profile in flash.json.`
            : flashId ? `Tried on this negative, which has no flash key${counted}. Preview and Exact print only.`
              : "Not on this negative: no flash key (shot without the flash, or before 2026-12-07). 'Try' shows the dust anyway.";
  });
  const chips = el("div", "chips");
  const tryIt = el("button", "", "Try on negatives without the key");
  tryIt.title = "Show this flash's dust on negatives whose shot info has no flash key (your older flash shots). "
    + "Preview and Exact print only; nothing is saved.";
  tryIt.onclick = () => { S.flashTry = !S.flashTry; changed(false); };
  showers.push(() => tryIt.classList.toggle("on", S.flashTry));
  const asSaved = el("button", "", "As saved");
  asSaved.title = "Back to flash.json";
  asSaved.onclick = () => { S.flashes[S.flashId] = clone(shownFlashSaved()); changed(false); };
  const none = el("button", "", "Off");
  none.title = "No dust (Particles 0)";
  none.onclick = () => { shownFlash().dust.count = 0; changed(false); };
  chips.append(tryIt, asSaved, none);
  body.append(applies, chips);
  body.append(flashSlider("count", null, "Particles", 0, 150, 1));
  body.append(flashSlider("variation", null, "Variation", 0, 1.5, 0.05));
  body.append(flashSlider("blob_share", null, "Blobs: share", 0, 1, 0.01));
  body.append(flashSlider("blob_size", 0, "Blobs: smallest", 0.002, 0.2, 0.001));
  body.append(flashSlider("blob_size", 1, "Blobs: largest", 0.002, 0.2, 0.001));
  body.append(flashSlider("blob_light", null, "Blobs: light", 0, 0.2, 0.001));
  body.append(flashSlider("blob_edge", null, "Blobs: edge", 0, 1, 0.01));
  body.append(flashSlider("blob_rim", null, "Blobs: rim", 0, 2, 0.05));
  body.append(flashSlider("speck_size", 0, "Specks: smallest", 0.3, 5, 0.05));
  body.append(flashSlider("speck_size", 1, "Specks: largest", 0.3, 5, 0.05));
  body.append(flashSlider("speck_light", null, "Specks: light", 0, 2, 0.01));
  body.append(el("div", "sub", "Dust in the air the flash lit, random but the same for the same negative, added as light "
    + "before the lens and the film (so it shows on dark areas and fades into bright ones). Particles: how many on an "
    + "average frame; Variation: how much that changes from frame to frame. Blobs are out-of-focus particles: share of "
    + "them, radius range as a share of the frame's short side, light at most (linear), edge softness as a share of "
    + "the radius, and how much brighter the rim is. Specks are sharp: size range in px at 1500 px wide, light at most "
    + "(most are faint, a few bright)."));
  det.append(body);
  box.append(det);
  root.append(box);
}

// The colour mixer's tabs: the look field, its slider range and step, and each colour's track at a slider position
// (CSS oklch, whose hue is the mixer's OKLab hue)
const MIXER_TABS = [
  { key: "hsl_hue", label: "Hue", min: -60, max: 60, step: 0.1,
    track: (h) => `linear-gradient(90deg, oklch(0.72 0.13 ${h - 60}), oklch(0.72 0.13 ${h}), oklch(0.72 0.13 ${h + 60}))` },
  { key: "hsl_sat", label: "Saturation", min: 0, max: 2, step: 0.01,
    track: (h) => `linear-gradient(90deg, oklch(0.72 0 ${h}), oklch(0.72 0.1 ${h}), oklch(0.72 0.22 ${h}))` },
  { key: "hsl_lum", label: "Luminance", min: -1.5, max: 1.5, step: 0.01,
    track: (h) => `linear-gradient(90deg, oklch(0.3 0.08 ${h}), oklch(0.62 0.12 ${h}), oklch(0.92 0.06 ${h}))` },
];
let mixerTab = "hsl_hue";

function buildColour(body) {
  body.append(slider("sat", null, "Saturation", 0, 1.6, 0.01));
  const seg = el("div", "type-seg mixer-tabs");
  const rows = el("div", "mixer-rows");
  let mine = []; // the shown tab's slider refreshers, dropped from showers when another tab replaces its rows
  const show = () => {
    const tab = MIXER_TABS.find((t) => t.key === mixerTab);
    for (const b of seg.children) b.classList.toggle("on", b.dataset.key === mixerTab);
    showers = showers.filter((fn) => !mine.includes(fn));
    const before = showers.length;
    rows.replaceChildren();
    HSL_COLOURS.forEach((name, i) => {
      const row = slider(tab.key, i, name, tab.min, tab.max, tab.step);
      const sw = el("span", "swatch");
      sw.style.background = `oklch(0.7 0.15 ${HSL_HUES[i]})`;
      row.querySelector("label").prepend(sw);
      const range = row.querySelector('input[type="range"]');
      range.classList.add("mix");
      range.style.setProperty("--trk", tab.track(HSL_HUES[i]));
      rows.append(row);
    });
    mine = showers.slice(before);
    for (const fn of mine) fn();
  };
  for (const tab of MIXER_TABS) {
    const b = el("button", "", tab.label);
    b.dataset.key = tab.key;
    b.title = `Each colour's ${tab.label.toLowerCase()} (double-click a colour's name: back to its saved value)`;
    b.onclick = () => { mixerTab = tab.key; show(); };
    seg.append(b);
  }
  body.append(seg, rows);
  show();
}

function buildIdentity(body, look) {
  const seg = el("div", "type-seg");
  const colour = el("button", "", "Colour negative");
  const mono = el("button", "", "Black & white");
  colour.classList.toggle("on", !look.mono);
  mono.classList.toggle("on", !!look.mono);
  colour.onclick = () => setMono(false);
  mono.onclick = () => setMono(true);
  seg.append(colour, mono);
  const notes = el("textarea");
  notes.placeholder = "Notes: what this stock is for, what it's modelled on…";
  notes.value = look.notes || "";
  notes.addEventListener("input", () => { cur().notes = notes.value; refreshMeta(); });
  notes.addEventListener("change", () => commit());
  body.append(seg, notes);
  const hint = PROTECTED.has(S.cur)
    ? "The game's film rolls use this look: changes reach every new print once deployed."
    : "A film roll in the game uses this look once its prefab names this id (TS_FilmStockComponent, m_sLook).";
  body.append(el("div", "sub", hint));
}

function setMono(on) {
  const l = cur();
  if (!!l.mono === on) return;
  commit();
  l.mono = on;
  if (on) {
    if (!l.mono_mix) l.mono_mix = [...DEFAULT_MONO_MIX];
    l.chroma_grain = 0; // colour speckle on a B&W print reads as a fault
  }
  buildPanel();
  renderStocks();
  changed(true);
}

function buildMonoPresets(body) {
  const chips = el("div", "chips");
  for (const [name, mix] of MONO_PRESETS) {
    const b = el("button", "", name);
    b.title = mix.join(" / ");
    b.onclick = () => {
      cur().mono_mix = [...mix];
      changed(true);
    };
    chips.append(b);
  }
  body.append(chips);
}

function buildCurve(body, look) {
  const wrap = el("div", "curve-wrap");
  const canvas = el("canvas", "curve-canvas");
  const info = el("div", "curve-info");
  const readout = el("span");
  const point = el("span", "curve-point");
  info.append(point, readout);
  const buttons = el("div", "chips");
  const linear = el("button", "", "Straight");
  linear.onclick = () => { cur().curve = [[0, 0], [1, 1]]; curve.set(cur().curve); changed(true); };
  const saved = el("button", "", "As saved");
  saved.onclick = () => {
    if (!S.saved[S.cur]) return;
    cur().curve = clone(S.saved[S.cur].curve);
    curve.set(cur().curve);
    changed(true);
  };
  buttons.append(linear, saved);
  wrap.append(canvas, info, buttons);
  body.append(wrap);
  body.append(el("div", "sub", "In → out brightness, applied to each channel. Lifted start = faded blacks, lowered end = paper white."));
  curve = new CurveEditor(canvas, readout, point, (points, commitNow) => {
    cur().curve = clone(points);
    changed(commitNow);
  });
  curve.set(look.curve);
  showers.push(() => { if (curve && curve.drag < 0 && !same(curve.points, cur().curve)) curve.set(cur().curve); });
}

function buildWeightGraph(body) {
  const c = el("canvas", "weight-canvas");
  body.append(c);
  const drawGraph = () => {
    const look = cur();
    const dpr = devicePixelRatio || 1;
    const r = c.getBoundingClientRect();
    if (!r.width) return;
    c.width = Math.round(r.width * dpr);
    c.height = Math.round(r.height * dpr);
    const ctx = c.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const pad = 6;
    const w = r.width - 2 * pad;
    const h = r.height - 2 * pad - 10;
    const grad = ctx.createLinearGradient(pad, 0, pad + w, 0);
    grad.addColorStop(0, "#000");
    grad.addColorStop(1, "#fff");
    ctx.fillStyle = grad;
    ctx.fillRect(pad, pad + h + 4, w, 5);
    const amount = look.grain;
    ctx.strokeStyle = amount > 0 ? "#f4db50" : "#555";
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (let i = 0; i <= 100; i++) {
      const L = i / 100;
      const y = pad + (1 - grainWeight(look, L)) * h;
      if (i === 0) ctx.moveTo(pad + L * w, y); else ctx.lineTo(pad + L * w, y);
    }
    ctx.stroke();
    ctx.fillStyle = "#8a8a8a";
    ctx.font = "10px system-ui";
    ctx.fillText(`${(amount * 255).toFixed(1)} levels at full strength`, pad + 4, pad + 10);
  };
  showers.push(drawGraph);
  new ResizeObserver(drawGraph).observe(c);
}

/** The light share at r half-diagonals from the centre (filmlook.vignette_mask). */
function vignetteShare(look, r) {
  const t = Math.min(1, Math.max(0, (r - (look.vignette_radius ?? 0.5)) / Math.max(look.vignette_smoothness ?? 0.5, 1e-4)));
  return 1 - (look.vignette || 0) * t * t * (3 - 2 * t);
}

function buildVignetteGraph(body) {
  const c = el("canvas", "weight-canvas");
  body.append(c);
  const drawGraph = () => {
    const look = cur();
    const dpr = devicePixelRatio || 1;
    const r = c.getBoundingClientRect();
    if (!r.width) return;
    c.width = Math.round(r.width * dpr);
    c.height = Math.round(r.height * dpr);
    const ctx = c.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const pad = 6;
    const w = r.width - 2 * pad;
    const h = r.height - 2 * pad - 10;
    const X = (v) => pad + v * w;
    // The frame's edges for the sample on screen (3:2 when there is none): the short side's and the long side's
    const fw = engine && engine.w ? engine.w : 3;
    const fh = engine && engine.h ? engine.h : 2;
    const half = Math.hypot(fw, fh) / 2;
    ctx.strokeStyle = "#3a3a3a";
    ctx.setLineDash([3, 3]);
    ctx.lineWidth = 1;
    for (const edge of [Math.min(fw, fh) / 2 / half, Math.max(fw, fh) / 2 / half]) {
      ctx.beginPath(); ctx.moveTo(X(edge), pad); ctx.lineTo(X(edge), pad + h); ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.strokeStyle = look.vignette > 0 ? "#f4db50" : "#555";
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (let i = 0; i <= 100; i++) {
      const y = pad + (1 - vignetteShare(look, i / 100)) * h;
      if (i === 0) ctx.moveTo(X(i / 100), y); else ctx.lineTo(X(i / 100), y);
    }
    ctx.stroke();
    ctx.fillStyle = "#8a8a8a";
    ctx.font = "10px system-ui";
    const corner = vignetteShare(look, 1);
    const stops = corner > 0 ? Math.log2(corner) : -Infinity;
    ctx.fillText(`corners get ${Math.round(corner * 100)} % of the light (${stops === 0 ? "0" : stops.toFixed(1)} EV)`, pad + 4, pad + h + 10);
    ctx.fillText("centre", pad + 2, pad + 10);
    ctx.textAlign = "right";
    ctx.fillText("corner", pad + w - 2, pad + 10);
    ctx.textAlign = "left";
  };
  showers.push(drawGraph);
  new ResizeObserver(drawGraph).observe(c);
}

// ---------------------------------------------------------------------------------------------------------------------
// Samples

function sampleLabel(s) {
  const kind = s.kind === "c41" ? "colour" : s.kind === "bw" ? "B&W" : "positive";
  // flash: the shot info's flash id (the camera's flash lit the frame); hold: the film wasn't wound on after it, so
  // the hub prints it together with the frame's next exposure (the builder shows each exposure alone)
  return `${kind}${s.flash ? " + flash" : ""}${s.hold ? " · held" : ""}`;
}

function renderSamples() {
  const ul = $("samples");
  thumbWatch?.disconnect();
  ul.replaceChildren();
  const shown = S.samples.filter((s) => S.filter === "all" || s.kind === S.filter);
  for (const s of shown) {
    const li = el("li");
    li.dataset.id = s.id;
    if (S.sample && S.sample.id === s.id) li.classList.add("on");
    const img = el("img");
    img.loading = "lazy";
    img.alt = "";
    setThumb(img, s);
    const cap = el("div", "cap");
    cap.append(el("span", "", s.name.replace(/^TS_/, "").replace(/\.jpe?g$/i, "")), el("span", "", sampleLabel(s)));
    li.title = `${s.name} · ${s.folder}${s.look ? ` · shot on ${s.look}` : ""}`;
    li.append(img, cap);
    li.onclick = () => selectSample(s);
    ul.append(li);
  }
}

/** Over HTTP a thumbnail is a URL; through the bridge it is fetched when it scrolls into view and kept as a blob URL. */
const thumbs = new Map();
let thumbWatch = null;

function setThumb(img, s) {
  if (!BRIDGE) {
    img.src = `/api/thumb?id=${encodeURIComponent(s.id)}&t=${encodeURIComponent(TOKEN)}`;
    return;
  }
  const key = `${s.id}:${s.mtime}`;
  if (thumbs.has(key)) {
    img.src = thumbs.get(key);
    return;
  }
  img.dataset.thumb = s.id;
  img.dataset.key = key;
  thumbWatch ||= new IntersectionObserver((seen) => {
    for (const e of seen) {
      if (!e.isIntersecting) continue;
      thumbWatch.unobserve(e.target);
      loadThumb(e.target);
    }
  }, { root: $("samples"), rootMargin: "200px" });
  thumbWatch.observe(img);
}

async function loadThumb(img) {
  const { thumb: id, key } = img.dataset;
  try {
    if (!thumbs.has(key)) {
      const blob = await (await api(`/api/thumb?id=${encodeURIComponent(id)}`)).blob();
      thumbs.set(key, URL.createObjectURL(blob));
    }
    img.src = thumbs.get(key);
  } catch {
    // a negative that went away: the list is refreshed on the next focus
  }
}

async function loadSamples() {
  const data = await (await api("/api/samples")).json();
  const dropped = S.samples.filter((s) => s.folder === "Dropped" && !data.samples.some((d) => d.id === s.id));
  S.samples = [...dropped, ...data.samples];
  const found = data.folders.filter((f) => f.exists).map((f) => f.label);
  $("samplesHint").textContent = `${S.samples.length} JPEGs from ${found.join(" + ") || "no folder"} TS_Photos. Drop more anywhere.`;
  renderSamples();
}

async function selectSample(s) {
  S.sample = s;
  if (sampleTakesLens()) S.lensId = sampleLensId(); // the Lens panel shows this negative's lens
  if (sampleFlashId()) S.flashId = sampleFlashId(); // ... and the Flash panel its flash
  for (const li of $("samples").children) li.classList.toggle("on", li.dataset.id === s.id);
  status(`Loading ${s.name}…`);
  try {
    const res = await api(`/api/pixels?id=${encodeURIComponent(s.id)}`);
    const w = Number(res.headers.get("X-Width"));
    const h = Number(res.headers.get("X-Height"));
    const rgb = new Uint8Array(await res.arrayBuffer());
    if (S.sample !== s) return;
    let seed = 0;
    for (const ch of s.id) seed = (Math.imul(seed, 31) + ch.charCodeAt(0)) | 0;
    engine.setImage(rgb, w, h, s.kind, s.baseRgb, seed);
    if (S.exact) hideExact();
    $("frame").hidden = false;
    $("empty").hidden = true;
    layoutFrame();
    draw();
    $("viewInfo").textContent = `${s.name} · ${sampleLabel(s)}${s.look ? `, shot on ${s.look}` : ""}`
      + `${sampleTakesLens() ? " · sharp edges (lens blur added)" : s.lens === NO_LENS ? " · no lens" : ""} · ${w}×${h}`;
    refreshMeta();
    status("");
  } catch (e) {
    status(`Couldn't load ${s.name}: ${e.message}`, true);
  }
}

async function uploadFiles(files) {
  const jpegs = [...files].filter((f) => /\.jpe?g$/i.test(f.name) || f.type === "image/jpeg");
  if (!jpegs.length) return status("Only JPEGs can be added.", true);
  let first = null;
  for (const f of jpegs) {
    try {
      const res = await api(`/api/upload?name=${encodeURIComponent(f.name)}`, { method: "POST", body: f });
      const entry = await res.json();
      S.samples = [entry, ...S.samples.filter((s) => s.id !== entry.id)];
      first ||= entry;
    } catch (e) {
      status(`${f.name}: ${e.message}`, true);
    }
  }
  renderSamples();
  if (first) selectSample(first);
}

// ---------------------------------------------------------------------------------------------------------------------
// Exact print and the accuracy check

async function exactPrint() {
  if (!S.sample || !engine.w) return;
  commit();
  const look = clone(cur());
  const lenses = clone(S.lenses);
  const flashes = clone(S.flashes);
  const tryFlash = S.flashTry ? S.flashId : "";
  status("Rendering with the hub's developer…");
  try {
    const res = await api("/api/render", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: S.sample.id, look, lenses, flashes, try_flash: tryFlash }),
    });
    const ms = res.headers.get("X-Render-Ms");
    const blob = await res.blob();
    if (!same(look, cur()) || !same(lenses, S.lenses) || !same(flashes, S.flashes)
      || tryFlash !== (S.flashTry ? S.flashId : "")) return status("");
    const img = $("exactImg");
    if (img.src) URL.revokeObjectURL(img.src);
    img.src = URL.createObjectURL(blob);
    S.exact = { ms };
    draw();
    status("The exact print, as the hub would develop it (JPEG q92). Any change goes back to the live preview.");
  } catch (e) {
    status(`Exact print failed: ${e.message}`, true);
  }
}

async function checkAccuracy() {
  if (!S.sample || !engine.w) return;
  const look = clone(cur());
  look.grain = 0;
  status("Comparing the preview with the hub's developer, grain off…");
  try {
    const lensId = sampleLensId();
    const flashId = sampleDustFlashId();
    engine.render(look, "look", lensId ? S.lenses[lensId].edge_blur : null, flashId ? dustFor(S.flashes[flashId]) : null);
    const mine = engine.read();
    const res = await api("/api/render", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: S.sample.id, look, lenses: S.lenses, flashes: S.flashes, try_flash: S.flashTry ? S.flashId : "", format: "png",
      }),
    });
    const bmp = await createImageBitmap(await res.blob(), { colorSpaceConversion: "none", premultiplyAlpha: "none" });
    const c = new OffscreenCanvas(bmp.width, bmp.height);
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(bmp, 0, 0);
    const theirs = ctx.getImageData(0, 0, bmp.width, bmp.height).data;
    let sum = 0;
    let max = 0;
    let over2 = 0;
    let n = 0;
    for (let i = 0; i < theirs.length; i += 4) {
      for (let c3 = 0; c3 < 3; c3++) {
        const d = Math.abs(theirs[i + c3] - mine[i + c3]);
        sum += d;
        if (d > max) max = d;
        if (d > 2) over2++;
        n++;
      }
    }
    draw();
    const result = { mean: sum / n, max, over2: over2 / n };
    window.lastAccuracy = result;
    status(`Preview vs the hub's developer, grain off: off by ${result.mean.toFixed(3)} levels on average, ${max} at most, `
      + `${(result.over2 * 100).toFixed(3)} % of values by more than 2.`, result.mean > 1);
  } catch (e) {
    draw();
    status(`Check failed: ${e.message}`, true);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Wiring

function hold(mode) {
  if (S.hold === mode) return;
  if (mode === "saved" && !S.saved[S.cur]) return;
  S.hold = mode;
  $("before").classList.toggle("held", mode === "before");
  $("savedBtn").classList.toggle("held", mode === "saved");
  draw();
}

function release(mode) {
  if (S.hold !== mode) return;
  S.hold = null;
  $("before").classList.remove("held");
  $("savedBtn").classList.remove("held");
  draw();
}

function holdButton(btn, mode) {
  btn.addEventListener("pointerdown", () => hold(mode));
  for (const ev of ["pointerup", "pointerleave", "pointercancel"]) btn.addEventListener(ev, () => release(mode));
}

function wire() {
  $("save").onclick = save;
  $("undo").onclick = undo;
  $("redo").onclick = redo;
  $("revert").onclick = revert;
  $("new").onclick = newStock;
  $("dup").onclick = duplicate;
  $("del").onclick = deleteStock;
  $("exact").onclick = exactPrint;
  $("parity").onclick = checkAccuracy;
  $("fit").onclick = () => { S.fit = true; layoutFrame(); };
  $("one").onclick = () => { S.fit = false; layoutFrame(); };
  $("filter").onchange = (e) => { S.filter = e.target.value; renderSamples(); };
  holdButton($("before"), "before");
  holdButton($("savedBtn"), "saved");
  const title = $("title");
  title.addEventListener("input", () => {
    cur().title = title.value;
    const li = [...$("stocks").children].find((x) => x.dataset.id === S.cur);
    if (li) li.querySelector(".t").textContent = title.value || S.cur;
    refreshMeta();
  });
  title.addEventListener("change", () => commit());
  new ResizeObserver(layoutFrame).observe($("stage"));

  addEventListener("keydown", (e) => {
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    if (mod && key === "s") {
      e.preventDefault();
      save();
      return;
    }
    const typing = e.target instanceof Element
      && e.target.matches("input[type=text], input[type=number], input:not([type]), textarea, select");
    if (typing) return;
    if (mod && key === "z") {
      e.preventDefault();
      if (e.shiftKey) redo(); else undo();
      return;
    }
    if (mod && key === "y") {
      e.preventDefault();
      redo();
      return;
    }
    if (mod || e.altKey || e.repeat) return;
    if (key === "b") hold("before");
    else if (key === "v") hold("saved");
    else if (key === "e") exactPrint();
    else if (key === "f") { S.fit = !S.fit; layoutFrame(); }
  });
  addEventListener("keyup", (e) => {
    const key = e.key.toLowerCase();
    if (key === "b") release("before");
    if (key === "v") release("saved");
  });
  addEventListener("blur", () => { release("before"); release("saved"); });
  // Back from the game or Workbench: list the photos taken meanwhile (no page reload, so no edits are lost)
  addEventListener("focus", () => { loadSamples().catch((e) => status(`Couldn't list the negatives: ${e.message}`, true)); });

  let dragDepth = 0;
  addEventListener("dragenter", (e) => {
    if (![...(e.dataTransfer?.types || [])].includes("Files")) return;
    dragDepth++;
    $("drop").hidden = false;
  });
  addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) $("drop").hidden = true;
  });
  addEventListener("dragover", (e) => e.preventDefault());
  addEventListener("drop", (e) => {
    e.preventDefault();
    dragDepth = 0;
    $("drop").hidden = true;
    if (e.dataTransfer?.files?.length) uploadFiles(e.dataTransfer.files);
  });
  // In the desktop app a held unload would keep its window from closing, with no question asked.
  if (!BRIDGE) {
    addEventListener("beforeunload", (e) => {
      commit();
      if (!S.leaving && (unsavedIds().size || lensDirty() || flashDirty())) e.preventDefault();
    });
  }
}

async function init() {
  wire();
  try {
    engine = new Engine($("canvas"));
  } catch (e) {
    status(`The live preview can't run here: ${e.message}`, true);
  }
  try {
    const lensData = await (await api("/api/lens")).json();
    S.versions.lens = lensData.version;
    S.lensesSaved = clone(lensData.lenses);
    S.lenses = clone(lensData.lenses);
    S.lensId = Object.keys(S.lenses)[0] || "";
    const flashData = await (await api("/api/flash")).json();
    S.versions.flash = flashData.version;
    S.flashesSaved = clone(flashData.flashes);
    S.flashes = clone(flashData.flashes);
    S.flashId = Object.keys(S.flashes)[0] || "";
    const data = await (await api("/api/looks")).json();
    S.versions.looks = data.version;
    S.saved = withDefaults(clone(data.looks));
    S.work = withDefaults(clone(data.looks));
    S.order = Object.keys(data.looks);
    selectLook(S.order.includes("gold") ? "gold" : S.order[0]);
    await loadSamples();
    const first = S.samples.find((s) => s.kind !== "positive") || S.samples[0];
    if (first && engine) await selectSample(first);
  } catch (e) {
    status(`Couldn't start: ${e.message}`, true);
  }
}

// The desktop app starts once bridge.js has its helper running.
if (BRIDGE) BRIDGE.ready.then(init);
else init();
