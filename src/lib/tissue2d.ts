/**
 * Fallback renderer (Canvas 2D), used only where WebGL2 is unavailable.
 * Tissue animation: a living tissue section seen down a microscope.
 *
 * Cells are a Voronoi tessellation, but drawn and simulated as cells rather
 * than polygons:
 *   - each has a soft rounded membrane, a cytoplasm and a nucleus;
 *   - the sheet behaves as packed tissue: every cell eases towards the centre
 *     of the space its neighbours leave it, so the whole sheet rearranges
 *     when something changes;
 *   - cells divide (the nucleus condenses and brightens, then the cell splits
 *     in two and the neighbours make room), which slowly pushes the tissue
 *     outwards; cells that drift past the faded edge are dropped unseen;
 *   - each cell occupies one of four generic tumour cell states and switches
 *     between them over time (plasticity); the cursor perturbs nearby cells.
 *
 * Around that sits the "camera": a slow drift and zoom, out-of-focus cells
 * deeper in the tissue, a soft glow on dark backgrounds, and immune cells
 * crawling across the section.
 *
 *  - hero   : a tissue blob on the right of the viewport
 *  - banner : a wide strip of tissue fading in from the right, behind page titles
 *
 * State colours come from the --state-1..4 CSS tokens, so light/dark just works.
 */
import { Delaunay } from 'd3-delaunay';

export type TissueMode = 'hero' | 'banner';
type RGB = [number, number, number];

interface Cell {
  hx: number; hy: number;        // home position (simulated)
  x: number; y: number;          // drawn position (home + tissue sway)
  st: number;                    // current state 0..3
  ov: number; ovT: number;       // state forced by the cursor, and time left on it
  ring: number;                  // membrane flash after a state switch
  c: RGB;                        // displayed colour, eases towards the state colour
  nx: number; ny: number;        // nucleus offset within the cell (-1..1)
  na: number; ns: number;        // nucleus angle and size factor
  mit: number;                   // mitotic glow 0..1
  divT: number;                  // countdown to division (0 = not dividing)
}
interface Immune { x: number; y: number; a: number; v: number; ph: number }
interface Bokeh { x: number; y: number; r: number; st: number; ph: number; sp: number }

const NSTATES = 4;

