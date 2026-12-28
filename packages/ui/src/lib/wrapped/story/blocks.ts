import { type Cells, mountCells } from "../cells.ts";
import { cancelEffect, clearLayer, later, playEffect } from "./nav.ts";
import { clamp, type Ctx, div, gridRect, lerp, need, rnd, type Story } from "./state.ts";
import { col, CSS_EZ, cssEasing, EZ_Y, PAIR, SAMPLES, T_OUT, T_SET } from "./style.ts";
import type {
  Acc,
  AccMove,
  AccSpec,
  Anchor,
  Block,
  BlockMove,
  CellsInput,
  Move,
  PartSpec,
  Rect,
  Shown,
  Slide,
  Target,
  Visual,
} from "./types.ts";

/* ---------- block geometry ---------- */
function sxy(V: Rect, L: Rect) {
  return [Math.max(V.w / L.w, 1e-3), Math.max(V.h / L.h, 1e-3)] as const;
}

function tf(V: Rect, L: Rect) {
  const [sx, sy] = sxy(V, L);
  return `translate(${(V.x - L.x).toFixed(2)}px,${(V.y - L.y).toFixed(2)}px) scale(${sx.toFixed(5)},${sy.toFixed(5)})`;
}

function clip(V: Visual, L: Rect) {
  const [sx, sy] = sxy(V, L);
  const r = Math.max(0, V.r);
  return `inset(0px round ${(r / sx).toFixed(2)}px / ${(r / sy).toFixed(2)}px)`;
}

function setLayout(el: HTMLElement, L: Rect) {
  el.style.left = L.x + "px";
  el.style.top = L.y + "px";
  el.style.width = L.w + "px";
  el.style.height = L.h + "px";
}

/** What a block that is not on stage looks like: nothing, in the middle. */
export const hiddenRest = (st: Ctx): Visual => ({
  x: st.W / 2,
  y: st.H / 2,
  w: 0,
  h: 0,
  r: 0,
  op: 0,
});

/** The layout box of a block that is not on stage. */
export const parkedBox = (st: Ctx): Rect => ({
  x: st.W / 2 - 50,
  y: st.H / 2 - 50,
  w: 100,
  h: 100,
});

/** A pooled block, hidden, with its element in `parent`. */
export function createBlock(st: Ctx, id: string, parent: HTMLElement): Block {
  const el = div("blk", parent);
  el.dataset.id = id;
  const fillsEl = div("fills", el),
    accsEl = div("accs", el);
  const B: Block = {
    id,
    el,
    fillsEl,
    accsEl,
    accs: [],
    L: parkedBox(st),
    tr: null,
    hidden: true,
    color: null,
    rest: hiddenRest(st),
  };
  applyStatic(B);
  return B;
}

export function applyStatic(B: Block) {
  if (B.hidden) {
    B.el.style.display = "none";
    return;
  }
  B.el.style.display = "";
  setLayout(B.el, B.L);
  const V = B.rest;
  B.el.style.transform = tf(V, B.L);
  B.el.style.clipPath = clip(V, B.L);
  B.el.style.borderRadius = "";
  B.el.style.overflow = "";
  B.el.style.opacity = String(V.op);
}

function lerpV(a: Visual, b: Visual, e: number): Visual {
  return {
    x: lerp(a.x, b.x, e),
    y: lerp(a.y, b.y, e),
    w: lerp(a.w, b.w, e),
    h: lerp(a.h, b.h, e),
    r: lerp(a.r, b.r, e),
    op: lerp(a.op, b.op, e),
  };
}

function progressOf(tr: BlockMove | AccMove) {
  const a = tr.anim;
  if (!a || a.playState === "finished" || a.playState === "idle") return 1;
  return clamp((Number(a.currentTime) - tr.delay) / tr.dur, 0, 1);
}

