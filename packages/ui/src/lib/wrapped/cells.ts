/**
 * The projects slide's cell chart: one cell per project, its area following its share. A short physics run packs the
 * cells into a cluster once; each cell is drawn as its circle cut by the power bisectors with its neighbours, over a
 * gooey membrane. After the layout only the radii and the membrane's flood move.
 *
 * World units are stage units (px / U), so the cluster keeps its look on every screen size.
 */

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface CellLayout {
  /** Centres and radii, in world units. */
  nodes: { x: number; y: number; r: number }[];
  /** World to stage: `stage = cam.x + world * cam.s`, in the fit box's units. */
  cam: { s: number; x: number; y: number };
}

export interface CellSpec {
  fill: string;
  ink: string;
  /** A private repository's diagonal lines: their colour and opacity. */
  hatch?: [string, number] | null;
  label: string;
  share: string;
  /** A favicon data URI, drawn on a chip above the label of a big enough cell. */
  fav?: string | null;
  /** Drawn by the story as a block, so only its membrane is drawn here. */
  ghost?: boolean;
}

const GAP = 4,
  PAD = 12,
  RIM = 2,
  MIN_R = 18,
  DENSITY = 0.74,
  GRAVITY = 0.016,
  EXP = 0.42,
  SQUISH = 0.1,
  ANGLES = 32,
  SMOOTH = 2,
  GOO = 10,
  TAU = 96; // ms; a radius closes 16% of its distance per 60 Hz frame

const ANGLE_COS = /*#__PURE__*/ (() => {
  const out = new Float64Array(ANGLES);
  for (let i = 0; i < ANGLES; i++) out[i] = Math.cos((i / ANGLES) * Math.PI * 2);
  return out;
})();

const ANGLE_SIN = /*#__PURE__*/ (() => {
  const out = new Float64Array(ANGLES);
  for (let i = 0; i < ANGLES; i++) out[i] = Math.sin((i / ANGLES) * Math.PI * 2);
  return out;
})();

/** `list[i]`; an index outside the list is a RangeError, not an undefined to trip over later. */
function at<T>(list: readonly T[], i: number): T {
  const v = list[i];
  if (v === undefined) throw new RangeError(`index ${i} is outside 0..${list.length - 1}`);
  return v;
}

const VERLET_MARGIN = 48;
const VERLET_TRIGGER2 = 12 * 12; // rebuild when any cell moves 12 units from its reference; leaves 24 units of headroom
const MAX_VEL2 = 14 * 14;
const STOP_VEL2 = 0.04 * 0.04;

/**
 * Packs one cell per value around the fit box's centre, the first at the middle. Neighbours press into each other a
 * little, except into the `hard` cell, which stays a whole circle so a round block can stand in for it.
 */
