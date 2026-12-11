import type { WrappedData } from "@loadsheet/core";
import type { CellSpec, layoutCells } from "../cells.ts";

export type WrappedDay = WrappedData["perDay"][number];

/** A rect on the 12 x 8 grid: x, y, width, height, in grid units. */
export type Grid = [x: number, y: number, w: number, h: number];

/** A point in a block's own box, as fractions of its width and height. */
export type Anchor = [number, number];

/** A rect in stage px. */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** What a block looks like at one moment: its rect, corner radius and opacity. */
export interface Visual extends Rect {
  r: number;
  op: number;
}

type Ease = (t: number) => number;

/* ---------- what a slide function returns ---------- */

/** A shape that rides on a block and never scales with it. Stripes and hatch cover the whole stage. */
export type AccSpec = { c: string; o?: number; at?: Anchor } & (
  | { t: "stripes" | "hatch" }
  | { t: "circle"; s: number }
  | { t: "logo"; name: string; px: number }
  | { t: "fav"; name: string; uri: string; px: number }
);

/** One block of a slide, by id: a grid rect, or a dot (`[cx, cy, d]` in grid units, d in U). */
export type BlockSpec = {
  c: string;
  rad?: number;
  /** The gap to its neighbours, in U. */
  gap?: number;
  z?: number;
  op?: number;
  /** ms after the slide's own stagger. */
  delay?: number;
  /** ms; its own, instead of the slide's. */
  dur?: number;
  acc?: AccSpec | null;
  /** Where a block that was hidden grows from: another block's id, "bottom", or a grid rect. */
  from?: string | Grid;
  /** Hides again once the move lands. */
  absorb?: boolean;
} & ({ r: Grid; dot?: undefined } | { dot: [cx: number, cy: number, d: number]; r?: undefined });

export type ActionName = "share" | "fix";

/** Where a text item sits among the others: `side` is the id of a number it follows, up to `right`. */
type SideOf = { side?: undefined; right?: undefined } | { side: string; right: number };

/**
 * What an item shares: `x`, `y` and `s` (a font size in U) in grid units. Layout helpers resolve in order once the text
 * is on the page. fit: max width, shrinks the font; fitH: max height, shrinks it further; below: id + gap (U px)
 * stacks under it, y as the floor;
 * side: id, sits right of a number with its last baseline on the number's baseline, up to `right`;
 * after: id, starts right of it at the same top; baseOn: id, its last baseline on that one's last baseline.
 * fall: its `.drop` words fall into place one by one, by their `data-rank`, instead of the item wiping in.
 * fade: it rises and fades in instead of wiping in, so it is never cut, as words fall beside it.
 */
interface TextBase {
  id?: string;
  x?: number;
  y?: number;
  s?: number;
  c?: string;
  o?: number;
  cls?: string;
  /** "r": right-aligned, `x` is the right edge. */
  a?: "r";
  /** ms its wipe waits, a chart label among the others. */
  wait?: number;
  fit?: number;
  fitH?: number;
  below?: string;
  gap?: number;
  baseOn?: string;
  after?: string;
  fall?: boolean;
  fade?: boolean;
}

/** A number that counts up from zero. */
export interface NumFormat {
  dec?: number;
  sep?: boolean;
  pre?: string;
  suf?: string;
}

export type NumText = TextBase &
  NumFormat & { k: "num"; w?: number } & (
    | { count: number; t?: undefined }
    | { t: string; count?: undefined }
  );

export type TextItem = (
  | (TextBase & { k: "h" | "p" | "m"; w?: number } & (
        | { t: string; html?: undefined }
        | { html: string; t?: undefined }
      ))
  | NumText
  | (TextBase & { k: "btn"; w?: number; t: string; act: ActionName; solid?: boolean })
  // a line: its width in grid units (`w`) or px (`wpx`), its height in px (`hpx`) or grid units (`h`)
  | (TextBase & { k: "rule" } & (
        | { w: number; hpx: number; wpx?: undefined; h?: undefined }
        | { wpx: number; h: number; w?: undefined; hpx?: undefined }
      ))
) &
  SideOf;