// ---- smooth value noise -------------------------------------------------
const PERM = new Uint8Array(512);
{
  const a = [...Array(256).keys()];
  let s = 7;
  const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  for (let i = 255; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  for (let i = 0; i < 512; i++) PERM[i] = a[i & 255];
}
const fade = (t: number) => t * t * (3 - 2 * t);
function vnoise(x: number, y: number) {
  const xi = Math.floor(x), yi = Math.floor(y), xf = x - xi, yf = y - yi;
  const h = (i: number, j: number) => PERM[(PERM[i & 255] + j) & 255] / 255;
  const u = fade(xf), v = fade(yf);
  return (h(xi, yi) * (1 - u) + h(xi + 1, yi) * u) * (1 - v) +
         (h(xi, yi + 1) * (1 - u) + h(xi + 1, yi + 1) * u) * v;
}
function stateField(x: number, y: number, t: number) {
  const f = vnoise(x * 0.006 + 10 + t * 0.014, y * 0.006 + 10 - t * 0.011) * 0.7 + vnoise(x * 0.02, y * 0.02) * 0.3;
  return f;
}
// Share of the visible tissue in each state: mostly purple, then cyan, red and
// least yellow. Field order is yellow < red < purple < cyan, so neighbouring
// territories follow that gradient. The cut points on the field are re-derived
// from the cells on screen as the field drifts, so these shares hold over time.
const STATE_SHARES = [0.1, 0.16, 0.43, 0.31];
const stateFor = (f: number, th: number[]) => {
  let st = 0;
  while (st < th.length && f >= th[st]) st++;
  return st;
};

// ---- colour -------------------------------------------------------------
function parseColour(v: string, fallback: RGB): RGB {
  const m = v.trim().match(/^#([0-9a-f]{6})$/i);
  if (!m) return fallback;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
const mix = (a: RGB, b: RGB, t: number): RGB => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const rgba = (c: RGB, a: number) => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;
const WHITE: RGB = [255, 250, 244];
const BLACK: RGB = [18, 14, 12];

function readPalette() {
  const cs = getComputedStyle(document.documentElement);
  const fallback: RGB[] = [[195, 160, 113], [152, 85, 88], [104, 94, 170], [79, 179, 201]];
  return {
    states: fallback.map((f, i) => parseColour(cs.getPropertyValue(`--state-${i + 1}`), f)),
    text: parseColour(cs.getPropertyValue('--color-text'), [236, 231, 226]),
    light: document.documentElement.getAttribute('data-theme') === 'light',
  };
}

const sstep = (v: number) => { const t = Math.min(1, Math.max(0, v)); return t * t * (3 - 2 * t); };

// ---- main ---------------------------------------------------------------
export function mountTissue2d(canvas: HTMLCanvasElement, mode: TissueMode = 'hero'): () => void {
  const host = canvas.parentElement as HTMLElement;
  const ctx = canvas.getContext('2d');
  if (!ctx) return () => {};
  const g = ctx; // non-null alias for closures

  // small offscreen buffer for the glow pass
  const glow = document.createElement('canvas');
  const gg = glow.getContext('2d');

  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let pal = readPalette();

  let W = 0, H = 0, dpr = 1, cx = 0, cy = 0, R = 0, cellSize = 24, rmax = 14;
  let cells: Cell[] = [];
  let immune: Immune[] = [];
  let bokeh: Bokeh[] = [];
  let outline: (a: number) => number = () => 1;
  let alphaAt: (x: number, y: number) => number = () => 1;
  let alive: (x: number, y: number) => boolean = () => true;
  let bounds: [number, number, number, number] = [0, 0, 1, 1];
  const mouse = { x: -1e4, y: -1e4, on: false };
  const cam = { s: 1, dx: 0, dy: 0, r: 0 };
  const applyCam = (c: CanvasRenderingContext2D) => {
    c.translate(cx + cam.dx, cy + cam.dy); c.rotate(cam.r); c.scale(cam.s, cam.s); c.translate(-cx, -cy);
  };

  let raf = 0, last = 0, t0 = 0, running = false, onscreen = true;
  let th = [0.35, 0.42, 0.56], thAge = 1e9;

  /** Re-derive the state cut points so the visible cells split by STATE_SHARES. */
  function retune(t: number, blend: number) {
    const f: number[] = [];
    for (const p of cells) if (alphaAt(p.hx, p.hy) > 0.2) f.push(stateField(p.hx, p.hy, t));
    if (f.length < 8) return;
    f.sort((a, b) => a - b);
    let cum = 0;
    for (let i = 0; i < th.length; i++) {
      cum += STATE_SHARES[i];
      const target = f[Math.min(f.length - 1, Math.floor(cum * f.length))];
      th[i] += (target - th[i]) * blend;
    }
  }
  const stateAt = (x: number, y: number, t: number) => stateFor(stateField(x, y, t), th);

  const newCell = (hx: number, hy: number, st: number): Cell => ({
    hx, hy, x: hx, y: hy, st, ov: -1, ovT: 0, ring: 0, c: pal.states[st].slice() as RGB,
    nx: (Math.random() - 0.5) * 0.5, ny: (Math.random() - 0.5) * 0.5,
    na: Math.random() * Math.PI, ns: 0.85 + Math.random() * 0.3, mit: 0, divT: 0,
  });

  function build() {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    W = host.clientWidth; H = host.clientHeight;
    if (!W || !H) return;
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    glow.width = Math.max(1, Math.round(W / 8)); glow.height = Math.max(1, Math.round(H / 8));

    const narrow = W < 700;
    let inside: (x: number, y: number) => boolean;
    let region: [number, number, number, number]; // sampling box
    let wanted: number;

    if (mode === 'hero') {
      // Narrow screens: text on top, tissue anchored in its own area at the bottom
      const mid = !narrow && W < 1150;   // laptop-ish widths: keep the tissue clear of the text
      R = narrow ? Math.min(W * 0.4, 150) : Math.min(W * (mid ? 0.24 : 0.27), H * 0.4);
      cx = narrow ? W * 0.5 : W * (mid ? 0.73 : 0.68);
      cy = narrow ? H - R * 1.15 - 56 : H * 0.5;
      // tissue outline: noisy radius so it reads as a tumour section, not a disc
      outline = (a) => R * (0.86 + 0.28 * vnoise(Math.cos(a) * 1.3 + 5, Math.sin(a) * 1.3 + 5));
      const rimOf = (x: number, y: number) => Math.hypot(x - cx, y - cy) / outline(Math.atan2(y - cy, x - cx));
      inside = (x, y) => rimOf(x, y) < 1.05;
      alive = (x, y) => rimOf(x, y) < 1.14;         // past here a cell is invisible: drop it
      // soft edge: fully opaque inside, easing to nothing towards the rim
      alphaAt = (x, y) => sstep((1.0 - rimOf(x, y)) / 0.5);
      wanted = narrow ? 360 : 680;
      cellSize = Math.sqrt((Math.PI * R * R) / wanted);
      region = [cx - R * 1.3, cy - R * 1.3, cx + R * 1.3, cy + R * 1.3];
      bounds = [cx - R * 1.6, cy - R * 1.6, cx + R * 1.6, cy + R * 1.6];
    } else {
      cx = W / 2; cy = H / 2; R = Math.max(W, H);
      outline = () => R;
      inside = (x, y) => x > -24 && x < W + 24 && y > -24 && y < H + 24;
      alive = (x, y) => x > -50 && x < W + 50 && y > -50 && y < H + 50;
      alphaAt = (x, y) => {
        // fade in from the left, and melt into the page at the top, bottom and right edges
        const fx = sstep((x / W - (narrow ? 0.05 : 0.38)) * (narrow ? 1.6 : 2.0));
        const fy = sstep(Math.min(y, H - y) / (H * 0.35));
        const fr = sstep((W - x) / (W * 0.1));
        return fx * fy * fr;
      };
      cellSize = narrow ? 22 : 27;
      region = [-24, -24, W + 24, H + 24];
      bounds = [-70, -70, W + 70, H + 70];
      wanted = Math.ceil(((region[2] - region[0]) * (region[3] - region[1])) / (cellSize * cellSize));
    }

    // Poisson-disc-ish sampling via rejection on a spatial hash
    const minD = cellSize * 0.7;
    const grid = new Map<string, number[]>();
    const pts: { hx: number; hy: number }[] = [];
    for (let n = 0; n < 60000 && pts.length < wanted; n++) {
      const x = region[0] + Math.random() * (region[2] - region[0]);
      const y = region[1] + Math.random() * (region[3] - region[1]);
      if (!inside(x, y)) continue;
      const gi = Math.floor(x / minD), gj = Math.floor(y / minD);
      let ok = true;
      for (let i = gi - 2; i <= gi + 2 && ok; i++)
        for (let j = gj - 2; j <= gj + 2 && ok; j++) {
          const lst = grid.get(`${i},${j}`);
          if (!lst) continue;
          for (const idx of lst) {
            const p = pts[idx];
            if ((p.hx - x) ** 2 + (p.hy - y) ** 2 < minD * minD) { ok = false; break; }
          }
        }
      if (!ok) continue;
      pts.push({ hx: x, hy: y });
      const k = `${gi},${gj}`;
      (grid.get(k) ?? grid.set(k, []).get(k)!).push(pts.length - 1);
    }

    cells = pts.map((p) => newCell(p.hx, p.hy, 0));
    // settle the packing so the first frame already looks like tissue: first evenly
    // (cells feel all their neighbours), then with each cell limited to its own reach -
    // about the inradius of a packed cell - so the sheet neither spreads nor has holes
    rmax = cellSize * 3;
    for (let i = 0; i < 14; i++) relax(1);
    rmax = cellSize * 0.555;
    retune(0, 1);
    for (const p of cells) { p.st = stateAt(p.hx, p.hy, 0); p.c = pal.states[p.st].slice() as RGB; }

    immune = mode === 'hero'
      ? Array.from({ length: narrow ? 5 : 11 }, () => {
          const p = cells[Math.floor(Math.random() * cells.length)];
          return { x: p.hx, y: p.hy, a: Math.random() * 6.283, v: 7 + Math.random() * 9, ph: Math.random() * 6.283 };
        })
      : [];
    // out-of-focus cells deeper in the tissue
    bokeh = mode === 'hero'
      ? Array.from({ length: narrow ? 7 : 14 }, () => {
          const a = Math.random() * 6.283, d = R * (0.45 + Math.random() * 0.7);
          return { x: cx + Math.cos(a) * d, y: cy + Math.sin(a) * d, r: R * (0.1 + Math.random() * 0.16),
                   st: Math.floor(Math.random() * NSTATES), ph: Math.random() * 6.283, sp: 0.03 + Math.random() * 0.05 };
        })
      : [];
  }

  /** One packing step: every cell eases towards the centre of the room it has,
   *  where "room" is its Voronoi cell clipped to its own reach. Inside the
   *  tissue that evens the packing out; at the edge it lets the sheet spread
   *  only when it is being pushed from within. */
  function relax(k: number) {
    if (cells.length < 3) return;
    const vor = Delaunay.from(cells, (p) => p.hx, (p) => p.hy).voronoi(bounds);
    for (let i = 0; i < cells.length; i++) {
      const p = cells[i];
      const poly = vor.cellPolygon(i);
      if (!poly) continue;
      let a = 0, sx = 0, sy = 0, px = 0, py = 0;
      for (let j = 0; j < poly.length; j++) {
        let dx = poly[j][0] - p.hx, dy = poly[j][1] - p.hy;
        const d = Math.hypot(dx, dy);
        if (d > rmax) { dx *= rmax / d; dy *= rmax / d; }
        if (j) { const cr = px * dy - dx * py; a += cr; sx += (px + dx) * cr; sy += (py + dy) * cr; }
        px = dx; py = dy;
      }
      if (Math.abs(a) < 1e-6) continue;
      p.hx += (sx / (3 * a)) * k;
      p.hy += (sy / (3 * a)) * k;
    }
  }

  function frame(now: number) {
    if (!running) return;
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    step(dt, (now - t0) / 1000);
    draw((now - t0) / 1000);
    if (!reduce && onscreen && !document.hidden) raf = requestAnimationFrame(frame);
    else running = false;
  }

  function step(dt: number, t: number) {
    if (!cells.length) return;

    // camera: slow drift and zoom about the tissue
    if (mode === 'hero') {
      // a slow push-in and pull-back, with a little drift and roll
      cam.s = 1.07 + 0.06 * Math.sin(t * 0.08 - 1.2);
      cam.dx = Math.sin(t * 0.06) * R * 0.035;
      cam.dy = Math.cos(t * 0.045) * R * 0.03;
      cam.r = Math.sin(t * 0.037) * 0.05;
    }
    // cursor in tissue coordinates
    const vx = mouse.x - cx - cam.dx, vy = mouse.y - cy - cam.dy, cr = Math.cos(cam.r), sr = Math.sin(cam.r);
    const mx = (vx * cr + vy * sr) / cam.s + cx, my = (-vx * sr + vy * cr) / cam.s + cy;
    const mr = Math.max(90, (mode === 'hero' ? R : H) * 0.28);

    relax(Math.min(1, dt * 1.6));
    thAge += dt;
    if (thAge > 0.5) { retune(t, 0.25); thAge = 0; }

    // divisions: a cell is picked, its nucleus condenses for a moment, then it splits
    if (Math.random() < cells.length * 0.0011 * dt) {
      const m = cells[Math.floor(Math.random() * cells.length)];
      if (m.divT <= 0 && m.mit <= 0 && alphaAt(m.hx, m.hy) > 0.15) m.divT = 1.6;
    }

    const born: Cell[] = [];
    for (let i = cells.length - 1; i >= 0; i--) {
      const p = cells[i];
      if (!alive(p.hx, p.hy)) { cells.splice(i, 1); continue; }

      // the whole sheet sways together, like tissue in medium
      p.x = p.hx + (vnoise(p.hx * 0.004 + t * 0.05, p.hy * 0.004) - 0.5) * 9;
      p.y = p.hy + (vnoise(p.hx * 0.004, p.hy * 0.004 + t * 0.05 + 40) - 0.5) * 9;

      if (p.divT > 0) {
        p.divT -= dt;
        p.mit = Math.min(1, p.mit + dt * 1.2);
        if (p.divT <= 0) {
          const a = Math.random() * Math.PI, ox = Math.cos(a) * 1.5, oy = Math.sin(a) * 1.5;
          const d = newCell(p.hx + ox, p.hy + oy, p.st);
          d.ov = p.ov; d.ovT = p.ovT; d.c = p.c.slice() as RGB; d.mit = 1; d.x = p.x + ox; d.y = p.y + oy;
          p.hx -= ox; p.hy -= oy; p.mit = 1; p.divT = 0;
          born.push(d);
        }
      } else if (p.mit > 0) {
        p.mit = Math.max(0, p.mit - dt * 0.45);
      }

      // cursor perturbs cells: they hop to a different state for a while, then relax back
      if (mouse.on && p.ovT <= 0 && Math.hypot(p.x - mx, p.y - my) < mr && Math.random() < dt * 3) {
        p.ov = (p.st + 1 + Math.floor(Math.random() * (NSTATES - 1))) % NSTATES;
        p.ovT = 4 + Math.random() * 4;
      }
      if (p.ovT > 0) { p.ovT -= dt; if (p.ovT <= 0) p.ov = -1; }
      // otherwise state follows the slowly drifting spatial field (plasticity over time)
      const next = p.ov >= 0 ? p.ov : stateAt(p.hx, p.hy, t);
      if (next !== p.st) { p.st = next; p.ring = 1; }
      if (p.ring > 0) p.ring = Math.max(0, p.ring - dt * 0.7);
      p.c = mix(p.c, pal.states[p.st], Math.min(1, dt * 1.8));
    }
    if (born.length) cells.push(...born);

    for (const m of immune) {
      m.a += (Math.random() - 0.5) * dt * 3;
      m.x += Math.cos(m.a) * m.v * dt; m.y += Math.sin(m.a) * m.v * dt;
      const ang = Math.atan2(m.y - cy, m.x - cx);
      if (Math.hypot(m.x - cx, m.y - cy) > outline(ang) * 0.8) m.a = ang + Math.PI + (Math.random() - 0.5);
    }
  }

  function draw(t: number) {
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    if (cells.length < 3) return;
    const light = pal.light;

    const hero = mode === 'hero';
    applyCam(g);

    // --- the focal plane: the tissue itself
    const vor = Delaunay.from(cells, (p) => p.x, (p) => p.y).voronoi(bounds);
    const reach = rmax * 1.7;
    g.lineJoin = 'round';
    const xs: number[] = [], ys: number[] = [];
    for (let i = 0; i < cells.length; i++) {
      const p = cells[i];
      const alpha = alphaAt(p.hx, p.hy);
      if (alpha < 0.02) continue;
      const poly = vor.cellPolygon(i);
      if (!poly) continue;

      // membrane outline: the Voronoi cell pulled in a little (intercellular space),
      // limited to the cell's own reach, with every corner rounded off
      const n = poly.length - 1;
      let rsum = 0;
      for (let k = 0; k < n; k++) {
        let dx = poly[k][0] - p.x, dy = poly[k][1] - p.y;
        const d = Math.hypot(dx, dy);
        if (d > reach) { dx *= reach / d; dy *= reach / d; }
        xs[k] = p.x + dx * 0.93; ys[k] = p.y + dy * 0.93;
        rsum += Math.min(d, reach);
      }
      const rad = rsum / n;
      g.beginPath();
      g.moveTo((xs[n - 1] + xs[0]) / 2, (ys[n - 1] + ys[0]) / 2);
      for (let k = 0; k < n; k++) {
        const k2 = (k + 1) % n;
        g.quadraticCurveTo(xs[k], ys[k], (xs[k] + xs[k2]) / 2, (ys[k] + ys[k2]) / 2);
      }
      g.closePath();

      const flash = Math.max(p.ring, p.mit * 0.6);
      // cytoplasm: a domed body lit from the upper left - the same on both themes,
      // so the dark theme shows the tissue itself and not its negative
      const cg = g.createRadialGradient(p.x - rad * 0.35, p.y - rad * 0.4, rad * 0.1, p.x, p.y, rad * 1.25);
      cg.addColorStop(0, rgba(mix(p.c, WHITE, light ? 0.32 : 0.14), (light ? 0.7 : 0.86) * alpha));
      cg.addColorStop(0.55, rgba(p.c, (light ? 0.64 : 0.82) * alpha));
      cg.addColorStop(1, rgba(mix(p.c, BLACK, light ? 0.14 : 0.5), (light ? 0.7 : 0.82) * alpha));
      g.fillStyle = cg;
      g.fill();
      // membrane: a darker rim, flashing when the cell changes state
      g.strokeStyle = rgba(mix(mix(p.c, BLACK, light ? 0.24 : 0.5), WHITE, flash * 0.7), 0.8 * alpha);
      g.lineWidth = 1 + flash * 0.9;
      g.stroke();

      // nucleus: darker than the cytoplasm; condenses and brightens before a division
      const nr = rad * 0.36 * p.ns * (1 - p.mit * 0.22);
      const nxp = p.x + p.nx * rad * 0.35, nyp = p.y + p.ny * rad * 0.35;
      g.beginPath();
      g.ellipse(nxp, nyp, nr, nr * (0.78 + p.mit * 0.2), p.na, 0, 6.2832);
      g.fillStyle = rgba(mix(mix(p.c, BLACK, light ? 0.45 : 0.6), WHITE, p.mit * 0.75), 0.9 * alpha);
      g.fill();
      // a small catch-light on the nucleus
      g.beginPath();
      g.arc(nxp - nr * 0.3, nyp - nr * 0.3, nr * 0.28, 0, 6.2832);
      g.fillStyle = rgba(WHITE, (light ? 0.3 : 0.16) * alpha);
      g.fill();
    }

    // --- lighting, painted only where there is tissue
    const [bx0, by0, bx1, by1] = bounds;
    g.globalCompositeOperation = 'source-atop';
    if (hero) {
      // key light from the upper left, falling off into shadow at the lower right
      const kl = g.createRadialGradient(cx - R * 0.45, cy - R * 0.55, R * 0.1, cx - R * 0.2, cy - R * 0.25, R * 1.75);
      kl.addColorStop(0, rgba(WHITE, light ? 0.2 : 0.13));
      kl.addColorStop(0.4, rgba(WHITE, 0));
      kl.addColorStop(0.6, rgba(BLACK, 0));
      kl.addColorStop(1, rgba(BLACK, light ? 0.3 : 0.62));
      g.fillStyle = kl;
      g.fillRect(bx0, by0, bx1 - bx0, by1 - by0);
    }
    {
      // a soft band of light that sweeps slowly across the sample
      const L = hero ? R * 3.6 : W * 1.3, w = hero ? R * 0.5 : H * 1.1;
      const u = ((t * 0.055 + 0.35) % 1) - 0.5;
      const sx = (hero ? cx : W / 2) + 0.8 * u * L, sy = (hero ? cy : H / 2) + 0.6 * u * L;
      const sw = g.createLinearGradient(sx - 0.8 * w, sy - 0.6 * w, sx + 0.8 * w, sy + 0.6 * w);
      sw.addColorStop(0, rgba(WHITE, 0)); sw.addColorStop(0.5, rgba(WHITE, light ? 0.2 : 0.11)); sw.addColorStop(1, rgba(WHITE, 0));
      g.fillStyle = sw;
      g.fillRect(bx0, by0, bx1 - bx0, by1 - by0);
    }
    g.globalCompositeOperation = 'source-over';

    // --- immune cells crawling over the section
    for (const m of immune) {
      const a = alphaAt(m.x, m.y);
      if (a < 0.05) continue;
      const wob = 1 + 0.12 * Math.sin(t * 3 + m.ph);
      const col = light ? BLACK : WHITE;
      const gr = g.createRadialGradient(m.x, m.y, 0, m.x, m.y, 9);
      gr.addColorStop(0, rgba(col, (light ? 0.38 : 0.26) * a)); gr.addColorStop(1, rgba(col, 0));
      g.fillStyle = gr;
      g.beginPath(); g.arc(m.x, m.y, 9, 0, 6.2832); g.fill();
      g.fillStyle = rgba(col, (light ? 0.9 : 0.8) * a);
      g.beginPath(); g.ellipse(m.x, m.y, 3.1 * wob, 3.1 / wob, m.a, 0, 6.2832); g.fill();
    }

    // --- behind the tissue: a backlight (dark) or a cast shadow (light), then
    // out-of-focus cells deeper in the sample, drifting with parallax
    g.globalCompositeOperation = 'destination-over';
    if (hero) {
      const ox = light ? R * 0.07 : 0, oy = light ? R * 0.1 : 0;
      const bl = g.createRadialGradient(cx + ox, cy + oy, R * 0.55, cx + ox, cy + oy, R * 1.3);
      const bc = light ? BLACK : pal.states[2];
      bl.addColorStop(0, rgba(bc, light ? 0.16 : 0.22)); bl.addColorStop(1, rgba(bc, 0));
      g.fillStyle = bl;
      g.fillRect(bx0, by0, bx1 - bx0, by1 - by0);
    }
    for (let i = 0; i < bokeh.length; i++) {
      const b = bokeh[i];
      if (i % 3 === 0) continue; // every third one floats in front instead (below)
      const px = b.x + Math.sin(t * b.sp + b.ph) * R * 0.05 - cam.dx * 1.5;
      const py = b.y + Math.cos(t * b.sp * 0.8 + b.ph) * R * 0.05 - cam.dy * 1.5;
      const col = pal.states[b.st];
      const a = (light ? 0.1 : 0.12) * (0.7 + 0.3 * Math.sin(t * 0.2 + b.ph));
      const gr = g.createRadialGradient(px, py, 0, px, py, b.r);
      gr.addColorStop(0, rgba(col, a)); gr.addColorStop(0.55, rgba(col, a * 0.6)); gr.addColorStop(1, rgba(col, 0));
      g.fillStyle = gr;
      g.beginPath(); g.arc(px, py, b.r, 0, 6.2832); g.fill();
    }
    g.globalCompositeOperation = 'source-over';

    // --- in front of the focal plane: a few large, very soft discs passing the lens
    for (let i = 0; i < bokeh.length; i += 3) {
      const b = bokeh[i];
      const px = b.x + Math.sin(t * b.sp * 1.6 + b.ph) * R * 0.22 + cam.dx * 3;
      const py = b.y + Math.cos(t * b.sp * 1.3 + b.ph) * R * 0.16 + cam.dy * 3;
      const col = light ? mix(pal.states[b.st], WHITE, 0.3) : pal.states[b.st];
      const a = (light ? 0.13 : 0.1) * (0.6 + 0.4 * Math.sin(t * 0.15 + b.ph));
      const r = b.r * 1.5;
      const gr = g.createRadialGradient(px, py, 0, px, py, r);
      gr.addColorStop(0, rgba(col, a * 0.8)); gr.addColorStop(0.8, rgba(col, a)); gr.addColorStop(1, rgba(col, 0));
      g.fillStyle = gr;
      g.beginPath(); g.arc(px, py, r, 0, 6.2832); g.fill();
    }

    // --- glow: a faint bloom, as light scatters in the sample (dark backgrounds only).
    // Painted as a tiny light map of the cells and stretched over the frame, which
    // blurs it for free - far cheaper than blurring the frame itself.
    if (!light && gg) {
      const q = glow.width / W;
      gg.setTransform(1, 0, 0, 1, 0, 0);
      gg.clearRect(0, 0, glow.width, glow.height);
      gg.setTransform(q, 0, 0, q, 0, 0);
      applyCam(gg);
      const gr = cellSize * 0.5;
      for (const p of cells) {
        const alpha = alphaAt(p.hx, p.hy);
        if (alpha < 0.05) continue;
        gg.fillStyle = rgba(mix(p.c, WHITE, p.mit * 0.6), (0.5 + p.mit * 0.5) * alpha);
        gg.beginPath(); gg.arc(p.x, p.y, gr * (1 + p.mit * 0.5), 0, 6.2832); gg.fill();
      }
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.globalCompositeOperation = 'lighter';
      g.globalAlpha = 0.13;
      g.imageSmoothingEnabled = true;
      g.drawImage(glow, 0, 0, W, H);
      g.globalAlpha = 1;
      g.globalCompositeOperation = 'source-over';
    }
  }

  function start() {
    if (running || reduce) return;
    running = true; last = performance.now();
    raf = requestAnimationFrame(frame);
  }
  const still = () => { step(0, 0); draw(0); };

  // ---- wiring ----
  const onMove = (e: PointerEvent) => {
    const r = canvas.getBoundingClientRect();
    mouse.x = e.clientX - r.left; mouse.y = e.clientY - r.top; mouse.on = true;
  };
  const onLeave = () => { mouse.on = false; };
  const ro = new ResizeObserver(() => {
    if (host.clientWidth === W && host.clientHeight === H) return;
    build(); if (reduce) still();
  });
  const io = new IntersectionObserver(([e]) => { onscreen = e.isIntersecting; if (onscreen) start(); });
  const mo = new MutationObserver(() => { pal = readPalette(); if (reduce) still(); });
  const onVis = () => { if (!document.hidden) start(); };

  host.addEventListener('pointermove', onMove);
  host.addEventListener('pointerleave', onLeave);
  document.addEventListener('visibilitychange', onVis);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  ro.observe(host);
  io.observe(host);

  t0 = performance.now();
  build();
  if (reduce) still();
  else {
    // opening shot: the sample comes into focus
    canvas.style.filter = 'blur(14px)'; canvas.style.opacity = '0';
    start();
    requestAnimationFrame(() => requestAnimationFrame(() => {
      canvas.style.transition = 'filter 2.4s cubic-bezier(.2,.7,.2,1), opacity 1.4s ease';
      canvas.style.filter = 'blur(0px)'; canvas.style.opacity = '';
      setTimeout(() => { canvas.style.transition = ''; canvas.style.filter = ''; }, 2600);
    }));
  }

  return () => {
    running = false; cancelAnimationFrame(raf);
    ro.disconnect(); io.disconnect(); mo.disconnect();
    host.removeEventListener('pointermove', onMove);
    host.removeEventListener('pointerleave', onLeave);
    document.removeEventListener('visibilitychange', onVis);
  };
}