export function layoutCells(values: number[], fit: Box, hard = 0): CellLayout {
  const n = values.length;
  const x = new Float64Array(n);
  const y = new Float64Array(n);
  const px = new Float64Array(n);
  const py = new Float64Array(n);
  const vx = new Float64Array(n);
  const vy = new Float64Array(n);
  const r = new Float64Array(n);

  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const raw = Math.max(values[i]!, 0) ** EXP;
    r[i] = raw;
    sumSq += raw * raw;
  }
  const R = Math.sqrt(sumSq / DENSITY) || 1,
    k = (Math.min(fit.w, fit.h) / 2 - PAD - 4) / R,
    gx = fit.x + fit.w / 2,
    gy = fit.y + fit.h / 2;

  for (let j = 0; j < n; j++) {
    const a = j * 2.39996,
      d = Math.sqrt(j) * R * k * 0.3;
    x[j] = px[j] = gx + Math.cos(a) * d;
    y[j] = py[j] = gy + Math.sin(a) * d;
    r[j] = Math.max(MIN_R, r[j]! * k);
  }

  const numPairs = (n * (n - 1)) / 2;
  const pA = new Int32Array(numPairs);
  const pB = new Int32Array(numPairs);
  const pMin = new Float64Array(numPairs);
  const pMin2 = new Float64Array(numPairs);
  const pCut2 = new Float64Array(numPairs);
  const pWa = new Float64Array(numPairs);
  const pWb = new Float64Array(numPairs);
  const pSep = new Float64Array(numPairs);
  let p = 0;
  for (let i = 0; i < n; i++) {
    const ri = r[i]!,
      ri2 = ri * ri;
    for (let j = i + 1; j < n; j++) {
      const rj = r[j]!,
        rj2 = rj * rj;
      const isHard = i === hard || j === hard;
      const min = (ri + rj) * (isHard ? 1 : 1 - SQUISH) + GAP;
      const cut = min + VERLET_MARGIN;
      const wa = rj2 / (ri2 + rj2 + 1e-6);
      pA[p] = i;
      pB[p] = j;
      pMin[p] = min;
      pMin2[p] = min * min * (1 + 1e-12);
      pCut2[p] = cut * cut;
      pWa[p] = wa;
      pWb[p] = 1 - wa;
      pSep[p] = -(j - i);
      p++;
    }
  }

  const useVerlet = n > 8;
  const rx = useVerlet ? new Float64Array(n) : null;
  const ry = useVerlet ? new Float64Array(n) : null;
  const aA = useVerlet ? new Int32Array(numPairs) : null;
  const aB = useVerlet ? new Int32Array(numPairs) : null;
  const aMin = useVerlet ? new Float64Array(numPairs) : null;
  const aMin2 = useVerlet ? new Float64Array(numPairs) : null;
  const aWa = useVerlet ? new Float64Array(numPairs) : null;
  const aWb = useVerlet ? new Float64Array(numPairs) : null;
  const aSep = useVerlet ? new Float64Array(numPairs) : null;
  let activeLen = 0;
  let listBuilt = false;
  let prevMaxStep2 = Infinity;

  function rebuildList() {
    rx!.set(x);
    ry!.set(y);
    let len = 0;
    for (let q = 0; q < numPairs; q++) {
      const a = pA[q]!,
        b = pB[q]!;
      const dx = x[b]! - x[a]!,
        dy = y[b]! - y[a]!;
      if (dx * dx + dy * dy < pCut2[q]!) {
        aA![len] = a;
        aB![len] = b;
        aMin![len] = pMin[q]!;
        aMin2![len] = pMin2[q]!;
        aWa![len] = pWa[q]!;
        aWb![len] = pWb[q]!;
        aSep![len] = pSep[q]!;
        len++;
      }
    }
    activeLen = len;
    listBuilt = true;
  }

  function pressPairs(
    len: number,
    ia: Int32Array,
    ib: Int32Array,
    mins: Float64Array,
    mins2: Float64Array,
    was: Float64Array,
    wbs: Float64Array,
    seps: Float64Array,
    checkPush: boolean,
  ) {
    for (let q = 0; q < len; q++) {
      const a = ia[q]!,
        b = ib[q]!;
      let dx = x[b]! - x[a]!,
        dy = y[b]! - y[a]!;
      const d2 = dx * dx + dy * dy;
      if (d2 >= mins2[q]! && d2 > 1e-4) continue;
      let d = Math.hypot(dx, dy);
      if (d < 0.01) {
        dx = 0.01 * seps[q]!;
        dy = 0.01;
        d = Math.hypot(dx, dy);
      }
      if (d >= mins[q]!) continue;
      const ov = (mins[q]! - d) * 0.6;
      if (checkPush && ov > 12) listBuilt = false;
      const fx = (dx / d) * ov,
        fy = (dy / d) * ov;
      x[a] = x[a]! - fx * was[q]!;
      y[a] = y[a]! - fy * was[q]!;
      x[b] = x[b]! + fx * wbs[q]!;
      y[b] = y[b]! + fy * wbs[q]!;
    }
  }

  for (let step = 0; step < 700; step++) {
    for (let i = 0; i < n; i++) {
      let nvx = vx[i]! + (gx - x[i]!) * GRAVITY,
        nvy = vy[i]! + (gy - y[i]!) * GRAVITY;
      const v2 = nvx * nvx + nvy * nvy;
      if (v2 > MAX_VEL2 - 1e-9) {
        const v = Math.hypot(nvx, nvy);
        if (v > 14) {
          nvx *= 14 / v;
          nvy *= 14 / v;
        }
      }
      vx[i] = nvx;
      vy[i] = nvy;
      px[i] = x[i]!;
      py[i] = y[i]!;
      x[i] = x[i]! + nvx;
      y[i] = y[i]! + nvy;
    }
    const useActive = useVerlet && prevMaxStep2 <= 64;
    for (let it = 0; it < 3; it++) {
      if (useActive) {
        if (!listBuilt) {
          rebuildList();
        } else {
          for (let i = 0; i < n; i++) {
            const dx = x[i]! - rx![i]!,
              dy = y[i]! - ry![i]!;
            if (dx * dx + dy * dy >= VERLET_TRIGGER2) {
              rebuildList();
              break;
            }
          }
        }
        pressPairs(activeLen, aA!, aB!, aMin!, aMin2!, aWa!, aWb!, aSep!, true);
      } else {
        listBuilt = false;
        pressPairs(numPairs, pA, pB, pMin, pMin2, pWa, pWb, pSep, false);
      }
    }
    let maxStep2 = 0;
    for (let i = 0; i < n; i++) {
      const dx = x[i]! - px[i]!,
        dy = y[i]! - py[i]!;
      const step2 = dx * dx + dy * dy;
      if (step2 > maxStep2) maxStep2 = step2;
      const nvx = dx * 0.8,
        nvy = dy * 0.8;
      if (nvx * nvx + nvy * nvy < STOP_VEL2) {
        vx[i] = 0;
        vy[i] = 0;
      } else {
        vx[i] = nvx;
        vy[i] = nvy;
      }
    }
    prevMaxStep2 = maxStep2;
  }

  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (let i = 0; i < n; i++) {
    const xi = x[i]!,
      yi = y[i]!,
      ri = r[i]!;
    if (xi - ri - PAD < x0) x0 = xi - ri - PAD;
    if (xi + ri + PAD > x1) x1 = xi + ri + PAD;
    if (yi - ri - PAD < y0) y0 = yi - ri - PAD;
    if (yi + ri + PAD > y1) y1 = yi + ri + PAD;
  }
  const s = Math.min(1, (fit.w - 8) / (x1 - x0), (fit.h - 8) / (y1 - y0));
  const nodes = Array.from({ length: n }, (_, i) => ({ x: x[i]!, y: y[i]!, r: r[i]! }));
  return {
    nodes,
    cam: {
      s,
      x: fit.x + fit.w / 2 - (s * (x0 + x1)) / 2,
      y: fit.y + fit.h / 2 - (s * (y0 + y1)) / 2,
    },
  };
}