/** A bar of a day chart that answers hover and focus with that day's numbers. */
export interface BarHit {
  round?: undefined;
  id: string;
  r: Grid;
  gap: number;
  /** The least height of its target, in U. */
  minH: number;
  day: WrappedDay;
}

/** A circle on the stage that answers hover and focus: a project cell, or a skill dot (`dot`, its radius in px). */
export interface RoundHit {
  round: { x: number; y: number; r: number };
  cell?: number;
  dot?: number;
  html: string;
}

type Hit = BarHit | RoundHit;

/** A loose dot, in grid units and U. */
export interface PartSpec {
  x: number;
  y: number;
  d: number;
  c: string;
}

/** The projects slide's cell chart: its layout and what each cell shows. */
export interface CellsInput {
  layout: ReturnType<typeof layoutCells>;
  cells: CellSpec[];
}

export interface Slide {
  name: string;
  /** The background and the text colour, by palette key. */
  bg: string;
  fg: string;
  verb?: "repack" | "flood" | "rise" | "split" | "squeeze" | "dots";
  /** ms between the blocks' starts, instead of the default stagger. */
  stagger?: number;
  /** The default gap between blocks, in U. */
  gap?: number;
  blocks: Record<string, BlockSpec>;
  text: TextItem[];
  /** The text id whose end the brand chip sits under. */
  brand?: string;
  cells?: CellsInput;
  parts?: PartSpec[];
  hits?: Hit[];
  /** The block whose full-stage rect makes the background change at once. */
  bgFrom?: string;
  /** The block the background wipe starts from, or `wipeX` (grid units) when none is on stage. */
  wipeFrom?: string;
  wipeX?: number;
  wipeAt?: number;
  wipeDur?: number;
  wipe?: "band";
}

/* ---------- what the engine keeps ---------- */

/** One text item and the element that shows it. */
export interface TextRow {
  it: TextItem;
  el: HTMLElement;
}

/** A slide's block, resolved against the stage. */
export interface Shown {
  hidden: false;
  L: Rect;
  V: Visual;
  color: string;
  acc: AccSpec | null;
  z: number;
  from: BlockSpec["from"];
  dot: boolean;
  absorb: boolean | undefined;
  delay: number | undefined;
  dur: number | undefined;
}

export type Target = { hidden: true } | Shown;

/** How a block or accent moves: its start, its end, and the clock it follows. */
interface Timing {
  delay: number;
  dur: number;
  ez: Ease;
  anim?: Animation;
}

export interface BlockMove extends Timing {
  V0: Visual;
  VT: Visual;
  /** A bow in the path, 1 or -1. */
  arc: number;
  /** The pair's hero: 1 on the way out, -1 on the way back. */
  lead: number;
  /** Leaves: shrinks and fades. */
  exit: boolean;
}

export interface AccMove extends Timing {
  k0: number;
  kT: number;
  f0: Anchor;
  fT: Anchor;
  op0: number;
  opT: number;
  squash?: boolean;
}

/** An accent on a block: it keeps its own scale `k` and anchor `f`, counter-scaled against the block. */
export interface Acc {
  el: HTMLElement;
  shape: HTMLElement;
  spec: AccSpec;
  key: string;
  size: number;
  k: number;
  f: Anchor;
  op: number;
  tr: AccMove | null;
  leaving?: boolean;
  reveal?: Animation;
  revealPending?: boolean;
}

/** A pooled block: one element that every slide's blocks take turns to use. */
export interface Block {
  id: string;
  el: HTMLElement;
  fillsEl: HTMLElement;
  accsEl: HTMLElement;
  accs: Acc[];
  /** The layout box the transforms are relative to. */
  L: Rect;
  tr: BlockMove | null;
  hidden: boolean;
  color: string | null;
  /** What it looks like once its move ends. */
  rest: Visual;
}

/** How a block is asked to move. */
export interface Move {
  delay: number;
  dur: number;
  ez: Ease;
  arc?: number;
  lead?: number;
}
