import { type CellSpec, layoutCells } from "../cells.ts";
import { fill } from "../copy.ts";
import { HARNESS_NAMES as HARNESS, modelName, provider } from "../share-input.ts";
import { esc } from "../../ui.ts";
import { comma, type Ctx, fPct, fRate, logo, need, nm } from "./state.ts";
import { col } from "./style.ts";
import { fTok, popRow } from "./text.ts";
import type { AccSpec, BlockSpec, Slide, TextItem } from "./types.ts";

interface ProjectItem {
  name: string;
  share: number;
  tokens: number;
  /** Absent for the "N more" cell, which stands for many projects. */
  counts: { sessions: number; compactions: number } | null;
  c: string;
  priv: boolean;
  fav: string | null;
}

interface Round {
  x: number;
  y: number;
  r: number;
}

// colours for the public projects in turn; private ones alternate ink and h
const PUBLIC_COLORS = [
  "skill",
  "instr",
  "agent",
  "mcp",
  "pskill",
  "skill2",
  "mcp2",
  "instr2",
  "agent2",
  "pskill2",
];
const isLight = (c: string) =>
  ["skill2", "mcp2", "h2", "paper", "instr2", "agent2", "pskill2"].includes(c);

/** One item per project, and a last one for the projects past the list. */
function projectItems(st: Ctx): ProjectItem[] {
  const { D, COPY } = st;
  const ps = D.projects;
  let pi = 0,
    qi = 0;
  const items = ps.map((p): ProjectItem => {
    const priv = p.public === false;
    return {
      name: p.project,
      share: p.share,
      tokens: p.tokens,
      counts: { sessions: p.sessions, compactions: p.compactions },
      c: priv ? (qi++ % 2 ? "h" : "ink") : need(PUBLIC_COLORS[pi++ % PUBLIC_COLORS.length]),
      priv,
      fav: priv ? null : (D.favicons?.[p.project] ?? null),
    };
  });
  const more = D.projectCount - ps.length;
  if (more > 0)
    items.push({
      name: fill(COPY.more, { n: more }),
      share: Math.max(0, 1 - ps.reduce((a, p) => a + p.share, 0)),
      tokens: Math.max(0, D.totals.tokens - ps.reduce((a, p) => a + p.tokens, 0)),
      counts: null,
      c: "h2",
      priv: false,
      fav: null,
    });
  return items;
}

/** The top project's round block: it becomes the top Models bar. */
function heroBlock(st: Ctx, top: ProjectItem, hero: Round, s: number, big: boolean): BlockSpec {
  const k = st.U * s;
  let acc: AccSpec | null = null;
  if (top.priv)
    acc = {
      t: "hatch",
      c: top.c === "ink" ? "paper" : "ink",
      o: top.c === "ink" ? 0.22 : 0.25,
    };
  else if (top.fav && big)
    acc = {
      t: "fav",
      name: top.name,
      uri: top.fav,
      c: "paper",
      px: 34 * s,
      at: [0.5, (hero.r - 41 * k) / (2 * hero.r)],
    };
  return {
    dot: [hero.x / st.CW, hero.y / st.CH, (2 * hero.r) / st.U],
    c: top.c,
    z: 3,
    acc,
  };
}

/** The headline, the line under it, and the top cell's favicon chip and name, where the cell layer draws them on every other cell. */
function projectText(st: Ctx, top: ProjectItem, hero: Round, s: number): TextItem[] {
  const { D, COPY, CW, CH, U } = st;
  const C = COPY.slides.projects,
    k = U * s;
  const short = top.name.slice(top.name.lastIndexOf("/") + 1),
    fitsHero = (t: string) => t.length * 8.4 * k <= hero.r * 1.65,
    heroName = fitsHero(top.name) ? top.name : fitsHero(short) ? short : null;
  return [
    { id: "n", k: "num", x: 0.8, y: 1.05, count: D.projectCount, fit: 3.5 },
    {
      id: "h",
      k: "h",
      x: 0.8,
      below: "n",
      gap: 6,
      t: fill(C.head, { n: D.projectCount }),
      fit: 3.5,
    },
    {
      k: "p",
      x: 0.8,
      below: "h",
      gap: 40,
      w: 3.4,
      // core folds every folder outside a repository into one "no repository" project
      html: fill(
        top.name === "no repository"
          ? D.projectCount > 1
            ? C.bodyNoRepo
            : C.bodyOneNoRepo
          : D.projectCount > 1
            ? C.body
            : C.bodyOne,
        {
          top: nm(top.name),
          topShare: fPct(top.share),
        },
      ),
    },
    {
      k: "m",
      cls: "mid stack",
      x: hero.x / CW,
      y: (hero.y + 4 * k) / CH,
      s: 14 * s,
      c: isLight(top.c) ? "ink" : "paper",
      wait: 260,
      html: `${heroName ? nm(heroName) : ""}<b>${fPct(top.share)}</b>`,
    },
  ];
}