interface Disc {
  x: number;
  y: number;
  r: number;
}

const CUT_BUF = new Float64Array(ANGLES);
const BLUR1_BUF = new Float64Array(ANGLES);
const PTS_X = new Float64Array(ANGLES);
const PTS_Y = new Float64Array(ANGLES);
let nearDx = new Float64Array(128);
let nearDy = new Float64Array(128);
let nearSdd = new Float64Array(128);
const nearScratch: CellNode[] = [];

// the cell's circle, cut at the power bisector with each neighbour less half the gap, smoothed twice
function shapeOf(n: Disc, near: readonly CellNode[], nearLen: number) {
  if (nearLen > nearDx.length) {
    const cap = Math.max(nearLen, nearDx.length * 2);
    nearDx = new Float64Array(cap);
    nearDy = new Float64Array(cap);
    nearSdd = new Float64Array(cap);
  }
  const nx = n.x,
    ny = n.y,
    nr = n.r,
    nr2 = nr * nr;
  for (let j = 0; j < nearLen; j++) {
    const m = near[j]!;
    const dx = m.x - nx,
      dy = m.y - ny;
    const d2 = dx * dx + dy * dy;
    const dd = Math.sqrt(d2);
    const s = (d2 + nr2 - m.r * m.r) / (2 * dd) - GAP / 2;
    nearDx[j] = dx;
    nearDy[j] = dy;
    nearSdd[j] = s * dd;
  }
  for (let i = 0; i < ANGLES; i++) {
    const ux = ANGLE_COS[i]!,
      uy = ANGLE_SIN[i]!;
    let best = nr;
    for (let j = 0; j < nearLen; j++) {
      const ud = ux * nearDx[j]! + uy * nearDy[j]!;
      if (ud <= 0) continue;
      const cand = nearSdd[j]! / ud;
      if (cand < best) best = cand;
    }
    CUT_BUF[i] = best > 0 ? best : 0;
  }
  // a ring: the angle after the last is the first
  const w = 2 * SMOOTH + 1;
  const mask = ANGLES - 1;
  for (let i = 0; i < ANGLES; i++) {
    let s = 0;
    for (let k = -SMOOTH; k <= SMOOTH; k++) s += CUT_BUF[(i + k + ANGLES) & mask]!;
    const v = s / w;
    BLUR1_BUF[i] = v < nr ? v : nr;
  }
  let sumR = 0,
    cx = 0,
    cy = 0;
  for (let i = 0; i < ANGLES; i++) {
    let s = 0;
    for (let k = -SMOOTH; k <= SMOOTH; k++) s += BLUR1_BUF[(i + k + ANGLES) & mask]!;
    let v = s / w;
    if (v > nr) v = nr;
    sumR += v;
    const px = nx + ANGLE_COS[i]! * v;
    const py = ny + ANGLE_SIN[i]! * v;
    PTS_X[i] = px;
    PTS_Y[i] = py;
    cx += px;
    cy += py;
  }
  return { rm: sumR / ANGLES, cx: cx / ANGLES, cy: cy / ANGLES };
}