function sampleBlock(tr: BlockMove, p: number) {
  const e = tr.ez(p);
  const V = lerpV(tr.V0, tr.VT, e);
  if (tr.lead) {
    // the pair's hero finds its row in the first 70% of the move on the way out, in the last 70% on the way back
    const ey = EZ_Y(clamp(tr.lead > 0 ? p / 0.7 : (p - 0.3) / 0.7, 0, 1));
    V.y = lerp(tr.V0.y, tr.VT.y, ey);
    V.h = lerp(tr.V0.h, tr.VT.h, ey);
  }
  if (tr.exit) V.op = lerp(tr.V0.op, 0, clamp(e / 0.7, 0, 1)); // gone well before it reaches zero size
  if (tr.arc) {
    const dx = tr.VT.x + tr.VT.w / 2 - (tr.V0.x + tr.V0.w / 2),
      dy = tr.VT.y + tr.VT.h / 2 - (tr.V0.y + tr.V0.h / 2),
      d = Math.hypot(dx, dy) || 1;
    const k = Math.sin(Math.PI * e) * d * 0.16 * tr.arc;
    V.x += (-dy / d) * k;
    V.y += (dx / d) * k;
  }
  return V;
}

export function visualNow(B: Block): Visual {
  if (!B.tr) return { ...B.rest };
  const p = progressOf(B.tr);
  return p >= 1 ? { ...B.rest } : sampleBlock(B.tr, p);
}

export const isMoving = (B: Block) => B.tr !== null && progressOf(B.tr) < 1;

/* ---------- fills: colour changes wipe across the block ---------- */
export function setFillInstant(B: Block, c: string) {
  clearLayer(B.fillsEl);
  const f = div("fill", B.fillsEl);
  f.style.background = col(c);
  B.color = c;
}

function wipeFill(B: Block, c: string, delay: number, dur: number, fade = false) {
  // Finish an interrupted wipe at its target colour before starting another.
  if (B.fillsEl.children.length > 1) {
    const last = need(B.fillsEl.lastElementChild);
    cancelEffect(last);
    B.fillsEl.replaceChildren(last);
  }
  const f = div("fill", B.fillsEl);
  f.style.background = col(c);
  B.color = c;
  const a = playEffect(
    f,
    fade
      ? [{ opacity: 0 }, { opacity: 1 }]
      : [{ transform: "scaleX(0)" }, { transform: "scaleX(1)" }],
    { duration: dur, delay, easing: fade ? T_SET : CSS_EZ, fill: "backwards" },
  );
  a.onfinish = () => {
    while (f.previousSibling) f.previousSibling.remove();
  };
}

/* ---------- accents: never scale with the block (counter-scaled) ---------- */
const accKey = (s: AccSpec) => `${s.t}:${s.c}:${s.t === "logo" || s.t === "fav" ? s.name : ""}`;

const anchorOf = (s: AccSpec): Anchor => s.at ?? [0.5, 0.5];

/** Stripes and hatch fill the stage; they fade out in place instead of shrinking away. */
const covers = (s: AccSpec) => s.t === "stripes" || s.t === "hatch";

function accSize(st: Ctx, s: AccSpec, L: Rect) {
  switch (s.t) {
    case "stripes":
    case "hatch":
      return Math.hypot(st.W, st.H) * 1.02;
    case "circle":
      return s.s * Math.min(L.w, L.h);
    default:
      return s.px * st.U;
  }
}

function styleShape(st: Ctx, shape: HTMLElement, s: AccSpec) {
  const c = col(s.c);
  shape.className = "shape " + s.t;
  shape.style.opacity = String(s.o ?? 1);
  switch (s.t) {
    case "circle":
      shape.style.background = c;
      break;
    case "fav":
      if (shape.dataset.fav !== s.name) {
        shape.style.backgroundImage = `url("${s.uri}")`;
        shape.dataset.fav = s.name;
      }
      break;
    case "logo":
      shape.style.background = "none";
      shape.style.color = c;
      if (shape.dataset.logo !== s.name) {
        shape.innerHTML = st.ICON[s.name] ?? "";
        shape.dataset.logo = s.name;
      }
      break;
    case "stripes":
      shape.style.background = `repeating-linear-gradient(135deg, ${c} 0 ${11 * st.U}px, transparent ${11 * st.U}px ${26 * st.U}px)`;
      break;
    case "hatch":
      shape.style.background = `repeating-linear-gradient(135deg, ${c} 0 ${2.5 * st.U}px, transparent ${2.5 * st.U}px ${9 * st.U}px)`;
      break;
  }
}

function placeAcc(A: Acc, L: Rect, f: Anchor) {
  const s = A.size;
  A.el.style.width = A.el.style.height = s + "px";
  A.el.style.left = f[0] * L.w - s / 2 + "px";
  A.el.style.top = f[1] * L.h - s / 2 + "px";
}

