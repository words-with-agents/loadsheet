import { fill } from "../copy.ts";
import { esc } from "../../ui.ts";
import { comma, type Ctx, fixRows, fK, fUsd, longDateIn, need, shortK } from "./state.ts";
import { popRow } from "./text.ts";
import type { AccSpec, BlockSpec, Grid, PartSpec, RoundHit, Slide, TextItem } from "./types.ts";

// 9 — compactions: two walls close in from the edges and squeeze the model rows into thin slices between them
export function compactionsSlide(st: Ctx): Slide {
  const { D, COPY } = st;
  const C = COPY.slides.compactions;
  // the model rows (a, j-n) become the first slices; the rest grow out of the gap. The walls are new blocks, so no row has to stretch into one
  const slices = [
    ["a", "paper"],
    ["j", "h2"],
    ["k", "instr2"],
    ["l", "pskill2"],
    ["m", "paper"],
    ["n", "skill2"],
    ["b", "h2"],
    ["c", "paper"],
    ["e", "mcp2"],
    ["f", "instr2"],
  ] as const;
  const L = 5.75,
    R = 7.2;
  const blocks: Record<string, BlockSpec> = {
    o: {
      r: [0, 0, L, 8],
      c: "mcp",
      rad: 0,
      z: 2,
      from: [0, 0, 0, 8],
      acc: { t: "stripes", c: "ink", o: 0.1 },
    },
    p: {
      r: [R, 0, 12 - R, 8],
      c: "skill",
      rad: 0,
      z: 2,
      from: [12, 0, 0, 8],
      acc: { t: "circle", c: "skill2", s: 1.1, at: [1, 0] },
    },
  };
  const x0 = L + 0.12,
    sw = (R - L - 0.24) / slices.length;
  slices.forEach(([id, c], i) => {
    const r: Grid = [x0 + i * sw, 0.9 + (i % 3) * 0.12, sw, 6.2 - (i % 3) * 0.24];
    blocks[id] = {
      r,
      c,
      rad: 3,
      z: 1,
      gap: 4,
      from: [r[0], 4, r[2], 0],
      delay: 30 + i * 12,
    };
  });
  const main = D.totals.sessions.main;
  const text: TextItem[] = [
    {
      id: "n",
      k: "num",
      x: 0.55,
      y: 1.0,
      s: 170,
      count: D.totals.compactions,
      sep: true,
      fit: L - 0.95,
    },
    {
      id: "h",
      k: "h",
      x: 0.55,
      below: "n",
      gap: 30,
      s: 72,
      t: fill(C.head, { n: D.totals.compactions }),
      fit: L - 0.95,
    },
  ];
  // with no main sessions recorded, the count stands alone
  if (main > 0)
    text.push({
      k: "p",
      x: 0.55,
      below: "h",
      gap: 36,
      w: L - 1.0,
      t: fill(D.totals.sessionsCompacted >= main ? C.bodyAll : C.body, {
        compacted: comma(D.totals.sessionsCompacted),
        sessions: comma(main),
      }),
    });
  return {
    // once the walls are halfway in, the dark ground opens as a band from the gap outward and hides behind them; no circle over the orange
    name: "compactions",
    bg: "ink",
    fg: "paper",
    verb: "squeeze",
    stagger: 0,
    wipe: "band",
    wipeX: (L + R) / 2,
    wipeAt: 340,
    wipeDur: 560,
    blocks,
    text,
  };
}

/** The headline and the line under it: how many skills were never used, and what they cost every chat. */
function quadrantHead(st: Ctx, all: boolean): TextItem[] {
  const { COPY, HD, HNAME, installed: inst } = st;
  const C = COPY.slides.quadrant,
    nu = need(HD).neverUsed;
  const loaded = inst.reduce((a, s) => a + s.tokens, 0);
  return [
    {
      id: "n",
      k: "num",
      x: 0.8,
      y: 0.95,
      s: 210,
      count: all ? inst.length : nu.count,
      fit: 3.6,
    },
    {
      id: "h",
      k: "h",
      x: 0.8,
      below: "n",
      gap: 6,
      s: 72,
      t: fill(all ? C.headAll : C.head, { n: all ? inst.length : nu.count }),
      fit: 3.6,
    },
    {
      id: "b",
      k: "p",
      x: 0.8,
      below: "h",
      gap: 36,
      w: 3.6,
      t: fill(all ? C.bodyAll : C.body, {
        harness: HNAME,
        installed: comma(inst.length),
        tokens: comma(all ? loaded : nu.tokensPerChat),
      }),
    },
  ];
}