const tenth = (v: number) => Math.round(v * 10) / 10;

function circlePath(n: Disc) {
  const r = tenth(n.r),
    left = tenth(n.x - r),
    right = tenth(n.x + r),
    y = tenth(n.y);
  return `M${left},${y}A${r},${r} 0 1,0 ${right},${y}A${r},${r} 0 1,0 ${left},${y}Z`;
}

// a closed Catmull-Rom curve through PTS_X / PTS_Y
function pathOf() {
  const N = ANGLES;
  const mask = N - 1;
  let d = `M${tenth(PTS_X[0]!)},${tenth(PTS_Y[0]!)}`;
  for (let i = 0; i < N; i++) {
    const i0 = (i - 1 + N) & mask;
    const i2 = (i + 1) & mask;
    const i3 = (i + 2) & mask;
    const p0x = PTS_X[i0]!,
      p0y = PTS_Y[i0]!;
    const p1x = PTS_X[i]!,
      p1y = PTS_Y[i]!;
    const p2x = PTS_X[i2]!,
      p2y = PTS_Y[i2]!;
    const p3x = PTS_X[i3]!,
      p3y = PTS_Y[i3]!;
    d += `C${tenth(p1x + (p2x - p0x) / 6)},${tenth(p1y + (p2y - p0y) / 6)} ${tenth(p2x - (p3x - p1x) / 6)},${tenth(p2y - (p3y - p1y) / 6)} ${tenth(p2x)},${tenth(p2y)}`;
  }
  return d + "Z";
}

// mono 14px is about 8.4px a character; a label line must fit in ~1.65 x the cell's mean radius
const fits = (s: string, rm: number) => s.length * 8.4 <= rm * 1.65;
const smooth = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

/** What a cell draws unless it is a ghost: its shape, its two-line label, and a chip with the favicon. */
interface Art {
  shape: SVGPathElement;
  text: SVGTextElement;
  name: SVGTSpanElement;
  share: SVGTSpanElement;
  chip: { box: SVGRectElement; img: SVGImageElement } | null;
}

interface CellNode extends Disc {
  /** The full radius, and the one it is moving to. */
  base: number;
  tr: number;
  spec: CellSpec;
  g: SVGGElement;
  rim: SVGCircleElement;
  mem: SVGCircleElement;
  art: Art | null;
  idx: number;
  cands: CellNode[];
  lastRim: string;
  lastMem: string;
  wasHidden: boolean;
  lastName: string | null;
  lastX: number;
  lastY: number;
  lastTextOp: string;
  lastChipOp: string;
}

interface Swell {
  t0: number;
  ms: number;
  from: number;
  to: number;
  done?: () => void;
}

/** What moves after the mount: the membrane's flood, a swell in progress, and the animation frame. */
interface Anim {
  flood: number;
  swelling: Swell | null;
  raf: number;
  last: number;
}

interface CellsOptions {
  layout: CellLayout;
  cells: CellSpec[];
  /** px per world unit. */
  unit: number;
  stage: { w: number; h: number };
  /** "grown" is every cell at full size, "empty" every cell at nothing (`size` grows them). */
  start: "grown" | "empty" | "flooded";
}

const NS = "http://www.w3.org/2000/svg";

function mk<K extends keyof SVGElementTagNameMap>(
  doc: Document,
  name: K,
  attrs: Record<string, string | number>,
  into?: Element,
): SVGElementTagNameMap[K] {
  const e = doc.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  into?.append(e);
  return e;
}