// 7 — projects as cells, one per project and named: the top one sits in the middle as a round block (it becomes
// the top Models bar), the rest are drawn by the cell layer; projects past the list share one "N more" cell
export function projectsSlide(st: Ctx): Slide {
  const { COPY, W, H, CW, CH, U } = st;
  const pop = COPY.slides.projects.pop;
  const items = projectItems(st);
  // beside the words on a wide screen, under them on a tall one
  const layout = layoutCells(
    items.map((it) => it.share),
    W >= H
      ? { x: (4.55 * CW) / U, y: 0, w: (7.45 * CW) / U, h: H / U }
      : { x: 0, y: (3.3 * CH) / U, w: W / U, h: (4.7 * CH) / U },
  );
  const { cam } = layout,
    k = U * cam.s,
    onStage = (n: Round): Round => ({
      x: (cam.x + n.x * cam.s) * U,
      y: (cam.y + n.y * cam.s) * U,
      r: n.r * k,
    });
  const cells: CellSpec[] = items.map((it, i) => ({
    fill: col(it.c),
    ink: col(isLight(it.c) ? "ink" : "paper"),
    hatch: it.priv ? (it.c === "ink" ? [col("paper"), 0.22] : [col("ink"), 0.25]) : null,
    label: it.name,
    share: fPct(it.share),
    fav: it.fav,
    ghost: i === 0,
  }));
  const top = need(items[0]),
    node = need(layout.nodes[0]),
    hero = onStage(node);
  return {
    name: "projects",
    bg: "paper",
    fg: "ink",
    verb: "repack",
    wipeFrom: "e",
    blocks: { a: heroBlock(st, top, hero, cam.s, node.r > 70) },
    text: projectText(st, top, hero, cam.s),
    hits: items.map((it, i) => ({
      round: onStage(need(layout.nodes[i])),
      cell: i,
      html:
        `<div class="pd">${esc(it.name)}</div>` +
        popRow(esc(pop.tokens), `${fTok(it.tokens)} · ${fPct(it.share)}`) +
        (it.counts
          ? popRow(esc(pop.sessions), comma(it.counts.sessions)) +
            popRow(esc(pop.compactions), comma(it.counts.compactions))
          : ""),
    })),
    cells: { layout, cells },
  };
}

// 8 — models: the top project's cell becomes the top row; the other rows grow out of the left edge, top to bottom
export function modelsSlide(st: Ctx): Slide {
  const { D, COPY, CW, U } = st;
  const C = COPY.slides.models;
  // shares from raw tokens: core rounds them, and 99.999% must not read 100%
  const raw = (m: (typeof D.models)[number]) =>
    D.totals.tokens ? m.tokens / D.totals.tokens : m.share;
  const ms = [...D.models].sort((a, b) => b.share - a.share),
    top = ms.slice(0, 5),
    rest = 1 - top.reduce((a, m) => a + raw(m), 0);
  const rows: [string, number, string | null][] = top.map((m) => [
    `${logo(st, provider(m.model))}${nm(modelName(m.model))}`,
    raw(m),
    provider(m.model),
  ]);
  if (ms.length > top.length)
    rows.push([esc(fill(COPY.more, { n: ms.length - top.length })), rest, null]);
  // the block each row takes over, and its colour
  const slots = [
    ["a", "ink"],
    ["j", "paper"],
    ["k", "skill"],
    ["l", "pskill"],
    ["m", "instr"],
    ["n", "h"],
  ] as const;
  const blocks: Record<string, BlockSpec> = {},
    text: TextItem[] = [],
    y0 = 2.55,
    rh = 0.76,
    maxW = 11.45,
    lp = 38,
    widest = Math.max(...rows.map((r) => r[1]));
  rows.forEach(([name, v, prov], i) => {
    const w = Math.max(0.3, (v / widest) * maxW),
      y = y0 + i * rh,
      [id, c] = need(slots[i]);
    const acc: AccSpec | null =
      i === 0 && prov
        ? {
            t: "logo",
            name: prov,
            c: "mcp2",
            px: lp,
            at: [1 - ((lp / 2 + 24) * U) / (w * CW), 0.5],
          }
        : null;
    blocks[id] = {
      r: [0, y, w, rh],
      c,
      rad: 5,
      from: [0, y, 0, rh],
      delay: i ? 90 + i * 45 : 0,
      z: i ? 2 : 3,
      acc,
    };
    const inside = w > 3;
    text.push({
      k: "m",
      cls: "vc",
      s: 17,
      x: inside ? 0.6 : w + 0.18,
      y: y + rh / 2,
      c: inside ? (c === "paper" ? "ink" : "paper") : "ink",
      html: `${name}<b>${fPct(v)}</b>`,
    });
  });
  const lead = need(ms[0]),
    leadShare = raw(lead),
    second = ms[1];
  text.push(
    {
      id: "n",
      k: "num",
      x: 0.8,
      y: 0.75,
      s: 180,
      // a near-total share reads ">99%", like its bar label
      count: Math.min(Math.round(leadShare * 100), leadShare < 1 ? 99 : 100),
      pre: leadShare < 1 && Math.round(leadShare * 100) >= 100 ? ">" : "",
      suf: "%",
    },
    {
      k: "p",
      side: "n",
      gap: 34,
      right: 11.45,
      s: 30,
      html: second
        ? fill(C.side, {
            model: nm(modelName(lead.model)),
            second: nm(modelName(second.model)),
            secondShare: fPct(raw(second)),
          })
        : fill(C.sideOne, { model: nm(modelName(lead.model)) }),
    },
  );
  return {
    name: "models",
    bg: "mcp2",
    fg: "ink",
    verb: "split",
    wipeFrom: "a",
    stagger: 0,
    blocks,
    text,
  };
}