/** A new accent on `B`, at rest. */
export function addAcc(st: Ctx, B: Block, spec: AccSpec, L: Rect): Acc {
  const el = div("acc", B.accsEl),
    shape = div("shape", el),
    size = accSize(st, spec, L),
    f = anchorOf(spec);
  const A: Acc = { el, shape, spec, key: accKey(spec), size, k: 1, f, op: 1, tr: null };
  placeAcc(A, L, f);
  styleShape(st, shape, spec);
  return A;
}

function accNow(A: Acc) {
  const tr = A.tr;
  if (!tr) return { k: A.k, f: A.f, op: A.op };
  const p = progressOf(tr);
  const e = tr.squash ? clamp(tr.ez(p) / 0.55, 0, 1) : tr.ez(p);
  return {
    k: lerp(tr.k0, tr.kT, e),
    f: [lerp(tr.f0[0], tr.fT[0], e), lerp(tr.f0[1], tr.fT[1], e)] satisfies Anchor,
    op: lerp(tr.op0, tr.opT, e),
  };
}

function accTf(k: number, f: Anchor, fT: Anchor, L: Rect, V: Rect) {
  const [sx, sy] = sxy(V, L);
  const cx = Math.max(sx, 0.04),
    cy = Math.max(sy, 0.04);
  return `translate(${((f[0] - fT[0]) * L.w).toFixed(2)}px,${((f[1] - fT[1]) * L.h).toFixed(2)}px) scale(${(k / cx).toFixed(5)},${(k / cy).toFixed(5)})`;
}

/* ---------- the move ---------- */
function fromRect(st: Ctx, T: Shown, how: Shown["from"], V0s: Record<string, Visual>): Visual {
  const L = T.L;
  const src =
    typeof how === "string" && how !== "bottom" ? (V0s[how] ?? hiddenRest(st)) : undefined;
  if (src) return { ...src, op: 1, r: Math.min(T.V.r, src.r + 1) };
  if (Array.isArray(how)) {
    const g = gridRect(st, how, 7 * st.U);
    return { ...g, r: T.V.r, op: 1 };
  }
  if (how === "bottom") return { x: L.x, y: L.y + L.h, w: L.w, h: 0, r: T.V.r, op: 1 };
  return { x: L.x + L.w / 2, y: L.y + L.h / 2, w: 0, h: 0, r: 0, op: 1 };
}

/** @internal */
export function sampledFrames(tr: BlockMove, L: Rect) {
  const kf: Keyframe[] = [];
  for (let i = 0; i <= SAMPLES; i++) {
    const p = i / SAMPLES,
      V = sampleBlock(tr, p);
    kf.push({ offset: p, transform: tf(V, L), clipPath: clip(V, L), opacity: V.op });
  }
  return kf;
}