/** The goo filter: a blur, then a contrast that turns it back into a sharp edge. The region is the stage in world units. */
function addGoo(doc: Document, defs: Element, id: string, o: CellsOptions, k: number) {
  const { cam } = o.layout,
    vw = o.stage.w / k,
    vh = o.stage.h / k;
  const f = mk(
    doc,
    "filter",
    {
      id: `${id}-goo`,
      filterUnits: "userSpaceOnUse",
      x: -cam.x / cam.s - vw * 0.1,
      y: -cam.y / cam.s - vh * 0.1,
      width: vw * 1.2,
      height: vh * 1.2,
    },
    defs,
  );
  mk(doc, "feGaussianBlur", { in: "SourceGraphic", stdDeviation: GOO, result: "b" }, f);
  mk(
    doc,
    "feColorMatrix",
    { in: "b", mode: "matrix", values: "1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 24 -11" },
    f,
  );
}

/** Adds a diagonal-line pattern to `defs` per call and returns the paint that fills with it. */
function hatchMaker(doc: Document, defs: Element, id: string) {
  let hatches = 0;
  return (base: string, line: string, op: number) => {
    const hid = `${id}-h${hatches++}`;
    const p = mk(
      doc,
      "pattern",
      {
        id: hid,
        width: 9,
        height: 9,
        patternUnits: "userSpaceOnUse",
        patternTransform: "rotate(45)",
      },
      defs,
    );
    mk(doc, "rect", { width: 9, height: 9, fill: base }, p);
    mk(doc, "rect", { width: 2, height: 9, fill: line, opacity: op }, p);
    return `url(#${hid})`;
  };
}

interface Layers {
  rim: Element;
  mem: Element;
  cells: Element;
}

function buildNode(
  doc: Document,
  p: Disc,
  spec: CellSpec,
  start: CellsOptions["start"],
  layers: Layers,
  hatch: ReturnType<typeof hatchMaker>,
): CellNode {
  const g = mk(doc, "g", { class: "cell" }, layers.cells);
  const r0 = start === "grown" || (start === "flooded" && spec.ghost) ? p.r : 0;
  const node: CellNode = {
    ...p,
    base: p.r,
    tr: r0,
    r: r0,
    spec,
    g,
    rim: mk(doc, "circle", { cx: p.x, cy: p.y }, layers.rim),
    mem: mk(doc, "circle", { cx: p.x, cy: p.y }, layers.mem),
    art: null,
    idx: 0,
    cands: [],
    lastRim: "",
    lastMem: "",
    wasHidden: false,
    lastName: null,
    lastX: NaN,
    lastY: NaN,
    lastTextOp: "",
    lastChipOp: "",
  };
  if (spec.ghost) return node;
  const shape = mk(
    doc,
    "path",
    {
      class: "shape",
      fill: spec.hatch ? hatch(spec.fill, spec.hatch[0], spec.hatch[1]) : spec.fill,
    },
    g,
  );
  const chip = spec.fav
    ? {
        box: mk(doc, "rect", { class: "chip", width: 34, height: 34, rx: 7 }, g),
        img: mk(doc, "image", { href: spec.fav, width: 22, height: 22 }, g),
      }
    : null;
  const text = mk(doc, "text", { class: "label", "text-anchor": "middle", fill: spec.ink }, g);
  const name = mk(doc, "tspan", {}, text);
  const share = mk(doc, "tspan", { class: "s", x: 0, y: 0 }, text);
  share.textContent = spec.share;
  node.art = { shape, text, name, share, chip };
  return node;
}

