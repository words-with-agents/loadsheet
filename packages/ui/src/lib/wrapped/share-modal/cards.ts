/** The three cards the dialog offers, and what each one draws from the input. */

import { type ShareCopy, fill } from "../copy.ts";
import {
  type Ctx,
  H,
  LW,
  M,
  MONO,
  P,
  SANS,
  type Tile,
  W,
  bold,
  disc,
  ellipsize,
  fitPixel,
  fitSize,
  font,
  frame,
  hero,
  int,
  mix,
  pct,
  pixel,
  rect,
  short,
  tiles,
} from "./canvas.ts";

/** What the card shows: numbers raw, names already formatted for display. */
export interface ShareInput {
  /** The window's length in days. */
  days: number;
  /** Tokens in the window. */
  tokens: number;
  /** The value at public API prices, or null. */
  usd: number | null;
  /** The top model; `logo` is monochrome SVG markup or null. */
  topModel: { name: string; share: number; logo: string | null } | null;
  /** The headline harness's setup figures; null leaves out the Setup card. */
  setup: {
    harness: string;
    unusedSkills: number;
    installedSkills: number;
    backPerChat: number;
    favoriteSkill: { name: string; uses: number } | null;
  } | null;
  /** Requests per weekday (Monday first) and hour, 7 arrays of 24; null leaves out the Rhythm card. */
  heat: number[][] | null;
  /** Mean hours a day the agents ran, or null. */
  hoursPerDay: number | null;
  /** All agent sessions' working time added up, formatted ("212 days"), or null. */
  agentTime: string | null;
}

/** A card's key, and an item on a card that can be switched off. */
export type Tpl = keyof ShareCopy["templates"];
export type Item = keyof ShareCopy["items"];

/** What a card is drawn from: the context to draw in, the input and words, and which items are on. */
interface Env {
  c: Ctx;
  input: ShareInput;
  K: ShareCopy["card"];
  on: (item: Item) => boolean;
  /** The top model's provider logo, once it has loaded. */
  logo: HTMLImageElement | null;
}

export interface Card {
  tpl: Tpl;
  /** The items its "What's on it" lists, in order. */
  items: Item[];
  draw(env: Env): void;
}

type Setup = NonNullable<ShareInput["setup"]>;
type Model = NonNullable<ShareInput["topModel"]>;

type Area = [x: number, y: number, w: number, h: number];

/** The font of the line under a tile's number. */
const caption = (c: Ctx) => font(c, `600 22px ${SANS}`, -0.3);

function usdTile(env: Env, usd: number, x: number, y: number, w: number, h: number) {
  const { c, K } = env;
  rect(c, x, y, w, h, P.skill);
  c.save();
  c.beginPath();
  c.roundRect(x, y, w, h, 6);
  c.clip();
  disc(c, x + w - 20, y + 20, Math.min(w, h) * 0.34, P.skill2);
  c.restore();
  const v = usd < 1 ? "<$1" : "$" + int(usd);
  fitPixel(c, v, 88, w - 48);
  c.fillStyle = P.paper;
  c.fillText(v, x + 22, y + h - 66);
  caption(c);
  c.fillText(K.usd, x + 24, y + h - 28);
}

function modelTile(env: Env, m: Model, x: number, y: number, w: number, h: number) {
  const { c, K, logo } = env;
  rect(c, x, y, w, h, P.ink);
  if (logo) c.drawImage(logo, x + w - 70, y + 24, 44, 44);
  fitPixel(c, m.name, 64, w - 48 - (logo ? 60 : 0));
  c.fillStyle = P.paper;
  c.fillText(m.name, x + 22, y + h - 66);
  caption(c);
  c.fillStyle = P.instr2;
  c.fillText(fill(K.modelShare, { share: pct(m.share) }), x + 24, y + h - 28);
}