// 8b — tone: the model rows turn red and re-measure, now one per harness by the share of its sessions with a yell
export function toneSlide(st: Ctx): Slide {
  const { D, COPY } = st;
  const C = COPY.slides.tone,
    T = need(D.tone);
  const hs = Object.entries(T.perHarness)
    .map(([h, c]) => ({ h, c, rate: c.sessions ? c.sessionsYelled / c.sessions : 0 }))
    .sort((a, b) => b.rate - a.rate)
    .slice(0, 6);
  // bars measure against at least a quarter of all sessions, so a harness you yell at half the time fills the row and 3% stays a sliver
  const ids = ["a", "j", "k", "l", "m", "n"],
    x0 = 6.1,
    maxW = 11.45 - x0,
    y0 = 1.3,
    rh = 0.78,
    best = need(hs[0]),
    top = Math.max(best.rate, 0.25),
    rate = T.sessions ? T.sessionsYelled / T.sessions : 0,
    pct = rate * 100,
    // the swears slide that follows counts them
    swore = st.has.swears ? 0 : T.swore;
  const blocks: Record<string, BlockSpec> = {},
    text: TextItem[] = [];
  hs.forEach(({ h, rate }, i) => {
    // every harness tied for the top rate gets the bright bar
    const lead = fRate(rate) === fRate(best.rate),
      w = Math.max(0.15, (rate / top) * maxW),
      y = y0 + i * rh;
    blocks[need(ids[i])] = {
      r: [x0, y, w, rh],
      c: lead ? "ink" : "deadbg",
      rad: 5,
      from: [x0, y, 0, rh],
      delay: i * 50,
      z: lead ? 3 : 2,
    };
    const inside = w > 3.2;
    text.push({
      k: "m",
      cls: "vc",
      s: 17,
      x: inside ? x0 + 0.25 : x0 + w + 0.15,
      y: y + rh / 2,
      c: inside ? (lead ? "paper" : "dead") : "paper",
      html: `${logo(st, h)}${nm(HARNESS[h] || h)}<b>${fRate(rate)}</b>`,
    });
  });
  const calm = need(hs.at(-1)),
    // rates that print the same count as a tie, so 3 of 30 and 4 of 40 never rank
    tie = hs.length > 1 && fRate(best.rate) === fRate(calm.rate);
  text.push(
    {
      id: "n",
      k: "num",
      x: 0.8,
      y: 0.9,
      s: 170,
      // one yell in thousands of chats keeps two decimals rather than reading 0.0%
      count:
        pct < 0.1
          ? pct && Math.max(0.01, Math.round(pct * 100) / 100)
          : pct < 10
            ? Math.round(pct * 10) / 10
            : Math.min(Math.round(pct), pct < 100 ? 99 : 100),
      dec: pct < 0.1 ? 2 : pct < 10 ? 1 : 0,
      // a near-total rate reads ">99%", like its bar label
      pre: pct < 100 && Math.round(pct) >= 100 ? ">" : "",
      suf: "%",
      fit: 4.8,
    },
    { id: "h", k: "h", x: 0.8, below: "n", gap: 24, s: 72, t: C.head, fit: 4.8 },
    {
      id: "b",
      k: "p",
      x: 0.8,
      below: "h",
      gap: 36,
      w: 4.8,
      s: 25,
      cls: "list",
      html: [
        // name only the kinds of yelling that happened
        esc(
          fill(
            T.shouted && swore
              ? C.body
              : T.shouted
                ? C.bodyShouted
                : swore
                  ? C.bodySwore
                  : C.bodyPlain,
            {
              yelled: comma(T.yelled),
              prompts: comma(T.prompts),
              shouted: comma(T.shouted),
              swore: comma(T.swore),
            },
          ),
        ),
        // counts next to the rate, so a harness you barely use reads as a few sessions, not a habit
        // rates that print the same get one hedged line, and a printed rate shared with the runner-up names no hardest or easiest
        tie && esc(best.rate ? C.same : C.sameNever),
        !tie &&
          (hs.length === 1 || fRate(best.rate) !== fRate(need(hs[1]).rate)) &&
          fill(esc(hs.length > 1 ? C.harness : best.rate ? C.harnessOnly : C.calmNever), {
            harness: nm(HARNESS[best.h] || best.h),
            yelled: comma(best.c.sessionsYelled),
            sessions: comma(best.c.sessions),
          }),
        !tie &&
          hs.length > 1 &&
          fRate(calm.rate) !== fRate(need(hs.at(-2)).rate) &&
          fill(esc(calm.rate ? C.calm : C.calmNever), {
            harness: nm(HARNESS[calm.h] || calm.h),
            yelled: comma(calm.c.sessionsYelled),
            sessions: comma(calm.c.sessions),
          }),
        T.thanked > 0 && esc(fill(C.thanks, { thanks: comma(T.thanked) })),
      ]
        .filter(Boolean)
        .map((l) => `<span>${l}</span>`)
        .join(""),
    },
  );
  return {
    name: "tone",
    bg: "dead",
    fg: "paper",
    verb: "split",
    wipeFrom: "a",
    stagger: 0,
    blocks,
    text,
  };
}

