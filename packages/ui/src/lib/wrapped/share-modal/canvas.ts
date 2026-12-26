/** The share card's look: its palette, type and grid, the numbers it prints, and the shapes and text it is drawn from. */

import type { ShareCopy } from "../copy.ts";

export type Ctx = CanvasRenderingContext2D;

/** The card's size in px; the full image is drawn at `SCALE` times it, a thumbnail at `THUMB` times. */
export const W = 1200,
  H = 675,
  SCALE = 2,
  THUMB = 0.6;

export const SITE = "https://loadsheet.dev/wrapped",
  CMD = "npx loadsheet wrapped";

export const P = {
  ink: "#1c1c1a",
  paper: "#f6f5f0",
  mcp: "#c2410c",
  mcp2: "#f08a4b",
  instr: "#15803d",
  instr2: "#3fbf78",
  skill: "#2563eb",
  skill2: "#6ba6f7",
  dead: "#b91c1c",
  dead2: "#f87171",
  h: "#8f8f88",
  h2: "#c4c4be",
  dim: "#3a3a37",
  empty: "#e6e4dc",
} as const;

const PIXEL = '"Geist Pixel Square","Geist Mono",monospace';
export const SANS = "Geist,ui-sans-serif,system-ui,sans-serif",
  MONO = '"Geist Mono",ui-monospace,monospace';

/** The fonts a card is drawn in, so the canvas waits for them before the first image. */
export const fontsLoaded = () =>
  Promise.allSettled([
    document.fonts.load(`400 40px ${PIXEL}`),
    document.fonts.load(`700 40px ${SANS}`),
    document.fonts.load(`500 20px ${SANS}`),
    document.fonts.load(`600 20px ${SANS}`),
    document.fonts.load(`500 20px ${MONO}`),
  ]);

/** The margin and the left column's width; the right column starts at `RX`, runs `RW` wide, and spans `TOP` to `BOT`. */
export const M = 48,
  LW = 540;
const RX = 640,
  RW = W - M - RX,
  TOP = M,
  BOT = H - M;

/* ---------- numbers ---------- */
const trim = (s: string) => s.replace(/\.?0+$/, "");
export const short = (n: number) =>
  n >= 1e9
    ? trim((n / 1e9).toFixed(2)) + "B"
    : n >= 1e6
      ? trim((n / 1e6).toFixed(1)) + "M"
      : n >= 1e3
        ? trim((n / 1e3).toFixed(1)) + "k"
        : String(Math.round(n));
export const int = (n: number) => Math.round(n).toLocaleString("en-US");
export const pct = (s: number) =>
  (s * 100 >= 10 ? Math.round(s * 100) : trim((s * 100).toFixed(1))) + "%";

/* ---------- type ---------- */
export const pixel = (px: number) => `400 ${px}px ${PIXEL}`;
export const bold = (px: number) => `700 ${px}px ${SANS}`;

export function font(c: Ctx, f: string, ls = 0) {
  c.font = f;
  // a browser without letterSpacing draws the card without it
  if ("letterSpacing" in c) c.letterSpacing = ls + "px";
}
/** The biggest size up to `max` at which `text` set by `f` fits in `width`. */
export function fitSize(
  c: Ctx,
  text: string,
  f: (size: number) => string,
  max: number,
  width: number,
  ls = 0,
) {
  font(c, f(max), ls * max);
  const w = c.measureText(text).width;
  return w <= width ? max : Math.floor((max * width) / w);
}
/** Sets the pixel font at the size `text` fits `width` in, up to `max`, and returns that size. */
export function fitPixel(c: Ctx, text: string, max: number, width: number) {
  const s = fitSize(c, text, pixel, max, width);
  font(c, pixel(s));
  return s;
}
export function ellipsize(c: Ctx, text: string, width: number) {
  if (c.measureText(text).width <= width) return text;
  let lo = 1,
    hi = text.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (c.measureText(text.slice(0, mid) + "…").width <= width) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo) + "…";
}