function overview(env: Env) {
  const { c, input, K, on } = env;
  hero(
    c,
    short(input.tokens),
    P.ink,
    K.tokens,
    on("days") ? fill(K.inDays, { days: input.days }) : "",
    true,
  );
  const { usd, topModel } = input;
  const list: Tile[] = [];
  if (usd !== null)
    list.push({ show: on("usd"), weight: 1.15, paint: (...a: Area) => usdTile(env, usd, ...a) });
  if (topModel)
    list.push({
      show: on("model"),
      weight: 1,
      paint: (...a: Area) => modelTile(env, topModel, ...a),
    });
  tiles(c, list);
}

/** One square per installed skill, the unused ones hatched red. */
function skillGrid(c: Ctx, setup: Setup) {
  const n = setup.installedSkills,
    gw = LW,
    gh = 96,
    y0 = 404;
  if (n <= 0) return;
  const cell = Math.max(6, Math.min(26, Math.floor(Math.sqrt((gw * gh) / n)))),
    cols = Math.max(1, Math.floor(gw / cell)),
    usedN = Math.max(0, Math.min(n, n - setup.unusedSkills)),
    sz = cell - 3;
  if (usedN > 0) {
    c.beginPath();
    for (let i = 0; i < usedN; i++)
      c.roundRect(M + (i % cols) * cell, y0 + Math.floor(i / cols) * cell, sz, sz, 2);
    c.fillStyle = P.skill;
    c.fill();
  }
  if (usedN < n) {
    c.beginPath();
    for (let i = usedN; i < n; i++)
      c.roundRect(M + (i % cols) * cell, y0 + Math.floor(i / cols) * cell, sz, sz, 2);
    c.fillStyle = P.dead2;
    c.fill();
  }
}

function backTile(env: Env, setup: Setup, x: number, y: number, w: number, h: number) {
  const { c, K } = env;
  rect(c, x, y, w, h, P.ink);
  const v = "+" + short(setup.backPerChat),
    s = fitPixel(c, v, 88, w - 48);
  c.fillStyle = P.instr2;
  c.fillText(v, x + 20, y + 24 + s * 0.78);
  caption(c);
  c.fillStyle = P.paper;
  c.fillText(K.back, x + 24, y + h - 54);
  c.fillText(fill(K.back2, { harness: setup.harness }), x + 24, y + h - 26);
}

function favoriteTile(
  env: Env,
  f: { name: string; uses: number },
  x: number,
  y: number,
  w: number,
  h: number,
) {
  const { c, K } = env;
  rect(c, x, y, w, h, P.instr2);
  font(c, `600 20px ${SANS}`, -0.3);
  c.fillStyle = P.ink;
  c.fillText(K.favorite, x + 24, y + 38);
  const s = fitSize(c, f.name, bold, 38, w - 48, -0.03);
  font(c, bold(s), -0.03 * s);
  c.fillText(ellipsize(c, f.name, w - 48), x + 24, y + h - 64);
  font(c, pixel(30));
  c.fillText(fill(K.favoriteUses, { uses: int(f.uses) }), x + 24, y + h - 24);
}

function setupCard(env: Env, setup: Setup) {
  const { c, K, on } = env;
  hero(
    c,
    String(setup.unusedSkills),
    P.dead,
    fill(K.unused, { n: setup.unusedSkills }),
    fill(K.unused2, { harness: setup.harness }),
    false,
  );
  skillGrid(c, setup);
  const { favoriteSkill } = setup;
  const list: Tile[] = [
    { show: on("back"), weight: 1.15, paint: (...a: Area) => backTile(env, setup, ...a) },
  ];
  if (favoriteSkill)
    list.push({
      show: on("favorite"),
      weight: 1,
      paint: (...a: Area) => favoriteTile(env, favoriteSkill, ...a),
    });
  tiles(c, list);
}