/** Moves `B` from where it is on screen to what the slide asks of it, its accents with it. */
export function moveBlock(st: Story, B: Block, T: Target, o: Move, V0s: Record<string, Visual>) {
  const V0raw = need(V0s[B.id]);
  const accStates = B.accs.map((A) => ({ A, s: accNow(A) }));
  B.tr?.anim?.cancel();
  for (const A of B.accs) {
    A.tr?.anim?.cancel();
    A.tr = null;
  }

  const wasHidden = B.hidden && (V0raw.w < 2 || V0raw.h < 2 || V0raw.op < 0.03);
  const L = T.hidden ? B.L : T.L;
  let V0 = V0raw;
  if (wasHidden && !T.hidden) {
    V0 = fromRect(st, T, T.from, V0s);
    const donor = typeof T.from === "string" ? st.pool[T.from] : undefined;
    setFillInstant(B, donor?.color || T.color);
  }
  // a leaving block shrinks toward its centre, drops behind everything and fades early
  const VT: Visual = T.hidden
    ? { x: V0.x + V0.w * 0.5, y: V0.y + V0.h * 0.5, w: 0, h: 0, r: 0, op: 0 }
    : T.V;
  B.el.style.display = "";
  B.L = L;
  setLayout(B.el, L);
  B.el.style.zIndex = String(T.hidden ? 0 : T.z);

  if (!T.hidden && B.color !== T.color) {
    if (o.lead) wipeFill(B, T.color, o.delay + (o.lead > 0 ? 0 : o.dur * 0.4), o.dur * 0.6, true);
    else wipeFill(B, T.color, o.delay + o.dur * 0.18, o.dur * 0.7);
  }

  const tr: BlockMove = {
    V0,
    VT,
    delay: o.delay,
    dur: o.dur,
    ez: o.ez,
    arc: o.arc ?? 0,
    lead: o.lead ?? 0,
    exit: T.hidden,
  };
  // Large cards need circular corners throughout the morph. Bars and dots can scale their corners.
  const roundedCard = !T.hidden && L.w > 80 && L.h > 80 && (V0.r > 4 || VT.r > 4);
  const easing = tr.arc || tr.lead || roundedCard ? undefined : cssEasing.get(o.ez);
  const transform = tf(VT, L);
  let frames: Keyframe[];
  if (easing) {
    frames = [{ transform: tf(V0, L), opacity: V0.op }];
    if (T.hidden) frames.push({ offset: 0.7, opacity: 0 });
    frames.push({ transform, opacity: VT.op });
  } else {
    frames = sampledFrames(tr, L);
  }
  tr.anim = B.el.animate(frames, {
    duration: o.dur,
    delay: o.delay,
    easing: easing ?? "linear",
    fill: "backwards",
  });
  B.tr = tr;
  B.rest = VT;
  B.hidden = T.hidden;
  if (T.hidden) {
    tr.anim.onfinish = () => {
      if (B.tr !== tr || !B.hidden) return;
      clearLayer(B.fillsEl);
      B.el.style.display = "none";
      B.tr = null;
    };
  }
  const radius = easing ? (T.hidden ? V0.r : VT.r) : 0;
  B.el.style.transform = transform;
  B.el.style.clipPath = easing ? "none" : clip(VT, L);
  B.el.style.borderRadius = radius ? radius + "px" : "";
  B.el.style.overflow = easing ? "hidden" : "";
  B.el.style.opacity = String(VT.op);

  B.accs = retargetAccs(st, B, T.hidden ? null : T.acc, L, o, accStates);
  playAccs(B, L, tr, o);
}

/** Matches the accents on screen to the one the slide asks for: it stays, the others leave, a new one grows in. */
function retargetAccs(
  st: Story,
  B: Block,
  next: AccSpec | null,
  L: Rect,
  o: Move,
  accStates: { A: Acc; s: ReturnType<typeof accNow> }[],
) {
  let matched: Acc | null = null;
  const keep: Acc[] = [];
  for (const { A, s } of accStates) {
    if (next && !matched && !A.leaving && A.key === accKey(next)) {
      matched = A;
      A.spec = next;
      const fT = anchorOf(next),
        size = accSize(st, next, L),
        k0 = (s.k * A.size) / size;
      A.size = size;
      placeAcc(A, L, fT);
      styleShape(st, A.shape, next);
      A.tr = { k0, kT: 1, f0: s.f, fT, op0: s.op, opT: 1, ez: o.ez, delay: o.delay, dur: o.dur };
      A.k = 1;
      A.f = fT;
      A.op = 1;
      if (A.revealPending) reveal(st, A, o.delay + o.dur * 0.6);
    } else {
      A.leaving = true;
      const cover = covers(A.spec);
      placeAcc(A, L, s.f);
      A.tr = {
        k0: s.k,
        kT: cover ? s.k : 0,
        f0: s.f,
        fT: s.f,
        op0: s.op,
        opT: cover ? 0 : s.op,
        ez: o.ez,
        delay: o.delay,
        dur: o.dur,
        squash: true,
      };
      A.k = A.tr.kT;
      A.f = s.f;
      A.op = A.tr.opT;
    }
    keep.push(A);
  }
  if (next && !matched) {
    const A = addAcc(st, B, next, L);
    keep.push(A);
    reveal(st, A, o.delay + o.dur * 0.6);
  }
  return keep;
}

