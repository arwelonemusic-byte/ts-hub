"use strict";
/*
 * The Film Builder as a desktop app: this page published as a Claude artifact and installed as an app ("Install as
 * app"). There it has no builder.py web server to call, so this file starts `builder.py --stdio` itself (the
 * artifact's desktop capability, "full-access": files and programs on this computer) and hands builder.js a fetch()
 * that goes through that process: one JSON request per line on its stdin, one JSON reply per line on its stdout, bytes
 * as base64 (no temp files). builder.js reads the replies as ordinary Responses, so it runs the same either way.
 *
 * Served by builder.py (python -I builder.py) the page's token is real and this file does nothing.
 * The settings (Python, the develop folder, extra sample folders) stay in this app's localStorage.
 */
(() => {
  if (typeof window !== "undefined" && window.BUILDER_TOKEN && window.BUILDER_TOKEN !== "__BUILDER_TOKEN__") return;

  // ---- the pipe -------------------------------------------------------------------------------------------------

  /** JSON as pure ASCII, so the pipe's text encoding can't garble a stock's notes. */
  const ascii = (s) => s.replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

  function toBase64(bytes) {
    let s = "";
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }

  function fromBase64(b64) {
    if (typeof Uint8Array.fromBase64 === "function") return Uint8Array.fromBase64(b64);
    const s = atob(b64);
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }

  /**
   * builder.py --stdio as a child process of the app. `started` resolves with its ready line; `fetch(path, opts)`
   * answers like window.fetch for builder.js's api(); `onexit(why)` is called if it stops.
   */
  function makePipe(desktop, cfg) {
    const args = ["-I", "-u", cfg.script, "--stdio", ...cfg.samples.flatMap((dir) => ["--samples", dir])];
    const child = desktop.childProcess.spawn(cfg.python, args, { cwd: cfg.cwd });
    const pending = new Map();
    let seq = 0;
    let parts = [];
    let errTail = "";
    let ready;
    let fail;
    const started = new Promise((resolve, reject) => {
      ready = resolve;
      fail = reject;
    });
    started.catch(() => {});

    const pipe = {
      started,
      dead: null,
      onexit: null,
      stderr: () => errTail,
      stop: () => Promise.resolve(child.kill()).catch(() => {}),
      fetch: fetchVia,
    };

    const die = (why) => {
      if (pipe.dead) return;
      pipe.dead = why;
      const error = new Error(why);
      fail(error);
      for (const p of pending.values()) p.reject(error);
      pending.clear();
      pipe.onexit?.(why);
    };

    child.stdout.on("data", (chunk) => {
      let at;
      while ((at = chunk.indexOf("\n")) >= 0) {
        parts.push(chunk.slice(0, at));
        chunk = chunk.slice(at + 1);
        const line = parts.join("");
        parts = [];
        if (line.trim()) receive(line);
      }
      if (chunk) parts.push(chunk);
    });
    child.stderr.on("data", (text) => (errTail = (errTail + text).slice(-4000)));
    child.on("error", (e) => die(`Couldn't start "${cfg.python}": ${e.message}`));
    child.on("exit", (code) => die(`The developer stopped (exit code ${code}).${errTail ? `\n\n${errTail.trim()}` : ""}`));

    function receive(line) {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.ready) return ready(msg);
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      p.resolve(msg);
    }

    async function request(req) {
      if (pipe.dead) throw new Error(pipe.dead);
      const id = ++seq;
      const reply = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
      await child.stdin.write(`${ascii(JSON.stringify({ id, ...req }))}\n`);
      return reply;
    }

    async function fetchVia(path, opts = {}) {
      const req = { method: (opts.method || "GET").toUpperCase(), path };
      if (typeof Blob !== "undefined" && opts.body instanceof Blob) {
        req.b64 = toBase64(new Uint8Array(await opts.body.arrayBuffer()));
      } else if (opts.body != null) {
        req.body = String(opts.body);
      }
      const r = await request(req);
      const body = r.b64 !== undefined ? fromBase64(r.b64) : (r.text ?? "");
      return new Response(body, {
        status: r.status,
        headers: { "Content-Type": r.type || "application/octet-stream", ...(r.headers || {}) },
      });
    }

    return pipe;
  }

  // A test (Node) takes the pipe alone.
  if (typeof document === "undefined") {
    globalThis.FilmBuilderPipe = makePipe;
    return;
  }

  // ---- settings -------------------------------------------------------------------------------------------------

  const SETTINGS_KEY = "koket-film-builder.settings";
  const DEFAULTS = {
    python: "python",
    develop: "D:\\VSCode_dev\\arma-reforger\\ts-hub\\web\\tools\\develop",
    samples: "D:\\VSCode_dev\\arma-reforger\\ts-props-toys\\camera\\edge_blur_test",
  };

  function loadSettings() {
    try {
      return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}") };
    } catch {
      return { ...DEFAULTS };
    }
  }

  function saveSettings(s) {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
    } catch {
      // no storage: the settings last until the window closes
    }
  }

  function pipeConfig(s) {
    const dir = s.develop.trim().replace(/[\\/]+$/, "");
    const sep = dir.includes("\\") ? "\\" : "/";
    return {
      python: s.python.trim() || "python",
      cwd: dir,
      script: `${dir}${sep}builder.py`,
      samples: s.samples.split(/\r?\n/).map((l) => l.trim()).filter(Boolean),
    };
  }

  // ---- the start screen -----------------------------------------------------------------------------------------

  let release;
  let pipe = null;
  const ready = new Promise((resolve) => (release = resolve));
  window.FILM_BUILDER_BRIDGE = {
    ready,
    fetch: (path, opts) => (pipe ? pipe.fetch(path, opts) : Promise.reject(new Error("the developer isn't running"))),
  };

  const gate = document.createElement("div");
  gate.className = "app-gate";
  document.body.append(gate);

  function el(tag, text, cls) {
    const e = document.createElement(tag);
    if (text !== undefined) e.textContent = text;
    if (cls) e.className = cls;
    return e;
  }

  function button(text, cls, onclick) {
    const b = el("button", text, cls);
    b.type = "button";
    b.onclick = onclick;
    return b;
  }

  /** The start screen with a heading, lines of text and a row of buttons. */
  function screen(lines, buttons = [], extra = []) {
    const card = el("div", undefined, "app-card");
    card.append(el("h1", "KOKET Film Builder"));
    for (const line of lines) card.append(typeof line === "string" ? el("p", line) : line);
    card.append(...extra);
    if (buttons.length) {
      const row = el("div", undefined, "row-btns");
      row.append(...buttons);
      card.append(row);
    }
    gate.replaceChildren(card);
    gate.hidden = false;
    buttons[0]?.focus();
  }

  async function offerInstall(desktop) {
    const state = await Promise.resolve(desktop?.install?.state?.()).catch(() => "unavailable");
    const why = "It works as a desktop app: it reads your negatives and the hub's looks.json, and runs the hub's "
      + "developer (Python) on this computer.";
    if (state === "available") {
      screen([why], [button("Install as app", "primary", async () => {
        const r = await desktop.install.request().catch(() => "failed");
        if (r === "installed") offerInstall(desktop);
      })]);
    } else if (state === "installed" && desktop.install.open) {
      screen([why, "It's installed on this computer."], [button("Open the app", "primary", () => desktop.install.open())]);
    } else {
      screen([why, "Install it from the Claude desktop app (the artifact's menu, Install as app), then open it from your apps."]);
    }
  }

  async function askAccess(desktop, state) {
    const lines = [
      "To work it needs to use files and run programs on this computer: it reads your negatives (TS_Photos) and the "
        + "hub's looks.json, writes looks.json, lens.json and flash.json when you save, and runs the hub's developer "
        + "(builder.py, Python) for thumbnails and the exact print.",
    ];
    if (state === "denied") {
      lines.push("Access was turned off for this app.");
      return screen(lines, [button("Permissions…", "primary", async () => {
        await desktop.permissions.manage().catch(() => {});
        boot();
      })]);
    }
    if (state === "unavailable") {
      lines.push("The app can't be given that access right now: it may still be signing in, or another organization is "
        + "selected in the Claude desktop app (only an artifact of your own organization can have it).");
      return screen(lines, [button("Try again", "primary", boot)]);
    }
    screen(lines, [button("Allow access", "primary", async () => {
      const r = await desktop.permissions.request(["full-access"]).catch(() => ({}));
      if (r["full-access"] === "granted") connect(desktop);
      else askAccess(desktop, r["full-access"] || "denied");
    })]);
  }

  function setupForm(s) {
    const field = (label, value, multi) => {
      const wrap = el("label", label);
      const input = el(multi ? "textarea" : "input");
      if (!multi) input.type = "text";
      input.value = value;
      input.spellcheck = false;
      wrap.append(input);
      return { wrap, input };
    };
    const python = field("Python (with numpy, pillow, opencv-python-headless and scipy)", s.python);
    const develop = field("The hub's develop folder (ts-hub\\web\\tools\\develop: builder.py, looks.json…)", s.develop);
    const samples = field("More folders of negatives, one per line (the game's and Workbench's TS_Photos are always read)",
      s.samples, true);
    return {
      fields: [python.wrap, develop.wrap, samples.wrap],
      read: () => ({ python: python.input.value.trim(), develop: develop.input.value.trim(), samples: samples.input.value }),
    };
  }

  function showSetup(desktop, problem) {
    const form = setupForm(loadSettings());
    const lines = problem ? [el("p", problem, "err")] : [];
    screen(lines, [
      button("Start", "primary", () => {
        saveSettings(form.read());
        connect(desktop);
      }),
      button("Defaults", "", () => {
        saveSettings({ ...DEFAULTS });
        showSetup(desktop, problem);
      }),
    ], form.fields);
  }

  /** The settings, from the header once it runs: a new developer means a fresh page. */
  function showSettings() {
    const form = setupForm(loadSettings());
    screen(["Saving restarts the Film Builder: edits you haven't saved are lost."], [
      button("Save and restart", "primary", () => {
        saveSettings(form.read());
        location.reload();
      }),
      button("Cancel", "", () => (gate.hidden = true)),
    ], form.fields);
  }

  let connecting = false;

  async function connect(desktop) {
    if (connecting || pipe) return;
    connecting = true;
    screen(["Starting the hub's developer…"]);
    const p = makePipe(desktop, pipeConfig(loadSettings()));
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error("The developer didn't answer within 60 s.")), 60_000));
    try {
      await Promise.race([p.started, timeout]);
    } catch (e) {
      p.stop();
      const tail = p.stderr().trim();
      return showSetup(desktop, `${e.message}${tail && !e.message.includes(tail) ? `\n\n${tail}` : ""}`);
    } finally {
      connecting = false;
    }
    pipe = p;
    p.onexit = (why) => screen([el("p", why, "err"), "Edits you haven't saved are lost when it restarts."],
      [button("Restart", "primary", () => location.reload())]);
    gate.hidden = true;
    const actions = document.querySelector(".actions");
    if (actions && !document.getElementById("appSetup")) {
      const b = button("Setup", "", showSettings);
      b.id = "appSetup";
      b.title = "Python, the develop folder and more folders of negatives";
      actions.prepend(b);
    }
    release();
  }

  /** The app's icon: a strip of KOKET-yellow film across a dark tile. */
  function drawIcon() {
    const c = document.createElement("canvas");
    c.width = c.height = 256;
    const g = c.getContext("2d");
    const round = (x, y, w, h, r) => {
      g.beginPath();
      g.roundRect(x, y, w, h, r);
      g.fill();
    };
    g.fillStyle = "#121212";
    round(8, 8, 240, 240, 52);
    g.fillStyle = "#f4db50";
    round(8, 72, 240, 112, 6);
    g.fillStyle = "#121212";
    for (let x = 22; x < 240; x += 36) {
      round(x, 82, 20, 16, 4);
      round(x, 158, 20, 16, 4);
    }
    g.fillStyle = "#1a1700";
    g.font = "700 48px system-ui, 'Segoe UI', sans-serif";
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText("KOKET", 128, 129);
    return c.toDataURL("image/png");
  }

  async function boot() {
    screen(["Starting…"]);
    const desktop = typeof claude !== "undefined" ? await claude.use("desktop").catch(() => null) : null;
    if (!desktop?.fs) return offerInstall(desktop);
    desktop.app.dock.setIcon(drawIcon()).catch(() => {});
    const want = { backgroundColor: "#121212", minWidth: 980, minHeight: 620 };
    desktop.window.getOptions()
      .then(({ applied }) => (Object.entries(want).some(([k, v]) => applied?.[k] !== v) ? desktop.window.setOptions(want) : null))
      .catch(() => {});
    const state = await desktop.permissions.state("full-access").catch(() => "unavailable");
    if (state === "granted") connect(desktop);
    else askAccess(desktop, state);
  }

  boot();
})();
