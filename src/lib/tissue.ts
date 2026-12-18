/**
 * Tissue animation: living tissue filmed through a microscope.
 *
 * Rendered per pixel on the GPU (WebGL2) rather than drawn as shapes, so cells
 * are lit bodies instead of outlined polygons:
 *   - every cell is a soft dome with a nucleus, lit by a key light, with a wet
 *     highlight, light bleeding through its thin edge and shadow pooling in
 *     the gaps between cells (there are no drawn outlines);
 *   - a shallow depth of field: the middle of the sample is sharp and the rest
 *     melts into colour;
 *   - a slow camera move, a light sweep, soft discs passing the lens and film grain.
 *
 * Each cell occupies one of four generic tumour cell states and drifts between
 * them over time (plasticity); the cursor perturbs nearby cells. The shares of
 * the four states are held steady by re-deriving the cut points on the state
 * field as it drifts.
 *
 *  - hero   : a tissue blob on the right of the viewport, with immune cells
 *  - banner : a wide strip of tissue fading in from the right, behind page titles
 *
 * State colours come from the --state-1..4 CSS tokens. Without WebGL2 the
 * Canvas 2D renderer in tissue2d.ts is used instead.
 */
export type TissueMode = 'hero' | 'banner';
type RGB = [number, number, number];

const NOISE_N = 64;
const N_IMMUNE = 10;
// Share of the visible tissue in each state: mostly purple, then cyan, red and
// least yellow. Field order is yellow < red < purple < cyan.
const STATE_SHARES = [0.1, 0.16, 0.43];

// ---- the state field: a tiling lattice of random values, shared with the shader
const LATTICE = new Float32Array(NOISE_N * NOISE_N);
{
  let s = 7;
  const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < LATTICE.length; i++) LATTICE[i] = Math.round(rnd() * 255) / 255;
}
/** Bilinear lookup with wrap, matching a LINEAR/REPEAT texture read at lattice coords. */
function lattice(x: number, y: number) {
  x -= 0.5; y -= 0.5;
  const xi = Math.floor(x), yi = Math.floor(y), u = x - xi, v = y - yi;
  const at = (i: number, j: number) => LATTICE[((j % NOISE_N + NOISE_N) % NOISE_N) * NOISE_N + ((i % NOISE_N + NOISE_N) % NOISE_N)];
  return (at(xi, yi) * (1 - u) + at(xi + 1, yi) * u) * (1 - v) + (at(xi, yi + 1) * (1 - u) + at(xi + 1, yi + 1) * u) * v;
}
const field = (x: number, y: number, t: number) =>
  lattice(x * 0.006 + 10 + t * 0.014, y * 0.006 + 10 - t * 0.011) * 0.7 + lattice(x * 0.02, y * 0.02) * 0.3;