/** Starts the animation of each accent of `B` that has one, sampled against the block's own move. */
function playAccs(B: Block, L: Rect, tr: BlockMove, o: Move) {
  for (const A of B.accs) {
    const atr = A.tr;
    if (!atr) {
      A.el.style.transform = accTf(1, A.f, A.f, L, tr.VT);
      continue;
    }
    const ak: Keyframe[] = [];
    for (let i = 0; i <= SAMPLES; i++) {
      const p = i / SAMPLES,
        V = sampleBlock(tr, p),
        e = atr.squash ? clamp(atr.ez(p) / 0.55, 0, 1) : atr.ez(p);
      const k = lerp(atr.k0, atr.kT, e),
        f: Anchor = [lerp(atr.f0[0], atr.fT[0], e), lerp(atr.f0[1], atr.fT[1], e)];
      ak.push({
        offset: p,
        transform: accTf(k, f, atr.fT, L, V),
        opacity: lerp(atr.op0, atr.opT, e),
      });
    }
    atr.anim = A.el.animate(ak, {
      duration: o.dur,
      delay: o.delay,
      easing: "linear",
      fill: "backwards",
    });
    A.el.style.transform = accTf(atr.kT, atr.fT, atr.fT, L, tr.VT);
    A.el.style.opacity = String(atr.opT);
    if (A.leaving) {
      atr.anim.onfinish = () => {
        A.el.remove();
        B.accs = B.accs.filter((x) => x !== A);
      };
    }
  }
}

function reveal(st: Story, A: Acc, delay: number) {
  A.reveal?.cancel();
  A.revealPending = true;
  const anim = A.shape.animate(
    [{ clipPath: "circle(0% at 50% 50%)" }, { clipPath: "circle(72% at 50% 50%)" }],
    { duration: 520, delay, easing: T_SET, fill: "backwards" },
  );
  A.reveal = anim;
  anim.onfinish = () => {
    A.revealPending = false;
  };
  later(
    st,
    () => {
      A.revealPending = false;
    },
    delay,
  );
}

function randomPointIn(st: Ctx, rects: Rect[], r: () => number): Anchor {
  const v = rects.length ? rects[Math.floor(r() * rects.length)] : undefined;
  if (!v) return [st.W / 2, st.H / 2];
  return [v.x + v.w * (0.15 + 0.7 * r()), v.y + v.h * (0.15 + 0.7 * r())];
}

const arrivals = new WeakMap<HTMLElement, { anim: Animation; dx: number; dy: number }>();

export function enterParts(
  st: Story,
  list: PartSpec[],
  V0s: Record<string, Visual>,
  instant: boolean,
) {
  const { partsEl } = st;
  const srcs = Object.values(V0s).filter(
    (v) => v.w > 2 && v.h > 2 && v.op > 0.2 && !(v.w >= st.W - 2 && v.h >= st.H - 2),
  );
  const r = rnd(7);
  for (const p of list) {
    const el = div("pt", partsEl),
      d = p.d * st.U,
      x = p.x * st.CW,
      y = p.y * st.CH;
    el.style.width = el.style.height = d + "px";
    el.style.left = x - d / 2 + "px";
    el.style.top = y - d / 2 + "px";
    el.style.background = col(p.c);
    st.parts.push({ el, x, y });
    if (instant) continue;
    const [sx, sy] = randomPointIn(st, srcs, r),
      delay = 140 + (x / st.W) * 320 + r() * 140;
    const dx = (sx - x).toFixed(1),
      dy = (sy - y).toFixed(1);
    const anim = playEffect(
      el,
      [
        {
          transform: `translate(${dx}px,${dy}px) scale(.5)`,
          opacity: 0,
        },
        { offset: 0.2, opacity: 1 },
        { transform: "translate(0px,0px) scale(1)", opacity: 1 },
      ],
      { duration: 720, delay, easing: CSS_EZ, fill: "backwards" },
    );
    arrivals.set(el, { anim, dx: Number(dx), dy: Number(dy) });
  }
}