const compareNames = new Intl.Collator().compare;
const countLabel = (n: number) => {
  const count = Math.round(n);
  return Math.abs(count) < 1000 ? String(count) : comma(count);
};

// 10 — skills, headline harness only: everything shrinks to dots that stack into two piles, used and never used
export function quadrantSlide(st: Ctx): Slide {
  const { D, COPY, HD, CW, CH, U, installed } = st;
  const C = COPY.slides.quadrant,
    hd = need(HD);
  const inst = installed;
  // skill uses come from the sheet, which looks back over its own window, not the whole Wrapped
  const [s0, s1] = D.window.report,
    sheetDays = Math.round((Date.parse(s1) - Date.parse(s0)) / 864e5) + 1;
  const used = inst
      .filter((s) => s.uses > 0)
      .sort((a, b) => b.uses - a.uses || compareNames(a.name, b.name)),
    never = inst
      .filter((s) => s.uses === 0)
      .sort((a, b) => b.tokens - a.tokens || compareNames(a.name, b.name));
  // both piles share columns and pitch, so their heights compare like bars; columns grow until the taller fits
  const PW = 3.0,
    BASE = 5.6,
    TALL = 4.4,
    tall = Math.max(used.length, never.length);
  let cols = 10;
  while (Math.ceil(tall / cols) * (PW / cols) * (CW / CH) > TALL) cols++;
  const px = PW / cols,
    py = (px * CW) / CH,
    d = (0.55 * px * CW) / U;
  const piles = [
    { list: used, x: 4.9, c: "skill", ids: ["h", "i", "k", "l", "m"] },
    { list: never, x: 8.45, c: "dead", ids: ["b", "c", "e", "f", "g"] },
  ].filter((p) => p.list.length);
  const blocks: Record<string, BlockSpec> = {},
    parts: PartSpec[] = [],
    text: TextItem[] = [],
    hits: RoundHit[] = [];
  // square hit targets fill the pitch, even between round dots
  const reach = Math.min(px * CW, py * CH) / 2,
    last = D.window.report[1];
  const usesLbl = esc(C.pop.uses);
  const lastUsedLbl = esc(C.pop.lastUsed);
  const perChatLbl = esc(C.pop.perChat);
  const noneRow = popRow(usesLbl, fill(C.pop.none, { days: sheetDays }));
  const dates = new Map<string, string>();
  function lastUsedRow(day: string) {
    let row = dates.get(day);
    if (row === undefined) {
      row = popRow(lastUsedLbl, esc(longDateIn(day, last)));
      dates.set(day, row);
    }
    return row;
  }
  for (const p of piles) {
    p.list.forEach((s, i) => {
      const x = p.x + ((i % cols) + 0.5) * px,
        y = BASE - (Math.floor(i / cols) + 0.5) * py;
      const id = p.ids[i];
      if (id !== undefined) blocks[id] = { dot: [x, y, d], c: p.c, z: 3, from: "c" };
      else parts.push({ x, y, d, c: p.c });
      hits.push({
        round: { x: x * CW, y: y * CH, r: reach / 0.92 },
        dot: (d * U) / 2,
        html:
          `<div class="pd">${esc(s.name)}</div>` +
          (s.uses ? popRow(usesLbl, countLabel(s.uses)) : noneRow) +
          (s.lastUsed ? lastUsedRow(s.lastUsed) : "") +
          popRow(perChatLbl, countLabel(s.tokens)),
      });
    });
  }
  const x0 = need(piles[0]).x,
    x1 = need(piles.at(-1)).x + PW;
  text.push({ k: "rule", x: x0, y: BASE, w: x1 - x0, hpx: 2, o: 0.3 });
  const top = (n: number) => BASE - Math.ceil(n / cols) * py - 0.32;
  const rows = (title: string, list: [string, string][]) =>
    `<span class="hd">${esc(title)}</span>` +
    list.map(([n, v]) => `<span><i>${esc(n)}</i><b>${esc(v)}</b></span>`).join("");
  if (used.length) {
    text.push({
      k: "m",
      x: 4.9,
      y: top(used.length),
      c: "skill",
      t: fill(C.used, { n: used.length }),
    });
    text.push({
      k: "m",
      cls: "pile",
      x: 4.9,
      y: 5.78,
      w: PW,
      html: rows(
        C.mostUsed,
        hd.topUsedSkills.filter((s) => s.uses > 0).map((s) => [s.name, comma(s.uses)]),
      ),
    });
  }
  if (never.length) {
    text.push({
      k: "m",
      x: 8.45,
      y: top(never.length),
      c: "dead",
      t: fill(C.never, { n: never.length, days: sheetDays }),
    });
    const heavy = never.filter((s) => s.tokens > 0).slice(0, 5);
    if (heavy.length)
      text.push({
        k: "m",
        cls: "pile",
        x: 8.45,
        y: 5.78,
        w: PW,
        c: "dead",
        html: rows(
          C.heaviest,
          heavy.map((s) => [s.name, fill(C.perChat, { n: comma(s.tokens) })]),
        ),
      });
  }
  text.push(...quadrantHead(st, !never.length));
  return {
    name: "quadrant",
    bg: "paper",
    fg: "ink",
    verb: "dots",
    blocks,
    text,
    parts,
    hits,
  };
}