/* ---------- shapes ---------- */
export function rect(c: Ctx, x: number, y: number, w: number, h: number, color: string, r = 6) {
  c.beginPath();
  c.roundRect(x, y, w, h, r);
  c.fillStyle = color;
  c.fill();
}
function hatch(
  c: Ctx,
  x: number,
  y: number,
  w: number,
  h: number,
  color: string,
  alpha: number,
  lw: number,
  gap: number,
) {
  c.save();
  c.beginPath();
  c.roundRect(x, y, w, h, 6);
  c.clip();
  c.strokeStyle = color;
  c.globalAlpha = alpha;
  c.lineWidth = lw;
  c.beginPath();
  for (let t = -h; t < w + h; t += gap) {
    c.moveTo(x + t, y + h);
    c.lineTo(x + t + h, y);
  }
  c.stroke();
  c.restore();
}
export function disc(c: Ctx, x: number, y: number, r: number, color: string) {
  c.beginPath();
  c.arc(x, y, r, 0, Math.PI * 2);
  c.fillStyle = color;
  c.fill();
}
const hex = (s: string): [number, number, number] => [
  parseInt(s.slice(1, 3), 16),
  parseInt(s.slice(3, 5), 16),
  parseInt(s.slice(5, 7), 16),
];
/** The colour `t` of the way from `a` to `b`, both "#rrggbb". */
export function mix(a: string, b: string, t: number) {
  const ch = (from: number, to: number) => Math.round(from + (to - from) * t);
  const [r1, g1, b1] = hex(a),
    [r2, g2, b2] = hex(b);
  return `rgb(${ch(r1, r2)},${ch(g1, g2)},${ch(b1, b2)})`;
}
const MARK: readonly [string, string | null][] = [
  ["M7 3h10v26H7a4 4 0 0 1-4-4V7a4 4 0 0 1 4-4Z", null],
  ["M19 3h6a4 4 0 0 1 4 4v7H19Z", P.mcp],
  ["M19 16h4.5v13H19Z", P.instr],
  ["M25.5 16H29v9a4 4 0 0 1-3.5 4Z", P.skill],
];
let markPaths: {
  ctor: typeof Path2D;
  paths: readonly [Path2D, string | null][];
} | null = null;
function mark(c: Ctx, x: number, y: number, size: number, ink: string) {
  if (!markPaths || markPaths.ctor !== Path2D) {
    markPaths = { ctor: Path2D, paths: MARK.map(([d, color]) => [new Path2D(d), color] as const) };
  }
  c.save();
  c.translate(x, y);
  c.scale(size / 32, size / 32);
  for (const [path2d, color] of markPaths.paths) {
    c.fillStyle = color ?? ink;
    c.fill(path2d);
  }
  c.restore();
}

/* ---------- the card's frame and layout ---------- */
/** The paper, the mark and brand at the top, and the command at the bottom left. */
export function frame(c: Ctx, K: ShareCopy["card"]) {
  c.fillStyle = P.paper;
  c.fillRect(0, 0, W, H);
  mark(c, M - 2, M - 4, 34, P.ink);
  font(c, `400 25px ${PIXEL}`);
  c.fillStyle = P.ink;
  c.fillText(K.brand, M + 42, M + 22);
  const lw = c.measureText(K.brand + " ").width;
  c.fillStyle = P.mcp;
  c.fillText(K.brand2, M + 42 + lw, M + 22);
  // the command, bottom left
  const cy = H - M - 50;
  font(c, `500 22px ${MONO}`);
  const cmdW = c.measureText("$ " + CMD).width + 40;
  rect(c, M, cy, cmdW, 50, P.ink, 8);
  c.fillStyle = P.instr2;
  c.fillText("$", M + 20, cy + 32);
  c.fillStyle = P.paper;
  c.fillText(CMD, M + 20 + c.measureText("$ ").width, cy + 32);
  font(c, `500 18px ${MONO}`);
  c.fillStyle = P.dim;
  c.fillText("loadsheet.dev", M + cmdW + 20, cy + 31);
}

export interface Tile {
  show: boolean;
  weight: number;
  paint(x: number, y: number, w: number, h: number): void;
}
/** Stacks the visible tiles down the right column; an empty column gets a quiet hatched block, never a hole. */
export function tiles(c: Ctx, list: Tile[]) {
  const shown = list.filter((t) => t.show),
    G = 8;
  if (!shown.length) {
    rect(c, RX, TOP, RW, BOT - TOP, P.empty);
    hatch(c, RX, TOP, RW, BOT - TOP, P.ink, 0.12, 2, 10);
    return;
  }
  const total = shown.reduce((a, t) => a + t.weight, 0),
    free = BOT - TOP - G * (shown.length - 1);
  let y = TOP;
  for (const t of shown) {
    const h = Math.round((free * t.weight) / total);
    t.paint(RX, y, RW, h);
    y += h + G;
  }
}
/** The left column's headline: a big number, then one or two lines under it (`sub` sets the second beside the first). */
export function hero(
  c: Ctx,
  value: string,
  color: string,
  line1: string,
  line2: string,
  sub: boolean,
) {
  const s = fitSize(c, value, pixel, 170, LW, -0.01);
  font(c, pixel(s), -0.01 * s);
  c.fillStyle = color;
  c.fillText(value, M - 6, 262);
  font(c, `700 50px ${SANS}`, -2.2);
  c.fillStyle = P.ink;
  c.fillText(line1, M, 324);
  if (line2) {
    const w = c.measureText(line1 + " ").width;
    if (sub) {
      c.fillStyle = P.h;
      c.fillText(line2, M + w, 324);
    } else c.fillText(line2, M, 378);
  }
}