// the cloud shows this many words at most; the count above it sums them all
const CLOUD_WORDS = 14;
// the cloud's smallest and biggest word, in U
const CLOUD_MIN = 28,
  CLOUD_MAX = 156;

// 8c — swears: the count of swear words, then the words themselves as a cloud, each sized by the root of its count
export function swearsSlide(st: Ctx): Slide {
  const { D, COPY } = st;
  const C = COPY.slides.swears,
    T = need(D.tone),
    ranked = Object.entries(need(T.swears))
      .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))
      .slice(0, CLOUD_WORDS),
    total = Object.values(need(T.swears)).reduce((a, b) => a + b, 0),
    max = need(ranked[0])[1];
  // the biggest words in the middle of the run, so they land on its middle rows
  const order: number[] = [];
  ranked.forEach((_, rank) => (rank % 2 ? order.push(rank) : order.unshift(rank)));
  const cloud = order
    .map((rank) => {
      const [word, n] = need(ranked[rank]),
        size = (CLOUD_MIN + (CLOUD_MAX - CLOUD_MIN) * Math.sqrt(n / max)) / CLOUD_MAX,
        // the top word red, the next three in full, the rest dimmer
        c =
          rank === 0
            ? col("dead2")
            : rank < 4
              ? col("paper")
              : `color-mix(in srgb,${col("paper")} ${rank < 8 ? 72 : 50}%,transparent)`;
      return `<span style="font-size:${size.toFixed(3)}em;color:${c}">${esc(word)}</span>`;
    })
    .join("");
  return {
    name: "swears",
    bg: "ink",
    fg: "paper",
    verb: "split",
    stagger: 0,
    blocks: {},
    text: [
      { id: "n", k: "num", x: 0.8, y: 0.9, s: 170, count: total, sep: true, fit: 4.4 },
      { id: "h", k: "h", x: 0.8, below: "n", gap: 30, t: fill(C.head, { n: total }), fit: 4.6 },
      {
        id: "b",
        k: "p",
        x: 0.8,
        below: "h",
        gap: 40,
        w: 4.4,
        t: fill(C.body, { swore: comma(T.swore), prompts: comma(T.prompts) }),
      },
      { id: "note", k: "p", x: 0.8, below: "b", gap: 22, w: 4.4, c: "dead2", t: C.note },
      // centred on the cloud's band, rows 0.8 to 7.4; fit and fitH shrink it into the band
      {
        id: "cloud",
        k: "p",
        cls: "cloud vc",
        x: 5.8,
        y: 4.1,
        w: 5.9,
        s: CLOUD_MAX,
        fit: 5.9,
        fitH: 6.6,
        html: cloud,
      },
    ],
  };
}