/** Places a cell's label and chip on the shape's centre, and shows each only where it fits and the cell has grown. */
function placeLabel(n: CellNode, art: Art, cx: number, cy: number, rm: number) {
  const whole = n.spec.label,
    short = whole.slice(whole.lastIndexOf("/") + 1),
    name = fits(whole, rm) ? whole : fits(short, rm) ? short : null;
  const settled = n.r > n.base * 0.8;
  const nameStr = name ?? "";
  if (n.lastName !== nameStr) {
    n.lastName = nameStr;
    art.name.textContent = nameStr;
  }
  const x = tenth(cx),
    y = tenth(cy),
    moved = x !== n.lastX || y !== n.lastY;
  n.lastX = x;
  n.lastY = y;
  const textOp = name && rm > 24 && settled ? "1" : "0";
  if (textOp === "1" && (moved || n.lastTextOp !== textOp)) {
    art.name.setAttribute("x", String(x));
    art.name.setAttribute("y", String(tenth(cy - 1)));
    art.share.setAttribute("x", String(x));
    art.share.setAttribute("y", String(tenth(cy + 16)));
  }
  if (n.lastTextOp !== textOp) {
    n.lastTextOp = textOp;
    art.text.style.opacity = textOp;
  }
  if (art.chip) {
    const chipOp = rm > 70 && settled ? "1" : "0";
    if (chipOp === "1" && (moved || n.lastChipOp !== chipOp)) {
      art.chip.box.setAttribute("x", String(tenth(cx - 17)));
      art.chip.box.setAttribute("y", String(tenth(cy - 58)));
      art.chip.img.setAttribute("x", String(tenth(cx - 11)));
      art.chip.img.setAttribute("y", String(tenth(cy - 52)));
    }
    if (n.lastChipOp !== chipOp) {
      n.lastChipOp = chipOp;
      art.chip.box.style.opacity = art.chip.img.style.opacity = chipOp;
    }
  }
}

/** Sets every cell's membrane radii, then redraws shapes and labels only for cells whose radius or neighbour changed. */
function render(nodes: CellNode[], flood: number, shapesDirty: boolean, dirtyNodes?: Uint8Array) {
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!;
    const vis = n.r > 0.3,
      grow = Math.min(1, n.r / 14);
    const rimR = ((vis ? n.r + PAD * grow : 0) + flood).toFixed(2);
    const memR = ((vis ? Math.max(0, n.r + (PAD - RIM) * grow) : 0) + flood).toFixed(2);
    if (rimR !== n.lastRim) {
      n.lastRim = rimR;
      n.rim.setAttribute("r", rimR);
    }
    if (memR !== n.lastMem) {
      n.lastMem = memR;
      n.mem.setAttribute("r", memR);
    }
  }
  if (!shapesDirty) return;
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!;
    const { art } = n;
    if (!art) continue;
    if (dirtyNodes && !dirtyNodes[i]) continue;
    if (n.r <= 0.3) {
      if (!n.wasHidden) {
        n.wasHidden = true;
        art.shape.setAttribute("d", "");
        n.g.style.opacity = "0";
      }
      continue;
    }
    if (n.wasHidden) {
      n.wasHidden = false;
      n.g.style.opacity = "";
    }
    let nearLen = 0;
    const cands = n.cands;
    for (let j = 0; j < cands.length; j++) {
      const m = cands[j]!;
      if (m.r <= 0.3) continue;
      const lim = n.r + m.r + GAP + 2;
      const dx = m.x - n.x,
        dy = m.y - n.y;
      if (Math.abs(dx) < lim && dx * dx + dy * dy < lim * lim) {
        nearScratch[nearLen++] = m;
      }
    }
    if (!nearLen) {
      art.shape.setAttribute("d", circlePath(n));
      placeLabel(n, art, n.x, n.y, n.r);
      continue;
    }
    const { rm, cx, cy } = shapeOf(n, nearScratch, nearLen);
    art.shape.setAttribute("d", pathOf());
    placeLabel(n, art, cx, cy, rm);
  }
  nearScratch.length = 0;
}

/** One animation frame: the radii close in on their targets, and the flood follows the clock. */
function advance(nodes: CellNode[], anim: Anim, now: number, dirtyNodes: Uint8Array) {
  const dt = Math.min(64, now - (anim.last || now)),
    a = 1 - Math.exp(-dt / TAU);
  anim.last = now;
  dirtyNodes.fill(0);
  let moving = false,
    radiiChanged = false;
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!;
    if (n.r === n.tr) continue;
    radiiChanged = true;
    n.r += (n.tr - n.r) * a;
    if (Math.abs(n.tr - n.r) < 0.3) n.r = n.tr;
    else moving = true;
    dirtyNodes[i] = 1;
    const cands = n.cands;
    for (let j = 0; j < cands.length; j++) dirtyNodes[cands[j]!.idx] = 1;
  }
  const sw = anim.swelling;
  if (sw) {
    // the flood runs on the clock, so a slow frame rate still lands on time
    const t = Math.min(1, (now - sw.t0) / sw.ms);
    anim.flood = sw.from + (sw.to - sw.from) * smooth(t);
    if (t >= 1) {
      anim.swelling = null;
      sw.done?.();
    } else moving = true;
  }
  return { moving, radiiChanged };
}