function parseColour(v: string, fallback: RGB): RGB {
  const m = v.trim().match(/^#([0-9a-f]{6})$/i);
  if (!m) return fallback;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function readPalette() {
  const cs = getComputedStyle(document.documentElement);
  const fallback: RGB[] = [[195, 160, 113], [152, 85, 88], [104, 94, 170], [79, 179, 201]];
  return {
    states: fallback.map((f, i) => parseColour(cs.getPropertyValue(`--state-${i + 1}`), f)),
    light: document.documentElement.getAttribute('data-theme') === 'light',
  };
}

const VERT = `#version 300 es
in vec2 aPos;
void main() { gl_Position = vec4(aPos, 0.0, 1.0); }`;

const FRAG = `#version 300 es
precision highp float;
uniform vec2 uRes;        // canvas size, css px
uniform float uDpr, uTime, uCell, uR, uLight, uHero, uNarrow;
uniform vec2 uCentre;     // tissue centre, css px
uniform vec4 uCam;        // scale, roll, dx, dy
uniform vec3 uTh;         // cut points on the state field
uniform vec3 uCol[4];     // state colours, 0..1
uniform vec3 uMouse;      // x, y in tissue px, strength 0..1
uniform vec3 uImm[${N_IMMUNE}];    // immune cells: x, y in tissue px, phase
uniform sampler2D uNoise;
out vec4 o;

float h1(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
vec2 h2(vec2 p) {
  return fract(sin(vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)))) * 43758.5453);
}
float nz(vec2 p) { return texture(uNoise, p / ${NOISE_N}.0).r; }
// the same lattice read with smooth interpolation, for shapes that must not crease
float nzs(vec2 p) {
  vec2 q = p - 0.5, i = floor(q), f = q - i;
  return nz(i + 0.5 + f * f * (3.0 - 2.0 * f));
}
// stroma runs through the tumour in thin winding bands
float stromaAt(vec2 px) { return nzs(px * 0.0042 + 30.0); }
float fieldAt(vec2 px) {
  return nz(px * 0.006 + vec2(10.0 + uTime * 0.014, 10.0 - uTime * 0.011)) * 0.7 + nz(px * 0.02) * 0.3;
}
// where a cell sits inside its lattice square: it jostles slowly, like packed tissue
vec2 siteOf(vec2 g) {
  vec2 h = h2(g);
  return 0.5 + 0.27 * sin(uTime * (0.1 + 0.16 * h.yx) + 6.2832 * h);
}
// colour of the cell living in lattice square g
// cells sit on a sheared (hexagonal) lattice, as packed epithelium does
vec2 toWorld(vec2 l) { return vec2(l.x + 0.5 * l.y, 0.866 * l.y); }
// what lives in lattice square g: 0 a tumour cell, 1 a stromal cell, 2 an immune cell
float cellType(vec2 g) {
  if (abs(stromaAt(toWorld(g + 0.5) * uCell) - 0.5) < 0.04) return h1(g + 21.4) < 0.22 ? 2.0 : 1.0;
  return h1(g + 13.7) < 0.035 ? 2.0 : 0.0;
}
vec3 cellColour(vec2 g, vec2 site) {
  float typ = cellType(g);
  if (typ > 1.5) return mix(vec3(0.6, 0.6, 0.62), vec3(0.74, 0.74, 0.78), uLight) * (0.9 + 0.2 * h1(g + 1.7));
  if (typ > 0.5) return mix(vec3(0.42, 0.36, 0.36), vec3(0.72, 0.64, 0.63), uLight) * (0.85 + 0.3 * h1(g + 1.7));
  vec2 px = toWorld(g + site) * uCell;
  float f = fieldAt(px);
  // the cursor pushes nearby cells into other states
  float mr = max(90.0, uR * 0.3);
  f += uMouse.z * smoothstep(mr, mr * 0.25, length(px - uMouse.xy)) * (h1(g + 7.3) - 0.5) * 0.7;
  float w = 0.012;
  vec3 c = uCol[0];
  c = mix(c, uCol[1], smoothstep(uTh.x - w, uTh.x + w, f));
  c = mix(c, uCol[2], smoothstep(uTh.y - w, uTh.y + w, f));
  c = mix(c, uCol[3], smoothstep(uTh.z - w, uTh.z + w, f));
  c = mix(vec3(dot(c, vec3(0.3, 0.55, 0.15))), c, mix(0.9, 0.8, uLight));
  return c * (0.9 + 0.2 * h1(g + 1.7));
}

void main() {
  vec2 frag = vec2(gl_FragCoord.x, uRes.y * uDpr - gl_FragCoord.y) / uDpr;
  // camera
  vec2 q = frag - uCentre - uCam.zw;
  float cr = cos(uCam.y), sr = sin(uCam.y);
  vec2 p = vec2(q.x * cr + q.y * sr, -q.x * sr + q.y * cr) / uCam.x;   // tissue px, centre at 0
  vec2 uv = p / uCell;
  // bend space a little so cell borders curve instead of running straight
  uv += 0.34 * (vec2(nzs(uv * 0.55 + 3.0), nzs(uv * 0.55 + 17.0)) - 0.5)
      + 0.26 * (vec2(nzs(uv * 1.35 + 41.0), nzs(uv * 1.35 + 59.0)) - 0.5);

  vec3 L = normalize(vec3(-0.55, -0.68, 0.62));
  float amb = mix(0.24, 0.44, uLight), key = mix(0.8, 0.64, uLight);
  // ---- where the tissue is, and how sharply it is in focus
  float rim, alpha, blur;
  vec2 pn = p / uR;
  if (uHero > 0.5) {
    float ang = atan(p.y, p.x);
    rim = length(p) / (uR * (0.86 + 0.28 * nz(vec2(cos(ang), sin(ang)) * 1.3 + 5.0)));
    alpha = smoothstep(1.04, 0.7, rim);
    // the focal plane is tilted: the upper left stays sharp, the lower right falls away
    blur = smoothstep(0.42, 1.0, rim * 0.82 + 0.3 * dot(pn, vec2(0.6, 0.8)));
  } else {
    float fx = smoothstep(0.0, 1.0, (frag.x / uRes.x - mix(0.38, 0.05, uNarrow)) * mix(2.0, 1.6, uNarrow));
    float fy = smoothstep(0.0, 1.0, min(frag.y, uRes.y - frag.y) / (uRes.y * 0.35));
    float fr = smoothstep(0.0, 1.0, (uRes.x - frag.x) / (uRes.x * 0.1));
    alpha = fx * fy * fr;
    rim = 1.0 - alpha;
    blur = smoothstep(0.75, 0.15, alpha);
    pn = (frag - uRes * vec2(0.7, 0.5)) / uRes.y * 0.3;   // gentler light falloff along the strip
  }
  // everything below is the costly part, so it runs only where there is tissue to see
  vec3 sharp = vec3(0.0), soft = vec3(0.0);
  if (alpha > 0.002) {
    // ---- which cell is this pixel in, and how far from its edge
    vec2 lat = vec2(uv.x - uv.y * 0.57735, uv.y * 1.1547);
    vec2 gi = floor(lat), gf = lat - gi;
    vec2 mg = vec2(0.0), mr = vec2(0.0);
    float md = 8.0;
    float softW = 0.0;
    for (int j = -2; j <= 2; j++) for (int i = -2; i <= 2; i++) {
      vec2 g = vec2(float(i), float(j));
      vec2 s = siteOf(gi + g);
      vec2 r = toWorld(g + s - gf);
      float d = dot(r, r);
      if (abs(i) <= 1 && abs(j) <= 1) { float w = exp(-d * 2.6); soft += w * cellColour(gi + g, s); softW += w; }
      if (d < md) { md = d; mr = r; mg = g; }
    }
    float edge = 8.0, typ = 0.0;
    vec2 sdir = vec2(1.0, 0.0);
    for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
      vec2 g = mg + vec2(float(i), float(j));
      vec2 r = toWorld(g + siteOf(gi + g) - gf);
      if (dot(mr - r, mr - r) > 0.00001) edge = min(edge, dot(0.5 * (mr + r), normalize(r - mr)));
    }
    // round the corners off: a cell is also limited by its own reach from its centre
    {
      vec2 id0 = gi + mg;
      typ = cellType(id0);
      float reach, k = 0.34;
      if (typ > 1.5) {
        reach = 0.36 - length(mr);                               // immune: small and round
      } else if (typ > 0.5) {
        // stromal: a spindle lying along its band
        vec2 c0 = toWorld(id0 + 0.5) * uCell;
        vec2 gr = vec2(stromaAt(c0 + vec2(6.0, 0.0)) - stromaAt(c0 - vec2(6.0, 0.0)),
                       stromaAt(c0 + vec2(0.0, 6.0)) - stromaAt(c0 - vec2(0.0, 6.0)));
        sdir = normalize(vec2(-gr.y, gr.x) + 1e-5);
        reach = 0.6 - length(vec2(dot(mr, sdir) * 0.6, dot(mr, vec2(-sdir.y, sdir.x)) * 2.0));
      } else {
        // tumour: each cell its own size, with an uneven outline
        float an = atan(mr.y, mr.x);
        reach = 0.5 + 0.15 * h1(id0 + 2.2) + 0.05 * sin(an * 3.0 + 6.28 * h1(id0 + 4.4)) + 0.03 * sin(an * 5.0 + 6.28 * h1(id0 + 6.6))
              - length(mr);
      }
      float hh = clamp(0.5 + 0.5 * (reach - edge) / k, 0.0, 1.0);
      edge = mix(reach, edge, hh) - k * hh * (1.0 - hh);
    }
    vec2 id = gi + mg;
    vec3 base = cellColour(id, siteOf(id));
    soft /= softW;

    // ---- shape: a dome for the cell body, a second bump for the nucleus
    float body = smoothstep(0.0, 0.05, edge);
    float dome = 1.0 - pow(1.0 - clamp(edge / 0.36, 0.0, 1.0), 2.0);
    dome = dome * dome * (3.0 - 2.0 * dome);
    vec2 hn = h2(id + 3.1);
    // occasionally a cell is in mitosis: its nucleus condenses, brightens and stretches
    float mph = fract(uTime * 0.035 + h1(id + 9.2) * 6.0);
    float mit = (typ < 0.5 && h1(id + 5.5) > 0.82) ? smoothstep(0.0, 0.03, mph) * smoothstep(0.1, 0.06, mph) : 0.0;
    float na = hn.x * 6.2832;
    vec2 nv = -mr - (hn - 0.5) * 0.16;                       // from the nucleus centre to this pixel
    nv = vec2(nv.x * cos(na) + nv.y * sin(na), -nv.x * sin(na) + nv.y * cos(na));
    nv.y *= 1.25 + mit * 0.9;
    float nd = length(nv) / (0.23 + 0.05 * hn.y);
    if (typ > 1.5) nd = length(mr) / 0.27;                                    // immune: mostly nucleus
    else if (typ > 0.5) nd = length(vec2(dot(mr, sdir) * 0.75, dot(mr, vec2(-sdir.y, sdir.x)) * 2.6)) / 0.2;
    float nuc = smoothstep(1.0, 0.15, nd);
    float grainy = nz(uv * 9.0 + id * 3.7) - 0.5;             // texture inside the cell
    float H = (dome * 0.42 + nuc * 0.16) * (typ > 0.5 && typ < 1.5 ? 0.6 : 1.0) + grainy * 0.03 * body;

    // ---- lighting
    vec2 gs = vec2(dFdx(H), -dFdy(H)) * uCell * uDpr * uCam.x;
    vec3 n = normalize(vec3(-gs * mix(1.15, 0.8, uLight), 1.0));
    float diff = max(dot(n, L), 0.0);
    float spec = pow(max(dot(n, normalize(L + vec3(0.0, 0.0, 1.0))), 0.0), 26.0);

    vec3 alb = base * (1.0 + grainy * 0.22);
    alb = mix(alb, alb * (typ > 1.5 ? 0.42 : mix(0.5, 0.52, uLight)) * (typ > 1.5 ? vec3(0.8, 0.82, 1.0) : vec3(1.0)), nuc);          // nucleus: denser, darker
    alb = mix(alb, mix(base, vec3(1.0), 0.55), nuc * mit * 0.85);      // ...and bright in mitosis
    float ao = mix(0.5, 1.0, smoothstep(0.0, 0.2, edge));
    vec3 lit = alb * (amb + key * (0.25 + 0.75 * diff)) * ao;
    lit += base * 0.22 * pow(1.0 - dome, 2.0) * body;                    // light through the thin rim
    lit += spec * mix(0.1, 0.05, uLight) * body;
    vec3 gap = soft * mix(0.24, 0.4, uLight);                          // shadowed space between cells
    sharp = mix(gap, lit, body);
  }
  vec3 col = mix(sharp, soft * (amb + key * 0.62), blur);

  // ---- immune cells: small pale bodies crawling over the section
  for (int k = 0; k < ${N_IMMUNE}; k++) {
    vec3 im = uImm[k];
    if (im.z < -50.0) continue;
    float rr = uCell * (0.17 + 0.025 * sin(uTime * 2.2 + im.z));
    vec2 dv = (p - im.xy) / rr;
    float dd = length(dv);
    col *= 1.0 - 0.45 * smoothstep(1.7, 0.5, length(dv - vec2(0.35, 0.45))) * (1.0 - blur);
    if (dd < 1.0) {
      vec3 sn = vec3(dv, sqrt(1.0 - dd * dd));
      vec3 sc = mix(vec3(0.66, 0.64, 0.6), vec3(0.2, 0.19, 0.2), uLight)
              * (amb + key * (0.3 + 0.7 * max(dot(sn, L), 0.0)))
              + pow(max(dot(sn, normalize(L + vec3(0.0, 0.0, 1.0))), 0.0), 30.0) * 0.4;
      col = mix(col, sc, smoothstep(1.0, 0.8, dd) * (1.0 - blur * 0.8));
    }
  }

  // ---- the shot: key light falling off across the sample, and a slow sweep of light
  float fall = dot(pn, vec2(0.6, 0.78));
  col *= 1.0 - mix(0.6, 0.26, uLight) * smoothstep(-0.5, 1.15, fall);
  col += col * 0.22 * smoothstep(0.7, -0.9, fall);
  float sw = dot(pn, vec2(0.8, 0.6)) - (fract(uTime * 0.045 + 0.3) * 3.4 - 1.7);
  col += col * 0.42 * exp(-sw * sw / 0.1);
  col += (h1(gl_FragCoord.xy + fract(uTime) * 91.7) - 0.5) * mix(0.055, 0.04, uLight);   // film grain

  // ---- behind the tissue: a backlight on dark, a cast shadow on light
  vec3 rgb = col * alpha;
  float a = alpha;
  if (uHero > 0.5) {
    if (uLight < 0.5) {
      float halo = 0.2 * exp(-pow(max(rim - 0.72, 0.0) / 0.3, 2.0));
      rgb += uCol[2] * halo * (1.0 - a); a += halo * (1.0 - a);
    } else {
      float ang2 = atan(p.y - uR * 0.09, p.x - uR * 0.06);
      float rim2 = length(p - uR * vec2(0.06, 0.09)) / (uR * (0.86 + 0.28 * nz(vec2(cos(ang2), sin(ang2)) * 1.3 + 5.0)));
      float sh = 0.2 * smoothstep(1.2, 0.55, rim2);
      a += sh * (1.0 - a);
    }
    // ---- in front of the lens: a few large soft discs drifting through the shot
    for (int k = 0; k < 5; k++) {
      vec2 hk = h2(vec2(float(k) * 3.7 + 1.0, 4.2));
      vec2 c = (hk - 0.5) * 2.3 * uR
             + uR * 0.25 * vec2(sin(uTime * (0.05 + 0.04 * hk.y) + hk.x * 6.28), cos(uTime * (0.04 + 0.05 * hk.x) + hk.y * 6.28))
             + uCam.zw * 3.0;
      float br = uR * (0.14 + 0.16 * hk.x);
      float dk = length(p - c) / br;
      float disc = smoothstep(1.0, 0.82, dk) * (0.75 + 0.25 * smoothstep(0.6, 0.98, dk));
      disc *= mix(0.055, 0.07, uLight) * (0.6 + 0.4 * sin(uTime * 0.13 + hk.x * 9.0));
      vec3 dc = uCol[int(mod(float(k) + 2.0, 4.0))];
      rgb = rgb * (1.0 - disc * uLight) + mix(dc, mix(dc, vec3(1.0), 0.35), uLight) * disc;
      a = a + disc * (1.0 - a);
    }
  }
  o = vec4(rgb, a);
}`;

export function mountTissue(canvas: HTMLCanvasElement, mode: TissueMode = 'hero'): () => void {
  const host = canvas.parentElement as HTMLElement;
  const gl = canvas.getContext('webgl2', { premultipliedAlpha: true, antialias: false, alpha: true });
  let prog: WebGLProgram | null = null;
  if (gl) {
    const compile = (type: number, src: string) => {
      const sh = gl.createShader(type)!;
      gl.shaderSource(sh, src); gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) { console.warn(gl.getShaderInfoLog(sh)); return null; }
      return sh;
    };
    const vs = compile(gl.VERTEX_SHADER, VERT), fs = compile(gl.FRAGMENT_SHADER, FRAG);
    if (vs && fs) {
      prog = gl.createProgram()!;
      gl.attachShader(prog, vs); gl.attachShader(prog, fs); gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) { console.warn(gl.getProgramInfoLog(prog)); prog = null; }
    }
  }
  if (!gl || !prog) {
    // no WebGL2: hand over to the Canvas 2D renderer on a fresh canvas
    let stop = () => {};
    const c2 = canvas.cloneNode(false) as HTMLCanvasElement;
    canvas.replaceWith(c2);
    import('./tissue2d').then((m) => { stop = m.mountTissue2d(c2, mode); });
    return () => stop();
  }

  gl.useProgram(prog);
  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(prog, 'aPos');
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, NOISE_N, NOISE_N, 0, gl.RED, gl.UNSIGNED_BYTE,
    Uint8Array.from(LATTICE, (v) => Math.round(v * 255)));
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);

  const U = (n: string) => gl.getUniformLocation(prog!, n);
  const u = {
    res: U('uRes'), dpr: U('uDpr'), time: U('uTime'), cell: U('uCell'), R: U('uR'), light: U('uLight'),
    hero: U('uHero'), narrow: U('uNarrow'), centre: U('uCentre'), cam: U('uCam'), th: U('uTh'),
    col: U('uCol'), mouse: U('uMouse'), imm: U('uImm'), noise: U('uNoise'),
  };
  gl.uniform1i(u.noise, 0);

  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const hero = mode === 'hero';
  let pal = readPalette();
  let W = 0, H = 0, dpr = 1, cx = 0, cy = 0, R = 1, cell = 30, narrow = false;
  const th = [0.35, 0.42, 0.56];
  let thAge = 1e9;
  const cam = { s: 1, r: 0, dx: 0, dy: 0 };
  const mouse = { x: 0, y: 0, on: false, k: 0, tx: 0, ty: 0 };
  const imm = Array.from({ length: N_IMMUNE }, () => ({ x: 0, y: 0, a: 0, v: 0, ph: 0 }));
  const immData = new Float32Array(N_IMMUNE * 3);
  let raf = 0, last = 0, running = false, onscreen = true;
  const t0 = performance.now();

  function build() {
    W = host.clientWidth; H = host.clientHeight;
    if (!W || !H) return;
    // per-pixel lighting is the cost here, so cap the density on big hi-dpi screens
    // (the depth of field and grain hide a slightly soft image far better than a slow one)
    dpr = Math.max(0.75, Math.min(window.devicePixelRatio || 1, 1.5, Math.sqrt(1.0e6 / (W * H))));
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    gl!.viewport(0, 0, canvas.width, canvas.height);
    narrow = W < 700;
    if (hero) {
      // narrow screens: text on top, tissue anchored in its own area at the bottom
      const mid = !narrow && W < 1150;   // laptop-ish widths: keep the tissue clear of the text
      R = narrow ? Math.min(W * 0.4, 150) : Math.min(W * (mid ? 0.24 : 0.27), H * 0.4);
      cx = narrow ? W * 0.5 : W * (mid ? 0.73 : 0.68);
      cy = narrow ? H - R * 1.15 - 56 : H * 0.5;
      cell = R / 10.5;
    } else {
      cx = W / 2; cy = H / 2; R = Math.max(W, H);
      cell = narrow ? 26 : 32;
    }
    for (const m of imm) {
      const a = Math.random() * 6.283, d = Math.sqrt(Math.random()) * R * 0.6;
      m.x = Math.cos(a) * d; m.y = Math.sin(a) * d; m.a = Math.random() * 6.283;
      m.v = 6 + Math.random() * 8; m.ph = Math.random() * 6.283;
    }
    retune(0, 1);
  }

  /** Re-derive the cut points so the visible cells split by STATE_SHARES. */
  function retune(t: number, blend: number) {
    const f: number[] = [];
    for (let i = 0; i < 360; i++) {
      // deterministic scatter over the visible tissue, in tissue px (centre at 0)
      const a = i * 2.39996, r = Math.sqrt((i + 0.5) / 360);
      const x = hero ? Math.cos(a) * r * R * 0.85 : (narrow ? r * Math.cos(a) * 0.45 : 0.24 + r * Math.cos(a) * 0.24) * W - cam.dx;
      const y = hero ? Math.sin(a) * r * R * 0.85 : r * Math.sin(a) * 0.5 * H;
      f.push(field(x, y, t));
    }
    f.sort((p, q) => p - q);
    let cum = 0;
    for (let i = 0; i < 3; i++) {
      cum += STATE_SHARES[i];
      th[i] += (f[Math.floor(cum * f.length)] - th[i]) * blend;
    }
  }

  function render(t: number, dt: number) {
    if (!W || !H) return;
    if (hero) {
      // a slow push-in and pull-back, with a little drift and roll
      cam.s = 1.08 + 0.07 * Math.sin(t * 0.08 - 1.2);
      cam.dx = Math.sin(t * 0.06) * R * 0.035;
      cam.dy = Math.cos(t * 0.045) * R * 0.03;
      cam.r = Math.sin(t * 0.037) * 0.06;
    } else {
      cam.dx = t * 2.2; // the strip tracks slowly sideways
    }
    thAge += dt;
    if (thAge > 0.5) { retune(t, 0.2); thAge = 0; }

    // the cursor's influence eases in and out, and trails the pointer a little
    mouse.k += ((mouse.on ? 1 : 0) - mouse.k) * Math.min(1, dt * 1.6);
    const vx = mouse.tx - cx - cam.dx, vy = mouse.ty - cy - cam.dy, cr = Math.cos(cam.r), sr = Math.sin(cam.r);
    const mx = (vx * cr + vy * sr) / cam.s, my = (-vx * sr + vy * cr) / cam.s;
    mouse.x += (mx - mouse.x) * Math.min(1, dt * 5); mouse.y += (my - mouse.y) * Math.min(1, dt * 5);

    for (let i = 0; i < N_IMMUNE; i++) {
      const m = imm[i];
      const shown = hero && i < (narrow ? 5 : N_IMMUNE);
      if (shown) {
        m.a += (Math.random() - 0.5) * dt * 3;
        m.x += Math.cos(m.a) * m.v * dt; m.y += Math.sin(m.a) * m.v * dt;
        if (Math.hypot(m.x, m.y) > R * 0.62) m.a = Math.atan2(m.y, m.x) + Math.PI + (Math.random() - 0.5);
      }
      immData[i * 3] = m.x; immData[i * 3 + 1] = m.y; immData[i * 3 + 2] = shown ? m.ph : -100;
    }

    const g = gl!;
    g.uniform2f(u.res, W, H); g.uniform1f(u.dpr, dpr); g.uniform1f(u.time, t);
    g.uniform1f(u.cell, cell); g.uniform1f(u.R, R); g.uniform1f(u.light, pal.light ? 1 : 0);
    g.uniform1f(u.hero, hero ? 1 : 0); g.uniform1f(u.narrow, narrow ? 1 : 0);
    g.uniform2f(u.centre, cx, cy); g.uniform4f(u.cam, cam.s, cam.r, cam.dx, cam.dy);
    g.uniform3f(u.th, th[0], th[1], th[2]);
    g.uniform3fv(u.col, pal.states.flatMap((c) => c.map((v) => v / 255)));
    g.uniform3f(u.mouse, mouse.x, mouse.y, mouse.k);
    g.uniform3fv(u.imm, immData);
    g.clearColor(0, 0, 0, 0); g.clear(g.COLOR_BUFFER_BIT);
    g.drawArrays(g.TRIANGLES, 0, 3);
  }

  function frame(now: number) {
    if (!running) return;
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    render((now - t0) / 1000, dt);
    if (onscreen && !document.hidden) raf = requestAnimationFrame(frame);
    else running = false;
  }
  function start() {
    if (running || reduce) return;
    running = true; last = performance.now();
    raf = requestAnimationFrame(frame);
  }
  const still = () => render(20, 0);

  // ---- wiring ----
  const onMove = (e: PointerEvent) => {
    const r = canvas.getBoundingClientRect();
    mouse.tx = e.clientX - r.left; mouse.ty = e.clientY - r.top; mouse.on = true;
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