export function exitParts(st: Story, T: Record<string, Target>, instant: boolean) {
  const old = st.parts;
  st.parts = [];
  if (instant) return clearLayer(st.partsEl);
  if (!old.length) return;
  const dst = Object.values(T).flatMap((t) => (!t.hidden && t.L.w > 2 ? [t.L] : []));
  const r = rnd(11);
  for (const p of old) {
    const arrival = arrivals.get(p.el);
    // The animation clock already includes the delay and easing, even on a mid-flight reversal.
    const progress = arrival?.anim.effect?.getComputedTiming().progress ?? 1;
    const from =
      arrival && progress < 1
        ? `translate(${arrival.dx * (1 - progress)}px,${arrival.dy * (1 - progress)}px) scale(${0.5 + progress * 0.5})`
        : "translate(0px,0px) scale(1)";
    const opacity = Math.min(1, progress / 0.2);
    arrival?.anim.cancel();
    const [tx, ty] = randomPointIn(st, dst, r);
    const a = playEffect(
      p.el,
      [
        { transform: from, opacity },
        {
          transform: `translate(${(tx - p.x).toFixed(1)}px,${(ty - p.y).toFixed(1)}px) scale(.4)`,
          opacity: 0,
        },
      ],
      { duration: 520, delay: r() * 120, easing: CSS_EZ, fill: "both" },
    );
    a.onfinish = () => p.el.remove();
  }
}

export function setBgInstant(st: Story, c: string) {
  const { doc, bgEl } = st;
  clearLayer(bgEl);
  const d = div("", bgEl);
  d.style.background = col(c);
  st.bgColor = c;
  doc.body.style.background = col(c);
}

export function wipeBg(
  st: Story,
  c: string,
  cx: number,
  cy: number,
  delay: number,
  dur: number,
  shape?: Slide["wipe"],
) {
  const { doc, bgEl } = st;
  if (c === st.bgColor) return;
  const d = div("", bgEl);
  d.style.background = col(c);
  st.bgColor = c;
  const R = Math.hypot(Math.max(cx, st.W - cx), Math.max(cy, st.H - cy)) + 4;
  const kf =
    shape === "band"
      ? [
          { clipPath: `inset(0px ${(st.W - cx).toFixed(1)}px 0px ${cx.toFixed(1)}px)` },
          { clipPath: "inset(0px 0px 0px 0px)" },
        ]
      : [
          { clipPath: `circle(0px at ${cx}px ${cy}px)` },
          { clipPath: `circle(${R}px at ${cx}px ${cy}px)` },
        ];
  const a = playEffect(d, kf, { duration: dur, delay, easing: CSS_EZ, fill: "backwards" });
  a.onfinish = () => {
    while (d.previousSibling) d.previousSibling.remove();
    if (d.parentNode === bgEl) doc.body.style.background = col(c);
  };
}

export function showCells(st: Story, C: CellsInput, start: "grown" | "empty" | "flooded") {
  const { cellsEl } = st;
  dropCells(st);
  const cells = mountCells(cellsEl, { ...C, unit: st.U, stage: { w: st.W, h: st.H }, start });
  st.cells = cells;
  return cells;
}

export function dropCells(st: Story) {
  st.cells?.destroy();
  st.cells = null;
}

export function leaveCells(st: Story) {
  const c = st.cells;
  if (!c) return;
  c.stop();
  st.cells = null;
  playEffect(c.svg, [{ opacity: 1 }, { opacity: 0 }], {
    duration: 320,
    easing: T_OUT,
    fill: "forwards",
  });
  window.setTimeout(() => c.destroy(), 380);
}

// the cells come up from the hero outwards while it lands
export function growCells(st: Story, C: CellsInput, delay = 260) {
  const c = showCells(st, C, "empty");
  c.distances(0).forEach((d, i) => later(st, () => c.size(i, true), delay + d * 160));
}

// 7 → 8: the membrane turns orange and swells into slide 8's background while the other cells sink into it
export function floodCells(st: Story, c: Cells, bg: string) {
  const d = c.distances(0);
  c.tint(true);
  c.swell(true, PAIR + 50, () => {
    if (st.cells !== c) return;
    setBgInstant(st, bg);
    dropCells(st);
  });
  d.slice(1).forEach((di, i) => later(st, () => c.size(i + 1, false), di * PAIR * 0.35));
}

// 8 → 7: the orange drains back into the membrane and the cells come back up, the far ones last
export function drainCells(st: Story, C: CellsInput, bg: string) {
  const c = st.cells ?? showCells(st, C, "flooded"),
    d = c.distances(0);
  setBgInstant(st, bg);
  c.swell(false, PAIR);
  later(st, () => c.tint(false), PAIR * 0.55);
  c.size(0, true); // already whole, unless the cells were still growing when the flood began
  d.slice(1).forEach((di, i) =>
    later(st, () => c.size(i + 1, true), PAIR * 0.25 + (1 - di) * PAIR * 0.4),
  );
}