let mounts = 0;

export type Cells = ReturnType<typeof mountCells>;

/**
 * Draws a layout into a new SVG in `parent`. `start` is "grown" for every cell at full size, "empty" for every cell at
 * nothing (`size` grows them), or "flooded" for only the ghosts, under a membrane that covers the stage.
 */
export function mountCells(parent: HTMLElement, o: CellsOptions) {
  const doc = parent.ownerDocument,
    id = `wrapped-cells-${++mounts}`,
    { cam } = o.layout,
    k = o.unit * cam.s;
  const svg = mk(doc, "svg", { class: "cc", "aria-hidden": "true" });
  svg.classList.toggle("flood", o.start === "flooded");
  const defs = mk(doc, "defs", {}, svg);
  addGoo(doc, defs, id, o, k);
  const hatch = hatchMaker(doc, defs, id);
  const view = mk(
    doc,
    "g",
    {
      transform: `translate(${(cam.x * o.unit).toFixed(2)} ${(cam.y * o.unit).toFixed(2)}) scale(${k.toFixed(5)})`,
    },
    svg,
  );
  const layers = {
    rim: mk(doc, "g", { class: "rim", filter: `url(#${id}-goo)` }, view),
    mem: mk(doc, "g", { class: "mem", filter: `url(#${id}-goo)` }, view),
    cells: mk(doc, "g", {}, view),
  };
  const nodes = o.layout.nodes.map((p, i) => {
    const node = buildNode(doc, p, at(o.cells, i), o.start, layers, hatch);
    node.idx = i;
    return node;
  });
  // Centres never move and radii stay within `base`, so candidate neighbours are static after layout.
  for (let i = 0; i < nodes.length; i++) {
    const a = nodes[i]!;
    for (let j = i + 1; j < nodes.length; j++) {
      const b = nodes[j]!;
      const lim = a.base + b.base + GAP + 2;
      const dx = b.x - a.x,
        dy = b.y - a.y;
      if (Math.abs(dx) < lim && dx * dx + dy * dy < lim * lim) {
        a.cands.push(b);
        b.cands.push(a);
      }
    }
  }
  const dirtyNodes = new Uint8Array(nodes.length);
  const full = () => Math.hypot(o.stage.w, o.stage.h) / k;
  const anim: Anim = { flood: o.start === "flooded" ? full() : 0, swelling: null, raf: 0, last: 0 };

  function tick(now: number) {
    anim.raf = 0;
    if (!svg.isConnected) return;
    const { moving, radiiChanged } = advance(nodes, anim, now, dirtyNodes);
    render(nodes, anim.flood, radiiChanged, dirtyNodes);
    if (moving) wake();
  }
  function wake() {
    if (!anim.raf) anim.raf = requestAnimationFrame(tick);
  }
  function stop() {
    cancelAnimationFrame(anim.raf);
    anim.raf = 0;
  }
  render(nodes, anim.flood, true);
  parent.append(svg);

  return {
    svg,
    count: nodes.length,
    /** Each cell's distance from cell `from`, 0 to 1 at the farthest. */
    distances(from: number) {
      if (nodes.length === 0) return [];
      const c = at(nodes, from),
        d = nodes.map((n) => Math.hypot(n.x - c.x, n.y - c.y)),
        far = Math.max(...d, 1);
      return d.map((v) => v / far);
    },
    /** Sends cell `i` to its full size, or to nothing. */
    size(i: number, on: boolean) {
      const n = at(nodes, i);
      n.tr = on ? n.base : 0;
      anim.last = 0;
      wake();
    },
    /** Swells the membrane over the whole stage, or drains it back, in `ms`. */
    swell(on: boolean, ms: number, done?: () => void) {
      anim.swelling = { t0: performance.now(), ms, from: anim.flood, to: on ? full() : 0, done };
      anim.last = 0;
      wake();
    },
    /** The membrane in slide 8's orange, or back in the paper greys. */
    tint(on: boolean) {
      svg.classList.toggle("flood", on);
    },
    highlight(i: number | null) {
      nodes.forEach((n, j) => n.g.classList.toggle("hl", j === i));
    },
    stop,
    destroy() {
      stop();
      svg.remove();
    },
  };
}
