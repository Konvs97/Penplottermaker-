/*
 * Pen Plotter Maker - image -> pen-plotter G-code for a Bambu Lab A1
 * with a rubber-band pen holder (same routine as the NYC marathon plot).
 *
 * Pipeline: darkness map -> paths (outlines and/or hatching) -> path order -> G-code.
 * All path coordinates are millimetres in "image space": x to the right, y down,
 * (0,0) = top-left corner of the picture. They are mapped to the machine only
 * when the G-code is written: the picture's bottom-right corner sits on the dot.
 *
 * Works in the browser (window.PenPlotter) and in Node (module.exports).
 */
(function (root) {
  'use strict';

  // ------------------------------------------------------------------ settings
  const MACHINE = {
    dotX: 190.0,        // nozzle position of the alignment dot (bottom-right corner of the drawing)
    dotY: 37.0,
    minX: 5.0,          // safe limits, taken from the area the marathon plot used
    maxY: 260.0,
    penDownZ: 0.0,      // G92 Z0 makes "pen just touching the paper" = Z0
    penUpZ: 4.0,
    zFeed: 1800,
    drawFeed: 3000,
    travelFeed: 12000,
    setupWaitS: 75      // the timed window to lower the pen holder and line up the paper
  };

  // ---------------------------------------------------------- image helpers
  /**
   * Turn RGBA pixels into a darkness map (0 = white/paper, 1 = black ink).
   * Transparent pixels count as paper.
   */
  function darknessFromRGBA(data, w, h, opts) {
    const o = Object.assign({ invert: false, darkness: 0 }, opts);
    const d = new Float32Array(w * h);
    // darkness slider -1..+1 -> gamma 2.5..0.4 (darker -> more ink)
    const gamma = Math.pow(2.5, -o.darkness);
    for (let i = 0; i < w * h; i++) {
      const a = data[i * 4 + 3] / 255;
      const lum = (0.2126 * data[i * 4] + 0.7152 * data[i * 4 + 1] + 0.0722 * data[i * 4 + 2]) / 255;
      let v = (1 - lum) * a;               // transparent -> 0
      if (o.invert) v = a * lum;
      d[i] = Math.pow(Math.min(1, Math.max(0, v)), gamma);
    }
    return d;
  }

  /** Separable box blur, radius r (pixels). */
  function blur(src, w, h, r) {
    if (r <= 0) return src;
    const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
    const n = 2 * r + 1;
    for (let y = 0; y < h; y++) {
      let s = 0;
      for (let k = -r; k <= r; k++) s += src[y * w + Math.min(w - 1, Math.max(0, k))];
      for (let x = 0; x < w; x++) {
        tmp[y * w + x] = s / n;
        s += src[y * w + Math.min(w - 1, x + r + 1)] - src[y * w + Math.max(0, x - r)];
      }
    }
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let k = -r; k <= r; k++) s += tmp[Math.min(h - 1, Math.max(0, k)) * w + x];
      for (let y = 0; y < h; y++) {
        out[y * w + x] = s / n;
        s += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x];
      }
    }
    return out;
  }

  // ------------------------------------------------------- outline tracing
  /**
   * Marching squares on the darkness map at level `thr`.
   * Returns polylines in pixel units (pixel centres at integer coordinates).
   */
  function traceContours(dk, w, h, thr) {
    // padded grid (1px white border) so every contour closes
    const W = w + 2, H = h + 2;
    const g = new Float32Array(W * H);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) g[(y + 1) * W + x + 1] = dk[y * w + x];
    const val = (x, y) => g[y * W + x];
    const inside = (x, y) => (val(x, y) >= thr ? 1 : 0);

    // edge ids: horizontal edge (x,y)-(x+1,y) = 2*(y*W+x); vertical (x,y)-(x,y+1) = 2*(y*W+x)+1
    const Hid = (x, y) => 2 * (y * W + x);
    const Vid = (x, y) => 2 * (y * W + x) + 1;
    const segA = [], segB = [];
    const adj = new Int32Array(2 * W * H * 2).fill(-1); // two slots per edge point

    function link(e, s) {
      if (adj[2 * e] < 0) adj[2 * e] = s; else adj[2 * e + 1] = s;
    }
    function add(a, b) {
      const s = segA.length;
      segA.push(a); segB.push(b);
      link(a, s); link(b, s);
    }

    for (let y = 0; y < H - 1; y++) {
      for (let x = 0; x < W - 1; x++) {
        const c = inside(x, y) * 8 + inside(x + 1, y) * 4 + inside(x + 1, y + 1) * 2 + inside(x, y + 1);
        if (c === 0 || c === 15) continue;
        const T = Hid(x, y), B = Hid(x, y + 1), L = Vid(x, y), R = Vid(x + 1, y);
        switch (c) {
          case 1: case 14: add(L, B); break;
          case 2: case 13: add(B, R); break;
          case 3: case 12: add(L, R); break;
          case 4: case 11: add(T, R); break;
          case 6: case 9: add(T, B); break;
          case 7: case 8: add(L, T); break;
          case 5: {
            const centre = (val(x, y) + val(x + 1, y) + val(x, y + 1) + val(x + 1, y + 1)) / 4;
            if (centre >= thr) { add(L, B); add(T, R); } else { add(L, T); add(B, R); }
            break;
          }
          case 10: {
            const centre = (val(x, y) + val(x + 1, y) + val(x, y + 1) + val(x + 1, y + 1)) / 4;
            if (centre >= thr) { add(L, T); add(B, R); } else { add(L, B); add(T, R); }
            break;
          }
        }
      }
    }

    // position of an edge point, interpolated to the threshold crossing
    function pos(e) {
      const v = e & 1, k = e >> 1, x = k % W, y = (k - x) / W;
      const a = val(x, y), b = v ? val(x, y + 1) : val(x + 1, y);
      let t = b !== a ? (thr - a) / (b - a) : 0.5;
      t = Math.min(1, Math.max(0, t));
      return v ? [x - 1, y + t - 1] : [x + t - 1, y - 1];
    }

    const used = new Uint8Array(segA.length);
    const lines = [];
    for (let s0 = 0; s0 < segA.length; s0++) {
      if (used[s0]) continue;
      used[s0] = 1;
      // walk forward from segB, then backward from segA
      const fwd = [segA[s0], segB[s0]];
      let e = segB[s0];
      for (;;) {
        let n = adj[2 * e]; if (n < 0 || used[n]) n = adj[2 * e + 1];
        if (n < 0 || used[n]) break;
        used[n] = 1;
        e = segA[n] === e ? segB[n] : segA[n];
        fwd.push(e);
      }
      const back = [];
      e = segA[s0];
      for (;;) {
        let n = adj[2 * e]; if (n < 0 || used[n]) n = adj[2 * e + 1];
        if (n < 0 || used[n]) break;
        used[n] = 1;
        e = segA[n] === e ? segB[n] : segA[n];
        back.push(e);
      }
      const ids = back.reverse().concat(fwd);
      lines.push(ids.map(pos));
    }
    return lines;
  }

  /** Ramer-Douglas-Peucker simplification. */
  function simplify(pts, tol) {
    if (pts.length < 3) return pts;
    const keep = new Uint8Array(pts.length);
    keep[0] = keep[pts.length - 1] = 1;
    const stack = [[0, pts.length - 1]];
    const t2 = tol * tol;
    while (stack.length) {
      const [i0, i1] = stack.pop();
      const [ax, ay] = pts[i0], [bx, by] = pts[i1];
      const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
      let best = -1, bd = t2;
      for (let i = i0 + 1; i < i1; i++) {
        const [px, py] = pts[i];
        let d;
        if (L2 === 0) d = (px - ax) ** 2 + (py - ay) ** 2;
        else {
          const c = (px - ax) * dy - (py - ay) * dx;
          d = (c * c) / L2;
        }
        if (d > bd) { bd = d; best = i; }
      }
      if (best >= 0) { keep[best] = 1; stack.push([i0, best], [best, i1]); }
    }
    return pts.filter((_, i) => keep[i]);
  }

  function pathLength(p) {
    let L = 0;
    for (let i = 1; i < p.length; i++) L += Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]);
    return L;
  }

  // ---------------------------------------------------------------- hatching
  /**
   * Hatch lines over dark areas. Darker tones get more layers (cross-hatching).
   * Returns polylines in mm.
   */
  function hatch(dk, w, h, mmPerPx, spacing, minLen) {
    const Wmm = w * mmPerPx, Hmm = h * mmPerPx;
    const layers = [
      { angle: 45, thr: 0.18 },
      { angle: -45, thr: 0.42 },
      { angle: 0, thr: 0.66 },
      { angle: 90, thr: 0.86 }
    ];
    const step = Math.min(mmPerPx * 0.5, spacing / 3);
    const at = (xm, ym) => {
      const x = Math.floor(xm / mmPerPx), y = Math.floor(ym / mmPerPx);
      if (x < 0 || y < 0 || x >= w || y >= h) return 0;
      return dk[y * w + x];
    };
    const out = [];
    for (const L of layers) {
      const a = (L.angle * Math.PI) / 180;
      const ux = Math.cos(a), uy = Math.sin(a), nx = -uy, ny = ux;
      const corners = [[0, 0], [Wmm, 0], [0, Hmm], [Wmm, Hmm]];
      const np = corners.map(([x, y]) => x * nx + y * ny);
      const up = corners.map(([x, y]) => x * ux + y * uy);
      const n0 = Math.min(...np), n1 = Math.max(...np);
      const t0 = Math.min(...up), t1 = Math.max(...up);
      let row = 0;
      for (let o = n0 + spacing / 2; o < n1; o += spacing, row++) {
        const runs = [];
        let start = null, last = null;
        for (let t = t0; t <= t1 + step; t += step) {
          const x = o * nx + t * ux, y = o * ny + t * uy;
          const on = at(x, y) >= L.thr;
          if (on) { if (!start) start = [x, y]; last = [x, y]; }
          else if (start) { runs.push([start, last]); start = null; }
        }
        if (start) runs.push([start, last]);
        const good = runs.filter(r => Math.hypot(r[1][0] - r[0][0], r[1][1] - r[0][1]) >= minLen);
        if (row % 2) { good.reverse(); good.forEach(r => r.reverse()); }
        out.push(...good);
      }
    }
    return out;
  }

  // ------------------------------------------------------------- path order
  /**
   * Greedy nearest-neighbour ordering (paths may be reversed), using a grid so
   * tens of thousands of paths stay fast. Starts next to `start` (the dot).
   */
  function orderPaths(paths, start) {
    const n = paths.length;
    if (!n) return [];
    let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
    for (const p of paths) for (const q of [p[0], p[p.length - 1]]) {
      if (q[0] < minx) minx = q[0]; if (q[0] > maxx) maxx = q[0];
      if (q[1] < miny) miny = q[1]; if (q[1] > maxy) maxy = q[1];
    }
    const span = Math.max(maxx - minx, maxy - miny, 1);
    const cs = Math.max(span / Math.sqrt(n) * 1.5, 0.5);
    const gw = Math.floor((maxx - minx) / cs) + 1, gh = Math.floor((maxy - miny) / cs) + 1;
    const grid = new Map();
    const cellOf = (x, y) => [Math.min(gw - 1, Math.max(0, Math.floor((x - minx) / cs))),
                              Math.min(gh - 1, Math.max(0, Math.floor((y - miny) / cs)))];
    paths.forEach((p, i) => {
      for (const end of [0, 1]) {
        const q = end ? p[p.length - 1] : p[0];
        const [cx, cy] = cellOf(q[0], q[1]);
        const k = cy * gw + cx;
        let b = grid.get(k); if (!b) grid.set(k, b = []);
        b.push(i * 2 + end);
      }
    });
    const used = new Uint8Array(n);
    const out = [];
    let cur = start;
    for (let count = 0; count < n; count++) {
      const [cx, cy] = cellOf(cur[0], cur[1]);
      // distance from cur to outside of its cell's ring 0
      let best = -1, bd = Infinity;
      const maxR = Math.max(gw, gh);
      for (let r = 0; r <= maxR; r++) {
        for (let yy = cy - r; yy <= cy + r; yy++) {
          if (yy < 0 || yy >= gh) continue;
          const edgeRow = yy === cy - r || yy === cy + r;
          for (let xx = cx - r; xx <= cx + r; xx += edgeRow ? 1 : 2 * r || 1) {
            if (xx < 0 || xx >= gw) continue;
            const b = grid.get(yy * gw + xx);
            if (!b) continue;
            let j = 0;
            for (let i = 0; i < b.length; i++) {
              const ref = b[i], pi = ref >> 1;
              if (used[pi]) continue;      // drop used entries as we go
              b[j++] = ref;
              const p = paths[pi], q = (ref & 1) ? p[p.length - 1] : p[0];
              const d = (q[0] - cur[0]) ** 2 + (q[1] - cur[1]) ** 2;
              if (d < bd) { bd = d; best = ref; }
            }
            b.length = j;
          }
        }
        // everything outside ring r is at least r*cs away from cur
        if (best >= 0 && Math.sqrt(bd) <= r * cs) break;
      }
      const pi = best >> 1;
      used[pi] = 1;
      let p = paths[pi];
      if (best & 1) p = p.slice().reverse();
      out.push(p);
      cur = p[p.length - 1];
    }
    return out;
  }

  // ------------------------------------------------------------ whole pipeline
  /**
   * @param {Uint8ClampedArray} rgba  pixels already resized to w x h
   * @param {object} o  { widthMM, mode: 'outline'|'hatch'|'both', invert, darkness (-1..1), spacing (mm) }
   * @returns {{paths:number[][][], widthMM:number, heightMM:number}}
   */
  function imageToPaths(rgba, w, h, o) {
    const mmPerPx = o.widthMM / w;
    const heightMM = h * mmPerPx;
    let dk = darknessFromRGBA(rgba, w, h, o);
    dk = blur(dk, w, h, 1);
    let paths = [];
    const minLen = Math.max(0.6, mmPerPx * 2);
    if (o.mode === 'outline' || o.mode === 'both') {
      const tol = Math.max(0.08, mmPerPx * 0.35) / mmPerPx; // in px
      for (const line of traceContours(dk, w, h, 0.5)) {
        const s = simplify(line, tol).map(([x, y]) => [x * mmPerPx + mmPerPx / 2, y * mmPerPx + mmPerPx / 2]);
        if (s.length >= 2 && pathLength(s) >= minLen) paths.push(s);
      }
    }
    if (o.mode === 'hatch' || o.mode === 'both') {
      paths = paths.concat(hatch(dk, w, h, mmPerPx, o.spacing || 1, minLen));
    }
    // keep everything inside the picture box
    paths = paths.map(p => p.map(([x, y]) => [Math.min(o.widthMM, Math.max(0, x)), Math.min(heightMM, Math.max(0, y))]));
    paths = orderPaths(paths, [o.widthMM, heightMM]);
    return { paths, widthMM: o.widthMM, heightMM };
  }

  // ------------------------------------------------------------- time model
  // Fitted so the marathon file's drawing moves give roughly its 45 min estimate.
  const ACCEL = 500, MOVE_OVERHEAD = 0.045;
  function moveTime(d, feed) {
    if (d <= 0) return 0;
    const v = feed / 60;
    const t = d < (v * v) / ACCEL ? 2 * Math.sqrt(d / ACCEL) : d / v + v / ACCEL;
    return t + MOVE_OVERHEAD;
  }

  // ---------------------------------------------------------------- G-code
  const f2 = v => v.toFixed(2);

  /* START_SOUND and END_BLOCK are copied verbatim from nyc_marathon_A1.gcode */
  const START_SOUND = [
    "G90",
    "G21",
    "M83",
    ";===== Start of Pen-Plotter (from the maker's design guide) =====",
    "M412 S0 ; disable run-out sensor",
    "M983 S0 ; disable extruder monitoring",
    "G392 S0 ; turn off clog detect",
    "M17 ; enable all steppers",
    "M18 E ; disable extruder motor",
    "M140 S20 ; plate 20 C (guide profile)",
    "M104 S30 ; nozzle 30 C (guide profile, effectively off)",
    ";=====start printer sound ===================",
    "M17",
    "M400 S1",
    "M1006 S1",
    "M1006 A0 B10 L100 C37 D10 M60 E37 F10 N60",
    "M1006 A0 B10 L100 C41 D10 M60 E41 F10 N60",
    "M1006 A0 B10 L100 C44 D10 M60 E44 F10 N60",
    "M1006 A0 B10 L100 C0 D10 M60 E0 F10 N60",
    "M1006 A43 B10 L100 C46 D10 M70 E39 F10 N80",
    "M1006 A0 B10 L100 C0 D10 M60 E0 F10 N80",
    "M1006 A0 B10 L100 C43 D10 M60 E39 F10 N80",
    "M1006 A0 B10 L100 C0 D10 M60 E0 F10 N80",
    "M1006 A0 B10 L100 C41 D10 M80 E41 F10 N80",
    "M1006 A0 B10 L100 C44 D10 M80 E44 F10 N80",
    "M1006 A0 B10 L100 C49 D10 M80 E49 F10 N80",
    "M1006 A0 B10 L100 C0 D10 M80 E0 F10 N80",
    "M1006 A44 B10 L100 C48 D10 M60 E39 F10 N80",
    "M1006 A0 B10 L100 C0 D10 M60 E0 F10 N80",
    "M1006 A0 B10 L100 C44 D10 M80 E39 F10 N80",
    "M1006 A0 B10 L100 C0 D10 M60 E0 F10 N80",
    "M1006 A43 B10 L100 C46 D10 M60 E39 F10 N80",
    "M1006 W",
    ";===== avoid end stop =================",
    "G91",
    "G380 S2 Z40 F1200",
    "G380 S3 Z-15 F1200",
    "G90",
    ";===== reset machine status =================",
    "M204 S6000",
    "M630 S0 P0",
    "G91",
    "M17 Z0.3",
    "G90",
    "M17 X0.65 Y1.2 Z0.6",
    "G90",
    "M73.2 R1.0",
    ";===== pen position setup ================================"
  ];
  const END_BLOCK = [
    ";===== end (from the maker's design guide) =====",
    "M400",
    "G91",
    "G1 Z10 F900 ; lift Z",
    "M400",
    "G90",
    "G1 X0 F18000",
    "G1 X-13.0 F3000",
    "M400",
    "G1 Y256 F3600 ; present the drawing",
    "M140 S0",
    "M104 S0",
    ";=====printer finish sound=========",
    "M17",
    "M400 S1",
    "M1006 S1",
    "M1006 A0 B20 L100 C37 D20 M40 E42 F20 N60",
    "M1006 A0 B10 L100 C44 D10 M60 E44 F10 N60",
    "M1006 A0 B10 L100 C46 D10 M80 E46 F10 N80",
    "M1006 A44 B20 L100 C39 D20 M60 E48 F20 N60",
    "M1006 A0 B10 L100 C44 D10 M60 E44 F10 N60",
    "M1006 A0 B10 L100 C0 D10 M60 E0 F10 N60",
    "M1006 A0 B10 L100 C39 D10 M60 E39 F10 N60",
    "M1006 A0 B10 L100 C0 D10 M60 E0 F10 N60",
    "M1006 A0 B10 L100 C44 D10 M60 E44 F10 N60",
    "M1006 A0 B10 L100 C0 D10 M60 E0 F10 N60",
    "M1006 A0 B10 L100 C39 D10 M60 E39 F10 N60",
    "M1006 A0 B10 L100 C0 D10 M60 E0 F10 N60",
    "M1006 A0 B10 L100 C48 D10 M60 E44 F10 N80",
    "M1006 A0 B10 L100 C0 D10 M60 E0 F10 N80",
    "M1006 A44 B20 L100 C49 D20 M80 E41 F20 N80",
    "M1006 A0 B20 L100 C0 D20 M60 E0 F20 N80",
    "M1006 A0 B20 L100 C37 D20 M30 E37 F20 N60",
    "M1006 W",
    "M400",
    "M18 X Y Z",
    "; done - RAISE THE PEN HOLDER before the next job"
  ];

  function fmtTime(s) {
    s = Math.round(s);
    return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m ${s % 60}s`;
  }

  /**
   * Build the full G-code file.
   * @param {number[][][]} paths  polylines in image mm (x right, y down)
   * @param {number} widthMM, heightMM  picture size
   * @param {object} m  machine settings (defaults: MACHINE)
   */
  function toGcode(paths, widthMM, heightMM, m, name) {
    m = Object.assign({}, MACHINE, m);
    const X = x => m.dotX - widthMM + x;
    const Y = y => m.dotY + heightMM - y;
    const joinTol = 0.3;

    // body + timing
    const body = [];
    const times = [];              // cumulative seconds after each body line
    let t = 0, cx = m.dotX, cy = m.dotY, strokes = 0, drawLen = 0;
    const push = (line, dt) => { t += dt || 0; body.push(line); times.push(t); };
    const zt = moveTime(m.penUpZ - m.penDownZ, m.zFeed);
    let penDown = false;
    for (const p of paths) {
      const sx = X(p[0][0]), sy = Y(p[0][1]);
      const gap = Math.hypot(sx - cx, sy - cy);
      if (penDown && gap <= joinTol) {
        if (gap > 0) push(`G1 X${f2(sx)} Y${f2(sy)} F${m.drawFeed}`, moveTime(gap, m.drawFeed));
      } else {
        if (penDown) push(`G1 Z${f2(m.penUpZ)} F${m.zFeed}`, zt);
        push(`G0 X${f2(sx)} Y${f2(sy)} F${m.travelFeed}`, moveTime(gap, m.travelFeed));
        push(`G1 Z${f2(m.penDownZ)} F${m.zFeed}`, zt);
        penDown = true;
        strokes++;
      }
      cx = sx; cy = sy;
      for (let i = 1; i < p.length; i++) {
        const nx = X(p[i][0]), ny = Y(p[i][1]);
        const d = Math.hypot(nx - cx, ny - cy);
        if (d < 0.01) continue;
        push(`G1 X${f2(nx)} Y${f2(ny)} F${m.drawFeed}`, moveTime(d, m.drawFeed));
        drawLen += d;
        cx = nx; cy = ny;
      }
    }
    if (penDown) push(`G1 Z${f2(m.penUpZ)} F${m.zFeed}`, zt);

    const setupTime = 30 + 1 + m.setupWaitS + 1 + 0.3 + 1 + 15 + 5; // homing + beeps + windows
    const total = setupTime + t;
    const totalMin = s => Math.round((total - s) / 60);

    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of paths) for (const [x, y] of p) {
      minX = Math.min(minX, X(x)); maxX = Math.max(maxX, X(x));
      minY = Math.min(minY, Y(y)); maxY = Math.max(maxY, Y(y));
    }
    if (!paths.length) { minX = maxX = m.dotX; minY = maxY = m.dotY; }

    const out = [];
    out.push(
      '; HEADER_BLOCK_START',
      '; generated by Pen Plotter Maker (pen plot, no extrusion)',
      `; model printing time: ${fmtTime(total)}; total estimated time: ${fmtTime(total)}`,
      '; total layer number: 1',
      '; total filament length [mm] : 0.00',
      '; total filament weight [g] : 0.00',
      '; HEADER_BLOCK_END',
      '',
      `; ${name || 'Image'} pen plot - Bambu Lab A1 + rubber-band pen holder`,
      "; start/end routines from the pen-plotter maker's design guide",
      `; nozzle X ${minX.toFixed(1)}..${maxX.toFixed(1)}  Y ${minY.toFixed(1)}..${maxY.toFixed(1)}; dot at nozzle X${m.dotX.toFixed(1)} Y${m.dotY.toFixed(1)}`,
      ...START_SOUND,
      'M1002 gcode_claim_action : 4',
      'G28 ; home all axes - pen holder must be RAISED',
      'M400',
      'G90',
      'G1 Z5.00 F1200 ; head at drawing height',
      'M400',
      `M73 P0 R${totalMin(0)}`,
      `G1 X${f2(m.dotX)} Y${f2(m.dotY)} F3600 ; pen over the dot position`,
      'M400',
      '; >>> SETUP WINDOW (timed, the head stays here; a pause would park it at the chute):',
      ';     LOWER THE PEN HOLDER with the pen loose, slide the paper so the DOT is under the pen,',
      ';     fix the paper with magnets, then let the pen tip just touch the dot and tighten.',
      ';     Beep = start, double beep = 15 s left.',
      'M17', 'M400 S1', 'M1006 S1', 'M1006 A0 B10 L100 C44 D10 M80 E44 F10 N80', 'M1006 W',
      `M400 S${m.setupWaitS} ; waiting ${m.setupWaitS + 15} s in place`,
      'M17', 'M400 S1', 'M1006 S1', 'M1006 A0 B10 L100 C44 D10 M80 E44 F10 N80', 'M1006 W',
      'M400 P300',
      'M17', 'M400 S1', 'M1006 S1', 'M1006 A0 B10 L100 C44 D10 M80 E44 F10 N80', 'M1006 W',
      'M400 S15',
      'G92 Z0 ; this height = pen just touching the paper = Z 0 (no pressing)',
      'M400',
      `G1 Z${f2(m.penUpZ)} F1200 ; lift the pen before moving to the drawing`,
      'M400',
      'M1002 gcode_claim_action : 0',
      ';===== End of Pen-Plotter setup =================',
      `; ---- PEN 1: ${strokes} strokes`
    );
    // body with M73 progress updates every whole percent
    let lastP = 0;
    for (let i = 0; i < body.length; i++) {
      out.push(body[i]);
      const pct = Math.floor(((setupTime + times[i]) / total) * 100);
      if (pct > lastP && pct < 100) {
        lastP = pct;
        out.push(`M73 P${pct} R${totalMin(setupTime + times[i])}`);
      }
    }
    out.push('M73 P100 R0', ...END_BLOCK, '');
    return {
      gcode: out.join('\n'),
      stats: { strokes, drawLen, seconds: total, minX, maxX, minY, maxY, lines: out.length }
    };
  }

  const api = { MACHINE, darknessFromRGBA, blur, traceContours, simplify, hatch, orderPaths, imageToPaths, toGcode, fmtTime };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PenPlotter = api;
})(typeof window !== 'undefined' ? window : globalThis);