// 11 — doctor: dots grow back into one window bar
export function doctorSlide(st: Ctx): Slide {
  const { COPY, N, HNAME, BACK } = st;
  const C = COPY.slides.doctor,
    back = need(BACK);
  const win = back.contextWindow,
    fix = back.tokensPerChat;
  // without a measured start (no sheet read), the bar shows only what the fixes free
  const starts = back.startsWith;
  const kept = starts != null ? starts - fix : 0,
    free = starts != null ? win - starts : 0;
  const span = 10.8,
    x0 = 0.6,
    wOf = (t: number) => (t / win) * span;
  const hatch: AccSpec = { t: "hatch", c: "dead2", o: 0.9 };
  const segs: [string, number, string, AccSpec?][] =
    starts != null
      ? [
          ["a", kept, "skill"],
          ["b", fix, "dead", hatch],
          ["e", free, "paper"],
        ]
      : [["b", fix, "dead", hatch]];
  const blocks: Record<string, BlockSpec> = {};
  let x = x0,
    fixX = x0;
  for (const [id, t, c, acc] of segs) {
    blocks[id] = {
      r: [x, 2.85, wOf(t), 1.1],
      c,
      rad: 5,
      z: 2,
      acc: acc || null,
      op: c === "paper" ? 0.14 : 1,
    };
    if (id === "b") fixX = x;
    x += wOf(t);
  }
  const text: TextItem[] = [
    { id: "n", k: "num", x: 0.6, y: 0.8, s: 200, count: fix / 1e3, dec: 1, suf: "k" },
    { k: "p", side: "n", gap: 34, right: 11.4, s: 30, t: fill(C.side, { harness: HNAME }) },
  ];
  if (starts != null)
    text.push({ k: "m", x: x0, y: 4.07, t: fill(C.starts, { n: fK(starts) }), o: 0.7 });
  // above the bar, where it cannot meet the labels under it however thin the red segment is
  text.push({ k: "m", x: fixX, y: 2.5, c: "dead2", t: fill(C.fixes, { n: fK(fix) }) });
  if (starts != null)
    text.push({
      k: "m",
      x: x0 + span,
      y: 4.07,
      a: "r",
      t: fill(C.free, { n: fK(free) }),
      o: 0.7,
    });
  text.push(
    {
      id: "b",
      k: "p",
      x: 0.6,
      y: 4.8,
      w: 7.3,
      s: 28,
      t: fill(C.body, {
        days: N,
        tokens: shortK(back.perRequestTokens),
        usd: fUsd(back.perRequestUsd),
      }),
    },
    // what the cut is made of, the same rows the button copies
    {
      id: "r",
      k: "m",
      x: 0.6,
      below: "b",
      gap: 22,
      w: 9,
      o: 0.8,
      html: fixRows(st)
        .flatMap(({ title, saves = 0 }) =>
          saves > 0
            ? [`<span>${esc(title)}${esc(fill(C.saves, { n: shortK(saves) }))}</span>`]
            : [],
        )
        .slice(0, 2)
        .join("<br>"),
    },
    { id: "s", k: "btn", x: 0.6, below: "r", gap: 32, solid: true, t: C.share, act: "share" },
    { id: "f", k: "btn", after: "s", gap: 14, t: C.fix, act: "fix" },
  );
  return {
    name: "doctor",
    bg: "ink",
    fg: "paper",
    verb: "repack",
    wipeFrom: "b",
    blocks,
    text,
  };
}