/** The week x hour map of requests, the right half of the card. */
function heatMap(c: Ctx, K: ShareCopy["card"], heat: number[][], gx: number) {
  const max = Math.max(1, ...heat.flat()),
    gw = W - M - gx,
    gy = 112,
    cw = gw / 24,
    ch = Math.min(52, (H - M - 120 - gy) / 7);
  heat.forEach((row, d) =>
    row.forEach((v, h) => {
      const q = Math.sqrt(v / max);
      rect(
        c,
        gx + h * cw,
        gy + d * ch,
        cw - 3,
        ch - 3,
        v === max ? P.mcp2 : v ? mix(P.empty, P.instr, 0.12 + 0.88 * q) : P.empty,
        3,
      );
    }),
  );
  font(c, `500 14px ${MONO}`);
  c.fillStyle = P.h;
  K.weekdays.forEach((w, d) => {
    c.textAlign = "right";
    c.fillText(w, gx - 10, gy + d * ch + ch / 2 + 4);
  });
  c.textAlign = "left";
  [0, 6, 12, 18].forEach((h) =>
    c.fillText(String(h).padStart(2, "0"), gx + h * cw, gy + 7 * ch + 18),
  );
}

function rhythm(env: Env, heat: number[][]) {
  const { c, input, K, on } = env;
  const hours = input.hoursPerDay !== null && on("hours") ? input.hoursPerDay : null,
    agentTime = input.agentTime && on("agentTime") ? input.agentTime : null;
  if (hours !== null) hero(c, String(hours), P.ink, fill(K.hours, { n: hours }), K.hours2, false);
  if (agentTime) {
    const y = hours !== null ? 470 : 262;
    fitPixel(c, agentTime, hours !== null ? 52 : 96, LW);
    c.fillStyle = P.instr;
    c.fillText(agentTime, M - 2, y);
    font(c, `600 24px ${SANS}`, -0.3);
    c.fillStyle = P.ink;
    c.fillText(K.agentTime, M, y + 36);
  }
  heatMap(c, K, heat, hours !== null || agentTime ? 652 : 160);
}

/** The cards this input has data for, Overview first; Setup and Rhythm only with their figures. */
export function cardsFor(input: ShareInput): [Card, ...Card[]] {
  const cards: [Card, ...Card[]] = [
    { tpl: "overview", items: ["days", "usd", "model"], draw: overview },
  ];
  const { setup, heat } = input;
  if (setup)
    cards.push({
      tpl: "setup",
      items: ["back", "favorite"],
      draw: (env) => setupCard(env, setup),
    });
  // no requests with a known hour: no heat map, so no Rhythm card
  if (heat)
    cards.push({
      tpl: "rhythm",
      items: ["hours", "agentTime"],
      draw: (env) => rhythm(env, heat),
    });
  return cards;
}

/** Which items the input has the figure for; the rest are listed greyed out. */
export function itemsIn(input: ShareInput): Record<Item, boolean> {
  return {
    days: true,
    usd: input.usd !== null,
    model: !!input.topModel,
    back: !!input.setup,
    favorite: !!input.setup?.favoriteSkill,
    hours: input.hoursPerDay !== null,
    agentTime: !!input.agentTime,
  };
}

/** Draws `card` on `cv` at `k` times the card's size. */
export function paintCard(cv: HTMLCanvasElement, card: Card, k: number, env: Omit<Env, "c">) {
  const c = cv.getContext("2d");
  if (!c) throw new Error("the share card needs a 2d canvas");
  c.setTransform(k, 0, 0, k, 0, 0);
  c.textBaseline = "alphabetic";
  c.textAlign = "left";
  c.globalAlpha = 1;
  frame(c, env.K);
  card.draw({ ...env, c });
  if ("letterSpacing" in c) c.letterSpacing = "0px";
}

/** The top model's provider logo, painted in paper; null when there is none or it fails to load. */
export function loadLogo(svg: string | null): Promise<HTMLImageElement | null> {
  if (!svg) return Promise.resolve(null);
  return new Promise((res) => {
    const img = new Image(),
      markup = svg
        .replace(/currentColor/g, P.paper)
        .replace("<svg ", '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" ');
    img.onload = () => res(img);
    img.onerror = () => res(null);
    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(markup);
  });
}
