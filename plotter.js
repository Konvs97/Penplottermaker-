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

  // ------------------------------------------------------- single-line strokes
  // Line art (a drawing made of thin lines) should be drawn with ONE pen stroke down the
  // middle of each line. Tracing the edges of a thin line gives two strokes side by side,
  // which a pen turns into a thick, muddy smear. So thin parts are found and drawn as
  // centre lines; only shapes wider than `maxHalf * 2` pixels keep their outline.

  /** Chamfer (3-4) distance from each set pixel to the nearest unset pixel (or the border), in px. */
  function distanceMap(bin, w, h) {
    const d = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) d[i] = bin[i] ? 1e9 : 0;
    const at = (x, y) => (x < 0 || y < 0 || x >= w || y >= h) ? 0 : d[y * w + x];
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!d[i]) continue;
      d[i] = Math.min(d[i], at(x - 1, y) + 3, at(x - 1, y - 1) + 4, at(x, y - 1) + 3, at(x + 1, y - 1) + 4);
    }
    for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
      const i = y * w + x;
      if (!d[i]) continue;
      d[i] = Math.min(d[i], at(x + 1, y) + 3, at(x + 1, y + 1) + 4, at(x, y + 1) + 3, at(x - 1, y + 1) + 4);
    }
    for (let i = 0; i < w * h; i++) d[i] /= 3;
    return d;
  }

  // neighbour order P2..P9 of Zhang-Suen: N, NE, E, SE, S, SW, W, NW
  const NB = [[0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1]];

  /** Zhang-Suen thinning (in place) to a one-pixel-wide, 8-connected skeleton. */
  function thin(img, w, h) {
    const get = (x, y) => (x < 0 || y < 0 || x >= w || y >= h) ? 0 : img[y * w + x];
    let todo = [];
    for (let i = 0; i < w * h; i++) if (img[i]) todo.push(i);
    const p = new Array(8);
    for (let changed = true; changed;) {
      changed = false;
      for (let step = 0; step < 2; step++) {
        const del = [];
        for (const i of todo) {
          const x = i % w, y = (i - x) / w;
          let B = 0;
          for (let k = 0; k < 8; k++) { p[k] = get(x + NB[k][0], y + NB[k][1]); B += p[k]; }
          if (B < 2 || B > 6) continue;
          let A = 0;
          for (let k = 0; k < 8; k++) if (!p[k] && p[(k + 1) % 8]) A++;
          if (A !== 1) continue;
          if (step === 0 ? (p[0] && p[2] && p[4]) || (p[2] && p[4] && p[6])
                         : (p[0] && p[2] && p[6]) || (p[0] && p[4] && p[6])) continue;
          del.push(i);
        }
        if (del.length) changed = true;
        for (const i of del) img[i] = 0;
        todo = todo.filter(i => img[i]);
      }
    }
    // Zhang-Suen leaves little corners and triangles on diagonal lines. Remove every pixel
    // whose set neighbours all touch each other (taking it away cannot split the line), until
    // each pixel of a plain line has exactly two neighbours and only real forks have more.
    const touch = (a, b) => Math.abs(NB[a][0] - NB[b][0]) <= 1 && Math.abs(NB[a][1] - NB[b][1]) <= 1;
    for (let pass = 0, changed = true; changed && pass < 6; pass++) {
      changed = false;
      for (const i of todo) {
        if (!img[i]) continue;
        const x = i % w, y = (i - x) / w;
        const on = [];
        for (let k = 0; k < 8; k++) if (get(x + NB[k][0], y + NB[k][1])) on.push(k);
        if (on.length < 2) continue;                       // keep line ends
        // count groups of neighbours that touch each other
        const grp = on.map((_, j) => j);
        const root = j => (grp[j] === j ? j : (grp[j] = root(grp[j])));
        for (let a = 0; a < on.length; a++) for (let b = a + 1; b < on.length; b++) {
          if (touch(on[a], on[b])) grp[root(a)] = root(b);
        }
        let groups = 0;
        for (let j = 0; j < on.length; j++) if (root(j) === j) groups++;
        if (groups === 1) { img[i] = 0; changed = true; }
      }
      todo = todo.filter(i => img[i]);
    }
    return img;
  }

  /** Follow a one-pixel skeleton into polylines (pixel units), split at junctions. */
  function traceSkeleton(sk, w, h, spurPx) {
    const deg = new Uint8Array(w * h);
    const nbrs = i => {
      const x = i % w, y = (i - x) / w, out = [];
      for (const [dx, dy] of NB) {
        const xx = x + dx, yy = y + dy;
        if (xx >= 0 && yy >= 0 && xx < w && yy < h && sk[yy * w + xx]) out.push(yy * w + xx);
      }
      return out;
    };
    const px = [];
    for (let i = 0; i < w * h; i++) if (sk[i]) { px.push(i); deg[i] = nbrs(i).length; }
    const seen = new Set();
    const key = (a, b) => a < b ? a * 4194304 + b : b * 4194304 + a;   // fits in a double for images up to 4M px
    const walk = (a, b) => {
      const ids = [a, b];
      seen.add(key(a, b));
      let prev = a, cur = b;
      while (deg[cur] === 2) {
        const nx = nbrs(cur).find(n => n !== prev && !seen.has(key(cur, n)));
        if (nx === undefined) break;
        seen.add(key(cur, nx));
        ids.push(nx); prev = cur; cur = nx;
      }
      return ids;
    };
    const lines = [];
    for (const i of px) {
      if (deg[i] === 2) continue;
      if (deg[i] === 0) { lines.push([i, i]); continue; }       // a lone dot
      for (const n of nbrs(i)) if (!seen.has(key(i, n))) lines.push(walk(i, n));
    }
    for (const i of px) {                                         // closed loops (no ends, no junctions)
      if (deg[i] !== 2) continue;
      for (const n of nbrs(i)) if (!seen.has(key(i, n))) lines.push(walk(i, n));
    }
    // short twigs sticking out of a junction are thinning noise, not part of the drawing
    const out = lines.filter(ids => {
      const a = deg[ids[0]], b = deg[ids[ids.length - 1]];
      return !(ids.length <= spurPx && ((a === 1 && b >= 3) || (b === 1 && a >= 3)));
    });
    return out.map(ids => ids.map(i => [i % w, Math.floor(i / w)]));
  }

  /**
   * Gaussian smoothing along the line (sigma in points, about one pixel apart). Takes out the
   * one-pixel zigzag a skeleton has, so straight lines come out straight and curves even.
   * Open lines keep their ends where they are; closed loops wrap around.
   */
  function smoothLine(pts, sigma) {
    const n = pts.length;
    if (n < 3 || sigma <= 0) return pts;
    const closed = n > 3 && pts[0][0] === pts[n - 1][0] && pts[0][1] === pts[n - 1][1];
    const R = Math.ceil(sigma * 2.5), wts = [];
    for (let k = -R; k <= R; k++) wts.push(Math.exp(-(k * k) / (2 * sigma * sigma)));
    const m = closed ? n - 1 : n, out = [];
    for (let i = 0; i < m; i++) {
      // near an open end the window shrinks evenly on both sides, so the end itself stays put
      const r = closed ? R : Math.min(R, i, m - 1 - i);
      let sx = 0, sy = 0, sw = 0;
      for (let k = -r; k <= r; k++) {
        const q = pts[closed ? (((i + k) % m) + m) % m : i + k], wt = wts[k + R];
        sx += q[0] * wt; sy += q[1] * wt; sw += wt;
      }
      out.push([sx / sw, sy / sw]);
    }
    if (closed) out.push(out[0]);
    return out;
  }

  /** Fill paper areas fully enclosed by thin-line pixels that are smaller than maxArea. */
  function fillPinholes(m, bin, w, h, maxArea) {
    const out = m.slice(), seen = new Uint8Array(w * h), stack = [], comp = [];
    for (let s = 0; s < w * h; s++) {
      if (bin[s] || seen[s]) continue;
      comp.length = 0; stack.push(s); seen[s] = 1;
      let enclosed = true;
      while (stack.length) {
        const i = stack.pop(); comp.push(i);
        const x = i % w, y = (i - x) / w;
        if (x === 0 || y === 0 || x === w - 1 || y === h - 1) enclosed = false;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const xx = x + dx, yy = y + dy, j = yy * w + xx;
          if (xx < 0 || yy < 0 || xx >= w || yy >= h || seen[j]) continue;
          if (bin[j]) { if (!m[j]) enclosed = false; continue; }   // touches a wide shape: leave it
          seen[j] = 1; stack.push(j);
        }
        if (comp.length > maxArea && !enclosed) break;
      }
      // drain what is left of a component we stopped early
      while (stack.length) { const i = stack.pop(); const x = i % w, y = (i - x) / w;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { const xx = x + dx, yy = y + dy, j = yy * w + xx;
          if (xx >= 0 && yy >= 0 && xx < w && yy < h && !seen[j] && !bin[j]) { seen[j] = 1; stack.push(j); } } }
      if (enclosed && comp.length <= maxArea) for (const i of comp) out[i] = 1;
    }
    return out;
  }

  /**
   * Narrow strips that join two places of the same big wide shape (the cream between the
   * letters of a logo cut out of a box) belong to that shape: drawn as a centre line they
   * would let the letter holes run into each other. Such strips are given back to the shape.
   * Returns whether any thin pixels are left.
   */
  function keepBridges(thinMask, bin, w, h, maxHalf) {
    const n = w * h, lab = new Int32Array(n).fill(-1), area = [], box = [];
    const stack = [];
    // label the wide shapes
    for (let s = 0; s < n; s++) {
      if (!bin[s] || thinMask[s] || lab[s] >= 0) continue;
      const L = area.length; area.push(0); const b = [w, h, 0, 0]; box.push(b);
      lab[s] = L; stack.push(s);
      while (stack.length) {
        const i = stack.pop(), x = i % w, y = (i - x) / w;
        area[L]++; if (x < b[0]) b[0] = x; if (y < b[1]) b[1] = y; if (x > b[2]) b[2] = x; if (y > b[3]) b[3] = y;
        for (const [dx, dy] of NB) {
          const xx = x + dx, yy = y + dy, j = yy * w + xx;
          if (xx >= 0 && yy >= 0 && xx < w && yy < h && bin[j] && !thinMask[j] && lab[j] < 0) { lab[j] = L; stack.push(j); }
        }
      }
    }
    const bigArea = 60 * maxHalf * maxHalf, seen = new Uint8Array(n), comp = [];
    let left = false;
    for (let s = 0; s < n; s++) {
      if (!thinMask[s] || seen[s]) continue;
      comp.length = 0; stack.push(s); seen[s] = 1;
      const touch = new Set();
      let cx0 = w, cy0 = h, cx1 = -1, cy1 = -1;
      while (stack.length) {
        const i = stack.pop(), x = i % w, y = (i - x) / w;
        comp.push(i);
        for (const [dx, dy] of NB) {
          const xx = x + dx, yy = y + dy, j = yy * w + xx;
          if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
          if (thinMask[j]) { if (!seen[j]) { seen[j] = 1; stack.push(j); } }
          else if (lab[j] >= 0) {
            touch.add(lab[j]);
            if (x < cx0) cx0 = x; if (y < cy0) cy0 = y; if (x > cx1) cx1 = x; if (y > cy1) cy1 = y;
          }
        }
      }
      let give = false;
      if (touch.size === 1) {
        const L = touch.values().next().value, b = box[L];
        // lies inside a big shape and either joins it in places far apart (both ends) or is
        // only a small notch of it (the tip of the V in an M), shape is big
        give = area[L] >= bigArea && (Math.hypot(cx1 - cx0, cy1 - cy0) > 2 * maxHalf + 1 || comp.length <= 16 * maxHalf * maxHalf) &&
          comp.every(i => { const x = i % w, y = (i - x) / w; return x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3]; });
      }
      if (give) for (const i of comp) thinMask[i] = 0; else left = true;
    }
    return left;
  }

  /** Flood-fill the cores (notCore == 0); cores under minArea pixels, or thinner than minThick px on average, are dropped. */
  function dropSmallCores(notCore, w, h, minArea, minThick) {
    const seen = new Uint8Array(w * h), stack = [], comp = [];
    for (let s = 0; s < w * h; s++) {
      if (notCore[s] || seen[s]) continue;
      comp.length = 0; stack.push(s); seen[s] = 1;
      while (stack.length) {
        const i = stack.pop(); comp.push(i);
        const x = i % w, y = (i - x) / w;
        for (const [dx, dy] of NB) {
          const xx = x + dx, yy = y + dy, j = yy * w + xx;
          if (xx >= 0 && yy >= 0 && xx < w && yy < h && !notCore[j] && !seen[j]) { seen[j] = 1; stack.push(j); }
        }
      }
      let x0 = w, x1 = 0, y0 = h, y1 = 0;
      for (const i of comp) { const x = i % w, y = (i - x) / w; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      // a long core only a pixel or so thick is a line that is just over the limit, not a shape
      const span = Math.hypot(x1 - x0, y1 - y0) + 1;
      if (comp.length < minArea || comp.length / span < minThick) for (const i of comp) notCore[i] = 1;
    }
  }

  /**
   * Split the ink into thin strokes and wide shapes. A pixel is ink when it is at least half
   * dark in the sharp map or in the blurred one (the blur alone loses lines 1-2 px wide).
   * maxHalf: half of the widest line (px) that is still drawn as one stroke.
   * Returns { thin: mask of thin-stroke pixels, lines: centre lines (px), any }.
   */
  function splitStrokes(sharp, soft, w, h, maxHalf) {
    const n = w * h, bin = new Uint8Array(n);
    for (let i = 0; i < n; i++) bin[i] = sharp[i] >= 0.5 || soft[i] >= 0.5 ? 1 : 0;
    const dist = distanceMap(bin, w, h);
    // wide shapes: everything within reach of a pixel that lies deeper than maxHalf
    const notCore = new Uint8Array(n);
    for (let i = 0; i < n; i++) notCore[i] = dist[i] > maxHalf + 0.75 ? 0 : 1;
    // A line that is only just too wide in a few spots (two close lines that merge here and
    // there) would come out as a row of little outlined blobs. Only cores big enough to be a
    // real shape count; the rest stays a single line.
    dropSmallCores(notCore, w, h, Math.max(4, Math.round(2 * maxHalf * maxHalf)), 2.2);
    const toCore = distanceMap(notCore, w, h);
    const thinMask = new Uint8Array(n);
    let any = false;
    for (let i = 0; i < n; i++) if (bin[i] && toCore[i] > maxHalf + 1) { thinMask[i] = 1; any = true; }
    if (any) any = keepBridges(thinMask, bin, w, h, maxHalf);
    if (!any) return { thin: thinMask, bin, lines: [], any };
    // two lines that touch here and there leave pin-holes between them; the skeleton would
    // loop around each one and draw a row of beads, so tiny holes are filled first
    const sk = thin(fillPinholes(thinMask, bin, w, h, Math.max(2, Math.round(1.6 * maxHalf * maxHalf))), w, h);
    const lines = traceSkeleton(sk, w, h, Math.max(3, Math.ceil(maxHalf * 2 + 2)));
    return { thin: thinMask, bin, lines: lines.map(l => smoothLine(l, Math.min(3.5, l.length / 10))), any };   // small loops (dots) keep their size
  }

  // ---------------------------------------------------------------- hatching
  /**
   * Hatch lines over dark areas. Darker tones get more layers (cross-hatching).
   * `allow` (optional, one byte per pixel): only pixels with a non-zero value get hatched.
   * Returns polylines in mm.
   */
  const TONE_LAYERS = [
    { angle: 45, thr: 0.18 },
    { angle: -45, thr: 0.42 },
    { angle: 0, thr: 0.66 },
    { angle: 90, thr: 0.86 }
  ];
  function hatch(dk, w, h, mmPerPx, spacing, minLen, layers, allow) {
    const Wmm = w * mmPerPx, Hmm = h * mmPerPx;
    layers = layers || TONE_LAYERS;
    const step = Math.min(mmPerPx * 0.5, spacing / 3);
    const at = (xm, ym) => {
      const x = Math.floor(xm / mmPerPx), y = Math.floor(ym / mmPerPx);
      if (x < 0 || y < 0 || x >= w || y >= h) return 0;
      if (allow && !allow[y * w + x]) return 0;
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

  // ------------------------------------------------------------ colours
  const COLOR_NAMES = [
    ['black', [20, 20, 20]], ['white', [245, 245, 245]], ['grey', [128, 128, 128]],
    ['red', [200, 30, 40]], ['orange', [240, 130, 20]], ['yellow', [240, 210, 40]],
    ['green', [40, 150, 60]], ['dark green', [20, 80, 40]], ['teal', [20, 140, 140]],
    ['light blue', [100, 170, 230]], ['blue', [30, 70, 190]], ['navy', [20, 30, 90]],
    ['purple', [120, 50, 160]], ['pink', [235, 120, 170]], ['brown', [120, 70, 30]],
    ['beige', [220, 200, 160]]
  ];
  // perceptually-weighted squared RGB distance ("redmean")
  function cdist(a, b) {
    const rm = (a[0] + b[0]) / 2, dr = a[0] - b[0], dg = a[1] - b[1], db = a[2] - b[2];
    return (2 + rm / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rm) / 256) * db * db;
  }
  function colorName(c) {
    let best = COLOR_NAMES[0][0], bd = Infinity;
    for (const [n, v] of COLOR_NAMES) { const d = cdist(c, v); if (d < bd) { bd = d; best = n; } }
    return best;
  }
  function parseHex(h) {
    const m = /^#?([0-9a-f]{6})$/i.exec(h || '');
    return m ? [0, 2, 4].map(i => parseInt(m[1].substr(i, 2), 16)) : null;
  }
  function hex(c) { return '#' + c.map(v => Math.round(v).toString(16).padStart(2, '0')).join(''); }

  /**
   * Find `k` main ink colours with k-means. The paper colour is a fixed extra
   * centre, so areas that look like the paper are left empty.
   * darkness (-1..1): higher = fewer pixels count as paper.
   * Returns pen colours (ordered closest-to-paper first, so dark colours end on top)
   * and a label per pixel (-1 = paper).
   */
  function quantize(rgba, w, h, k, paper, darkness) {
    const N = w * h;
    const stride = Math.max(1, Math.floor(N / 20000));
    const samples = [];
    for (let i = 0; i < N; i += stride) {
      if (rgba[i * 4 + 3] >= 128) samples.push([rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]]);
    }
    let seed = 12345;
    const rand = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
    const centres = [paper.slice()];
    // k-means++ seeding (paper already counts as a centre)
    while (centres.length < k + 1 && samples.length) {
      const D = samples.map(s => Math.min(...centres.map(c => cdist(s, c))));
      const total = D.reduce((a, b) => a + b, 0);
      if (total === 0) break;
      let r = rand() * total, i = 0;
      while (i < D.length - 1 && (r -= D[i]) > 0) i++;
      centres.push(samples[i].slice());
    }
    for (let it = 0; it < 15; it++) {
      const sum = centres.map(() => [0, 0, 0, 0]);
      for (const s of samples) {
        let bi = 0, bd = Infinity;
        for (let c = 0; c < centres.length; c++) { const d = cdist(s, centres[c]); if (d < bd) { bd = d; bi = c; } }
        const t = sum[bi]; t[0] += s[0]; t[1] += s[1]; t[2] += s[2]; t[3]++;
      }
      for (let c = 1; c < centres.length; c++) {          // centre 0 (paper) stays fixed
        if (sum[c][3]) centres[c] = [sum[c][0] / sum[c][3], sum[c][1] / sum[c][3], sum[c][2] / sum[c][3]];
      }
    }
    const bias = Math.pow(2.5, darkness);                 // scales the paper distance
    const labels = new Int8Array(N).fill(-1);
    const counts = new Array(centres.length).fill(0);
    for (let i = 0; i < N; i++) {
      if (rgba[i * 4 + 3] < 128) continue;
      const s = [rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]];
      let bi = 0, bd = cdist(s, centres[0]) * bias * bias;
      for (let c = 1; c < centres.length; c++) { const d = cdist(s, centres[c]); if (d < bd) { bd = d; bi = c; } }
      if (bi > 0) { labels[i] = bi; counts[bi]++; }
    }
    // keep pens that have at least 0.2 % of the picture, closest to paper first
    const minCount = N * 0.002;
    const order = [];
    for (let c = 1; c < centres.length; c++) if (counts[c] >= minCount) order.push(c);
    order.sort((a, b) => cdist(centres[a], paper) - cdist(centres[b], paper));
    const remap = new Int8Array(centres.length).fill(-1);
    order.forEach((c, i) => { remap[c] = i; });
    for (let i = 0; i < N; i++) if (labels[i] > 0) labels[i] = remap[labels[i]];
    return { colors: order.map(c => centres[c].map(Math.round)), labels };
  }

  // ------------------------------------------------------------ whole pipeline
  const PEN_ANGLES = [45, -45, 0, 90];

  // Style per area. o.regions (optional, one byte per pixel) holds the style the user
  // painted there: 0 = use o.mode, 1 = outlines, 2 = shading, 3 = both, 4 = nothing.
  const REGION_MODES = [null, 'outline', 'hatch', 'both', 'none'];
  function styleMasks(w, h, o) {
    const n = w * h, out = new Uint8Array(n), hat = new Uint8Array(n);
    const base = REGION_MODES.indexOf(o.mode) > 0 ? REGION_MODES.indexOf(o.mode) : 1;
    const r = o.regions && o.regions.length === n ? o.regions : null;
    let anyOut = false, anyHat = false;
    for (let i = 0; i < n; i++) {
      const m = (r && r[i]) || base;
      if (m === 1 || m === 3) { out[i] = 1; anyOut = true; }
      if (m === 2 || m === 3) { hat[i] = 1; anyHat = true; }
    }
    return { out: anyOut ? out : null, hat: anyHat ? hat : null, mixed: !!r };
  }

  /** Split a polyline (pixel units) into the runs whose points sit in allowed pixels. */
  function clipToMask(line, allow, w, h) {
    const pieces = [];
    let cur = [];
    for (const pt of line) {
      const x = Math.min(w - 1, Math.max(0, Math.round(pt[0]))), y = Math.min(h - 1, Math.max(0, Math.round(pt[1])));
      if (allow[y * w + x]) cur.push(pt);
      else { if (cur.length >= 2) pieces.push(cur); cur = []; }
    }
    if (cur.length >= 2) pieces.push(cur);
    // a closed outline cut once comes out as two pieces that meet at the start: join them
    if (pieces.length >= 2 && cur.length && cur === pieces[pieces.length - 1] && pieces[0][0] === line[0]) {
      const a = line[0], b = line[line.length - 1];
      if (Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-6) pieces[0] = pieces.pop().concat(pieces[0].slice(1));
    }
    return pieces;
  }

  /** Outlines and/or hatching for one darkness map. */
  function mapToPaths(dk, w, h, mmPerPx, o, hatchLayers) {
    const sharp = dk;         // thin lines are found before the blur, which would fade them out
    dk = blur(dk, w, h, 1);
    let paths = [];
    // the picture may be sampled finer than the chosen Detail (so close lines stay apart);
    // how small a feature is kept and how much lines are simplified still follow Detail
    const dm = Math.max(mmPerPx, o.detailMM || 0);
    const minLen = Math.max(0.6, dm * 2);
    const sm = styleMasks(w, h, o);
    let hatAllow = sm.mixed ? sm.hat : null;
    if (sm.out) {
      const tol = Math.max(0.08, dm * 0.35) / mmPerPx; // in px
      const add = (line, minL, tl) => {
        const pieces = sm.mixed ? clipToMask(line, sm.out, w, h) : [line];
        for (const piece of pieces) {
          const s = simplify(piece, tl || tol).map(([x, y]) => [x * mmPerPx + mmPerPx / 2, y * mmPerPx + mmPerPx / 2]);
          if (s.length >= 2 && pathLength(s) >= minL) paths.push(s);
        }
      };
      // lines up to o.lineWidth mm wide: one stroke down the middle instead of both edges
      const lineMM = o.lineWidth == null ? 1.2 : +o.lineWidth;
      let edges = dk;
      if (lineMM > 0) {
        const st = splitStrokes(sharp, dk, w, h, lineMM / mmPerPx / 2);
        edges = new Float32Array(dk);
        const n = w * h;
        // the blur would close narrow gaps of ink (the cream between two letters), so letters
        // ran into each other; ink in the sharp map always stays ink
        for (let i = 0; i < n; i++) if (st.bin[i] && edges[i] < 0.55) edges[i] = 0.55;
        if (st.any) {
          for (let i = 0; i < n; i++) if (st.thin[i] && (!sm.mixed || sm.out[i])) edges[i] = 0;
          for (const line of st.lines) add(line, minLen, Math.max(tol, 0.5));
          // a thin line is already drawn once; shading it too would only smear it
          if (sm.hat) {
            const allow = new Uint8Array(n);
            for (let i = 0; i < n; i++) allow[i] = (hatAllow ? hatAllow[i] : 1) && !(st.thin[i] && sm.out[i]) ? 1 : 0;
            hatAllow = allow;
          }
        }
      }
      for (const line of traceContours(edges, w, h, 0.5)) add(smoothLine(line, Math.min(1.5, line.length / 12)), minLen);
    }
    if (sm.hat) {
      paths = paths.concat(hatch(dk, w, h, mmPerPx, o.spacing || 1, minLen, hatchLayers, hatAllow));
    }
    const W = w * mmPerPx, H = h * mmPerPx;
    paths = paths.map(p => p.map(([x, y]) => [Math.min(W, Math.max(0, x)), Math.min(H, Math.max(0, y))]));
    return orderPaths(paths, [W, H]);   // every pen starts next to the dot
  }

  /**
   * @param {Uint8ClampedArray} rgba  pixels already resized to w x h
   * @param {object} o  { widthMM, mode: 'outline'|'hatch'|'both', paper: 'light'|'dark',
   *                      pens (1-4), darkness (-1..1), spacing (mm),
   *                      regions (optional Uint8Array w*h: painted style per pixel, see REGION_MODES),
   *                      penStyles (optional [{from: rgb, mode}]: style per detected colour, 2+ pens) }
   * @returns {{pens:{color:number[], name:string, hex:string, paths:number[][][]}[], widthMM, heightMM}}
   */
  function imageToPens(rgba, w, h, o) {
    const mmPerPx = o.widthMM / w;
    const heightMM = h * mmPerPx;
    const darkPaper = o.paper === 'dark';
    const n = Math.max(1, Math.min(4, Math.round(o.pens || 1)));
    const pens = [];
    if (n === 1) {
      // one pen: draw by brightness (dark ink on light paper, light ink on dark paper)
      const dk = darknessFromRGBA(rgba, w, h, { invert: darkPaper, darkness: o.darkness || 0 });
      const color = darkPaper ? [255, 255, 255] : [20, 20, 20];
      pens.push({ color, paths: mapToPaths(dk, w, h, mmPerPx, o, TONE_LAYERS) });
    } else {
      const paper = darkPaper ? [0, 0, 0] : [255, 255, 255];
      const q = quantize(rgba, w, h, n, paper, o.darkness || 0);
      // Style per colour the user picked: {from: detected colour, mode}. Like pen colours,
      // each goes to the closest detected colour so it survives small setting changes.
      const styles = (o.penStyles || []).slice();
      const penStyle = c => {
        let bi = -1, bd = 70 * 70 * 9;
        styles.forEach((st, i) => { const d = cdist(st.from, c); if (d < bd) { bd = d; bi = i; } });
        return bi >= 0 && REGION_MODES.indexOf(styles[bi].mode) > 0 ? styles.splice(bi, 1)[0].mode : o.mode;
      };
      // The background colour of a poster (the blue behind a blueprint) is not ink: tracing
      // its edges would draw a second line along both sides of every line on top of it.
      // A colour that covers most of the picture and most of its border is left out unless
      // the user sets a style for it.
      const N = w * h, area = new Array(q.colors.length).fill(0), edge = new Array(q.colors.length).fill(0);
      let border = 0;
      for (let i = 0; i < N; i++) {
        const k = q.labels[i];
        const x = i % w, onEdge = x === 0 || x === w - 1 || i < w || i >= N - w;
        if (onEdge) border++;
        if (k < 0) continue;
        area[k]++; if (onEdge) edge[k]++;
      }
      q.colors.forEach((color, k) => {
        const dk = new Float32Array(w * h);
        for (let i = 0; i < w * h; i++) dk[i] = q.labels[i] === k ? 1 : 0;
        // solid colour areas: one hatch direction per pen so overlaps stay readable
        const layers = [{ angle: PEN_ANGLES[k % 4], thr: 0.5 }];
        const background = area[k] > 0.35 * N && edge[k] > 0.5 * border;
        let mode = penStyle(color);
        const auto = background && mode === o.mode && !(o.penStyles || []).some(st => cdist(st.from, color) < 70 * 70 * 9);
        if (auto) mode = 'none';
        pens.push({ color, mode, background: auto, styled: mode !== o.mode,
          paths: mapToPaths(dk, w, h, mmPerPx, Object.assign({}, o, { mode }), layers) });
      });
    }
    // Pen colours the user picked: {from: detected colour, to: pen colour}.
    // The area stays the same, only the pen that draws it changes. Each pick goes to the
    // closest detected colour, so it survives small changes to the settings.
    const picks = (o.penColors || []).slice();
    for (const pen of pens) {
      pen.detected = pen.color;
      pen.detectedHex = hex(pen.color);
      let bi = -1, bd = 70 * 70 * 9;                    // roughly 70 RGB steps away at most
      picks.forEach((pk, i) => { const d = cdist(pk.from, pen.color); if (d < bd) { bd = d; bi = i; } });
      if (bi >= 0) { pen.color = picks[bi].to.slice(); pen.picked = true; picks.splice(bi, 1); }
      pen.name = colorName(pen.color); pen.hex = hex(pen.color);
    }
    // lightest-on-paper first, so darker ink ends on top
    const paper = darkPaper ? [0, 0, 0] : [255, 255, 255];
    pens.sort((a, b) => cdist(a.color, paper) - cdist(b.color, paper));
    // colours set to a style that leaves them empty are returned too, so they can be switched back
    return { pens: pens.filter(p => p.paths.length), skipped: pens.filter(p => !p.paths.length && p.styled), widthMM: o.widthMM, heightMM };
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

  /** Beep, wait `waitS` seconds, beep, 0.3 s, beep, 15 s (same as the marathon file). */
  function timedWindow(waitS) {
    const beep = ['M17', 'M400 S1', 'M1006 S1', 'M1006 A0 B10 L100 C44 D10 M80 E44 F10 N80', 'M1006 W'];
    return [...beep, `M400 S${waitS} ; waiting ${waitS + 15} s in place`, ...beep, 'M400 P300', ...beep, 'M400 S15'];
  }
  const WINDOW_EXTRA_S = 1 + 1 + 0.3 + 1 + 15;

  /**
   * Build the full G-code file.
   * @param {{color:number[], name:string, hex:string, paths:number[][][]}[]} pens
   *        drawn in this order, with a timed pen-swap window on the dot between pens.
   *        Paths are polylines in image mm (x right, y down).
   * @param {number} widthMM, heightMM  picture size
   * @param {object} m  machine settings (defaults: MACHINE)
   */
  function toGcode(pens, widthMM, heightMM, m, name) {
    m = Object.assign({}, MACHINE, m);
    const X = x => m.dotX - widthMM + x;
    const Y = y => m.dotY + heightMM - y;
    const joinTol = 0.3;
    const penLabel = (p, i) => `PEN ${i + 1} ${p.name.toUpperCase()} (${p.hex})`;

    const setupTime = 30 + m.setupWaitS + WINDOW_EXTRA_S + 5;  // homing + setup window
    const body = [];
    const times = [];              // cumulative seconds after each body line
    let t = setupTime, cx = m.dotX, cy = m.dotY, strokes = 0, drawLen = 0;
    // time per kind of work, for the breakdown shown before download
    const split = { setup: setupTime, swap: 0, draw: 0, travel: 0, lift: 0 };
    const push = (line, dt, kind) => {
      dt = dt || 0; t += dt; body.push(line); times.push(t);
      if (dt) split[kind || 'swap'] += dt;
    };
    // toolpath for the preview: [x0, y0, x1, y1, travel?1:0, pen, tStart, tEnd] per XY move (nozzle mm)
    const moves = [];
    const move = (x1, y1, travel, pen, dt) => { moves.push(cx, cy, x1, y1, travel ? 1 : 0, pen, t - dt, t); };
    const zt = moveTime(m.penUpZ - m.penDownZ, m.zFeed);
    const perPen = [], swaps = [];

    pens.forEach((pen, pi) => {
      if (pi > 0) {
        // pen swap on the dot, as in the marathon file
        const swapStart = t;
        push(`G1 Z${f2(m.penUpZ + 20)} F1200`, moveTime(20, 1200));
        const back = moveTime(Math.hypot(m.dotX - cx, m.dotY - cy), m.travelFeed);
        push(`G0 X${f2(m.dotX)} Y${f2(m.dotY)} F${m.travelFeed}`, back);
        move(m.dotX, m.dotY, true, pi - 1, back);
        push(`G1 Z${f2(m.penDownZ)} F600 ; same height as the setup window: new pen just touches the dot`, moveTime(m.penUpZ + 20, 600));
        cx = m.dotX; cy = m.dotY;
        push(`; >>> PEN SWAP WINDOW (timed, the head stays on the dot): loosen pen ${pi},`);
        push(`;     put in ${penLabel(pen, pi)}, let its tip just touch the dot, tighten.`);
        push(';     Beep = start, double beep = 15 s left.');
        const win = timedWindow(m.setupWaitS);
        win.forEach((l, i) => push(l, i === win.length - 1 ? m.setupWaitS + WINDOW_EXTRA_S : 0));
        push(`G1 Z${f2(m.penUpZ)} F${m.zFeed}`, zt);
        swaps.push({ pen: pi, t0: swapStart, t1: t });
      }
      const penStart = t;
      let penStrokes = 0, penLen = 0, penDown = false;
      const header = body.length;
      push('');                     // replaced with the pen header below
      for (const p of pen.paths) {
        const sx = X(p[0][0]), sy = Y(p[0][1]);
        const gap = Math.hypot(sx - cx, sy - cy);
        if (penDown && gap <= joinTol) {
          if (gap > 0) {
            const dt = moveTime(gap, m.drawFeed);
            push(`G1 X${f2(sx)} Y${f2(sy)} F${m.drawFeed}`, dt, 'draw');
            move(sx, sy, false, pi, dt);
          }
        } else {
          if (penDown) push(`G1 Z${f2(m.penUpZ)} F${m.zFeed}`, zt, 'lift');
          const dt = moveTime(gap, m.travelFeed);
          push(`G0 X${f2(sx)} Y${f2(sy)} F${m.travelFeed}`, dt, 'travel');
          if (gap > 0) move(sx, sy, true, pi, dt);
          push(`G1 Z${f2(m.penDownZ)} F${m.zFeed}`, zt, 'lift');
          penDown = true;
          penStrokes++;
        }
        cx = sx; cy = sy;
        for (let i = 1; i < p.length; i++) {
          const nx = X(p[i][0]), ny = Y(p[i][1]);
          const d = Math.hypot(nx - cx, ny - cy);
          if (d < 0.01) continue;
          const dt = moveTime(d, m.drawFeed);
          push(`G1 X${f2(nx)} Y${f2(ny)} F${m.drawFeed}`, dt, 'draw');
          move(nx, ny, false, pi, dt);
          penLen += d;
          cx = nx; cy = ny;
        }
      }
      if (penDown) push(`G1 Z${f2(m.penUpZ)} F${m.zFeed}`, zt, 'lift');
      body[header] = `; ---- ${penLabel(pen, pi)}: ${penStrokes} strokes`;
      strokes += penStrokes; drawLen += penLen;
      perPen.push({ strokes: penStrokes, drawLen: penLen, t0: penStart, t1: t, seconds: t - penStart });
    });

    const total = t;
    const remainMin = s => Math.round((total - s) / 60);

    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const pen of pens) for (const p of pen.paths) for (const [x, y] of p) {
      minX = Math.min(minX, X(x)); maxX = Math.max(maxX, X(x));
      minY = Math.min(minY, Y(y)); maxY = Math.max(maxY, Y(y));
    }
    if (!isFinite(minX)) { minX = maxX = m.dotX; minY = maxY = m.dotY; }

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
      // Bambu firmware only runs what sits between EXECUTABLE_BLOCK_START and _END;
      // without these markers the printer reports "print complete" straight away.
      '; CONFIG_BLOCK_START',
      '; printer_model = Bambu Lab A1',
      '; nozzle_diameter = 0.4',
      '; filament_type = PLA',
      '; layer_height = 0.2',
      '; CONFIG_BLOCK_END',
      '',
      '; EXECUTABLE_BLOCK_START',
      `; ${name || 'Image'} pen plot - Bambu Lab A1 + rubber-band pen holder`,
      "; start/end routines from the pen-plotter maker's design guide",
      `; nozzle X ${minX.toFixed(1)}..${maxX.toFixed(1)}  Y ${minY.toFixed(1)}..${maxY.toFixed(1)}; dot at nozzle X${m.dotX.toFixed(1)} Y${m.dotY.toFixed(1)}`,
      `; pens in order: ${pens.map((p, i) => `${i + 1} ${p.name} ${p.hex}`).join(', ') || 'none'}`,
      ...START_SOUND,
      'M1002 gcode_claim_action : 4',
      'G28 ; home all axes - pen holder must be RAISED',
      'M400',
      'G90',
      'G1 Z5.00 F1200 ; head at drawing height',
      'M400',
      `M73 P0 R${remainMin(0)}`,
      `G1 X${f2(m.dotX)} Y${f2(m.dotY)} F3600 ; pen over the dot position`,
      'M400',
      '; >>> SETUP WINDOW (timed, the head stays here; a pause would park it at the chute):',
      `;     LOWER THE PEN HOLDER with ${pens.length > 1 ? penLabel(pens[0], 0) : 'the pen'} loose, slide the paper so the DOT is under the pen,`,
      ';     fix the paper with magnets, then let the pen tip just touch the dot and tighten.',
      ';     Beep = start, double beep = 15 s left.',
      ...timedWindow(m.setupWaitS),
      'G92 Z0 ; this height = pen just touching the paper = Z 0 (no pressing)',
      'M400',
      `G1 Z${f2(m.penUpZ)} F1200 ; lift the pen before moving to the drawing`,
      'M400',
      'M1002 gcode_claim_action : 0',
      ';===== End of Pen-Plotter setup ================='
    );
    // body with M73 progress updates every whole percent
    let lastP = 0;
    for (let i = 0; i < body.length; i++) {
      out.push(body[i]);
      const pct = Math.floor((times[i] / total) * 100);
      if (pct > lastP && pct < 100) {
        lastP = pct;
        out.push(`M73 P${pct} R${remainMin(times[i])}`);
      }
    }
    out.push('M73 P100 R0', ...END_BLOCK, '; EXECUTABLE_BLOCK_END', '');
    return {
      gcode: out.join('\n'),
      stats: { strokes, drawLen, seconds: total, minX, maxX, minY, maxY, lines: out.length, perPen, split, swaps, setupTime },
      moves: new Float64Array(moves)
    };
  }


  // ---------------------------------------------------------------- .gcode.3mf
  /* The A1 prints from SD card / Bambu Studio as a .gcode.3mf: a zip holding
     Metadata/plate_1.gcode plus a few small files, laid out like the
     nyc_marathon_A1_blue_only.gcode.3mf that printed. Entries are stored, not compressed. */
  function md5hex(bytes) {
    const K = [], S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
    for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0;
    const n = bytes.length, padLen = (((n + 8) >> 6) + 1) << 6;
    const buf = new Uint8Array(padLen); buf.set(bytes); buf[n] = 0x80;
    const dv = new DataView(buf.buffer);
    dv.setUint32(padLen - 8, (n * 8) >>> 0, true); dv.setUint32(padLen - 4, Math.floor(n / 536870912), true);
    let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
    for (let off = 0; off < padLen; off += 64) {
      let A = a0, B = b0, C = c0, D = d0;
      for (let i = 0; i < 64; i++) {
        let F, g;
        if (i < 16) { F = (B & C) | (~B & D); g = i; }
        else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
        else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
        else { F = C ^ (B | ~D); g = (7 * i) % 16; }
        F = (F + A + K[i] + dv.getUint32(off + g * 4, true)) >>> 0;
        A = D; D = C; C = B;
        const r = S[(i >> 4) * 4 + (i % 4)];
        B = (B + ((F << r) | (F >>> (32 - r)))) >>> 0;
      }
      a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
    }
    return [a0, b0, c0, d0].map(v => [0, 8, 16, 24].map(sh => ((v >>> sh) & 255).toString(16).padStart(2, '0')).join('')).join('');
  }

  let CRC_TABLE;
  function crc32(bytes) {
    if (!CRC_TABLE) {
      CRC_TABLE = new Uint32Array(256);
      for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; CRC_TABLE[i] = c >>> 0; }
    }
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  /** Minimal zip writer (stored entries). files: [{name, data: Uint8Array}] */
  function zipStore(files) {
    const enc = new TextEncoder(), parts = [], central = [];
    let offset = 0;
    const DOS_TIME = 0, DOS_DATE = (2026 - 1980) << 9 | 1 << 5 | 1;
    for (const f of files) {
      const name = enc.encode(f.name), crc = crc32(f.data), size = f.data.length;
      const h = new DataView(new ArrayBuffer(30));
      h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x800, true);
      h.setUint16(8, 0, true); h.setUint16(10, DOS_TIME, true); h.setUint16(12, DOS_DATE, true);
      h.setUint32(14, crc, true); h.setUint32(18, size, true); h.setUint32(22, size, true);
      h.setUint16(26, name.length, true); h.setUint16(28, 0, true);
      parts.push(new Uint8Array(h.buffer), name, f.data);
      const c = new DataView(new ArrayBuffer(46));
      c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x800, true);
      c.setUint16(10, 0, true); c.setUint16(12, DOS_TIME, true); c.setUint16(14, DOS_DATE, true);
      c.setUint32(16, crc, true); c.setUint32(20, size, true); c.setUint32(24, size, true);
      c.setUint16(28, name.length, true); c.setUint32(42, offset, true);
      central.push(new Uint8Array(c.buffer), name);
      offset += 30 + name.length + size;
    }
    const cdSize = central.reduce((s, p) => s + p.length, 0);
    const e = new DataView(new ArrayBuffer(22));
    e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true);
    e.setUint32(12, cdSize, true); e.setUint32(16, offset, true);
    const all = [...parts, ...central, new Uint8Array(e.buffer)];
    const out = new Uint8Array(all.reduce((s, p) => s + p.length, 0));
    let o = 0; for (const p of all) { out.set(p, o); o += p.length; }
    return out;
  }

  const BLANK_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAIAAABMXPacAAAAwklEQVR42u3RMQEAAAzCMPybBhnbkUpoUp0WCwAAEAAAAgBAAAAIAAABACAAAAQAgAAAEAAAAgBAAAAIAAABACAAAAQAgAAAEAAAAgBAAAAIAAABACAAAAQAgAAAEAAAAgBAAAAIAAABACAAAAQAAAABACAAAAQAgAAAEAAAAgBAAAAIAAABACAAAAQAgAAAEAAAAgBAAAAIAAABACAAAAQAgAAAEAAAAgBAAAAIAAABACAAAAQAgAAAEAAAAgBAAD40lOlLMgbApgMAAAAASUVORK5CYII=';
  const b64 = s => typeof Buffer !== 'undefined' ? new Uint8Array(Buffer.from(s, 'base64')) : Uint8Array.from(atob(s), ch => ch.charCodeAt(0));

  /**
   * Pack G-code into a Bambu .gcode.3mf.
   * @param {string} gcode  output of toGcode
   * @param {number} seconds  estimated time
   * @param {Uint8Array} [png]  plate thumbnail; a blank one if left out
   */
  function toGcode3mf(gcode, seconds, png) {
    const enc = new TextEncoder();
    const g = enc.encode(gcode);
    png = png || b64(BLANK_PNG_B64);
    const xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
    const text = {
      '[Content_Types].xml': xml + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">\n <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>\n <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>\n <Default Extension="png" ContentType="image/png"/>\n <Default Extension="gcode" ContentType="text/x.gcode"/>\n</Types>',
      '_rels/.rels': xml + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n <Relationship Target="/3D/3dmodel.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>\n <Relationship Target="/Metadata/plate_1.png" Id="rel-2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail"/>\n</Relationships>',
      '3D/3dmodel.model': xml + '<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:BambuStudio="http://schemas.bambulab.com/package/2021">\n <metadata name="Application">BambuStudio-02.06.00.51</metadata>\n <metadata name="BambuStudio:3mfVersion">1</metadata>\n <resources>\n </resources>\n <build/>\n</model>',
      'Metadata/_rels/model_settings.config.rels': xml + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n <Relationship Target="/Metadata/plate_1.gcode" Id="rel-1" Type="http://schemas.bambulab.com/package/2021/gcode"/>\n</Relationships>',
      'Metadata/model_settings.config': xml + '<config>\n  <plate>\n    <metadata key="plater_id" value="1"/>\n    <metadata key="plater_name" value=""/>\n    <metadata key="locked" value="false"/>\n    <metadata key="filament_map_mode" value="Auto For Flush"/>\n    <metadata key="filament_maps" value="1"/>\n    <metadata key="gcode_file" value="Metadata/plate_1.gcode"/>\n    <metadata key="thumbnail_file" value="Metadata/plate_1.png"/>\n  </plate>\n</config>',
      'Metadata/slice_info.config': xml + '<config>\n  <header>\n    <header_item key="X-BBL-Client-Type" value="slicer"/>\n    <header_item key="X-BBL-Client-Version" value="02.06.00.51"/>\n  </header>\n  <plate>\n    <metadata key="index" value="1"/>\n    <metadata key="extruder_type" value="0"/>\n    <metadata key="nozzle_volume_type" value="0"/>\n    <metadata key="printer_model_id" value="N2S"/>\n    <metadata key="nozzle_diameters" value="0.4"/>\n    <metadata key="timelapse_type" value="0"/>\n' +
        `    <metadata key="prediction" value="${Math.round(seconds || 0)}"/>\n` +
        '    <metadata key="weight" value="0.00"/>\n    <metadata key="outside" value="false"/>\n    <metadata key="support_used" value="false"/>\n    <metadata key="label_object_enabled" value="false"/>\n    <metadata key="filament_maps" value="1"/>\n    <filament id="1" tray_info_idx="GFA00" type="PLA" color="#FFFFFF" used_m="0.00" used_g="0.00" group_id="0" nozzle_diameter="0.40" volume_type="Standard" used_for_object="true" used_for_support="false"/>\n    <nozzle id="0" extruder_id="1" nozzle_diameter="0.4" volume_type="Standard"/>\n  </plate>\n</config>',
      'Metadata/filament_sequence.json': '{"plate_1":{"nozzle_sequence":[0],"optimal_assignment":[0],"sequence":[1]}}'
    };
    const files = Object.entries(text).map(([name, t]) => ({ name, data: enc.encode(t) }));
    files.push(
      { name: 'Metadata/plate_1.gcode', data: g },
      { name: 'Metadata/plate_1.gcode.md5', data: enc.encode(md5hex(g).toUpperCase()) },
      { name: 'Metadata/plate_1.png', data: png }
    );
    return zipStore(files);
  }

  const api = { MACHINE, darknessFromRGBA, blur, traceContours, splitStrokes, simplify, hatch, orderPaths, quantize, imageToPens, REGION_MODES, toGcode, toGcode3mf, md5hex, fmtTime, colorName, parseHex };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PenPlotter = api;
})(typeof window !== 'undefined' ? window : globalThis);
