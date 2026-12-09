import { fill } from "../copy.ts";
import { HARNESS_NAMES as HARNESS, modelName, provider } from "../share-input.ts";
import { esc } from "../../ui.ts";
import {
  comma,
  type Ctx,
  days1,
  fixRows,
  fPct,
  fUsd,
  HARNESS_ICON,
  logo,
  longDate,
  longDateIn,
  nm,
  shortDate,
  need,
  PODIUM_IDS,
  tokUnit,
} from "./state.ts";
import type { BlockSpec, Slide, TextItem } from "./types.ts";

// 1 — welcome: one dot per harness in a row right of the headline, with the count under it; each dot
// stretches into its strip on the next slide
export function welcomeSlide(st: Ctx): Slide {
  const { COPY, ICON, W0, N, HH, CW, CH, IDS, HARNESS_ROWS, H_COLOR, H_ID, has } = st;
  const C = COPY.slides.welcome;
  // the row is centred in the right half; many harnesses tighten the gap before the dots would leave it
  const blocks: Record<string, BlockSpec> = {},
    n = HARNESS_ROWS.length,
    dh = 1.25,
    d = (dh * CH) / CW,
    span = 4.6,
    gap = n > 1 ? Math.min(0.28 * d, (span - n * d) / (n - 1)) : 0,
    fits = n === 1 || gap >= 0.1 * d,
    // past that the dots shrink, with the gap a tenth of the shrunk dot so the row never collapses
    size = fits ? d : span / (n + 0.1 * (n - 1)),
    g = n > 1 ? (fits ? gap : 0.1 * size) : 0,
    rowW = n * size + (n - 1) * g,
    x0 = 8.85 - rowW / 2,
    yTop = 2.2,
    hgt = (size * CW) / CH;
  HARNESS_ROWS.forEach(({ h }, i) => {
    const icon = HARNESS_ICON[h];
    blocks[H_ID[h] || need(IDS[10 + i])] = {
      r: [x0 + i * (size + g), yTop + (dh - hgt) / 2, size, hgt],
      c: H_COLOR[h] || "h",
      rad: 999,
      gap: 0,
      z: 2,
      // the dots land one after another, left to right
      delay: i * 90,
      acc:
        icon && ICON[icon]
          ? { t: "logo", name: icon, c: "paper", px: Math.round(44 * (size / d)) }
          : null,
    };
  });
  const v = {
    days: N,
    from: longDate(W0.firstDay),
    to: longDate(W0.lastDay),
    harnesses: new Intl.ListFormat("en", { type: "conjunction" }).format(
      HARNESS_ROWS.map((r) => HARNESS[r.h] || r.h),
    ),
  };
  const text: TextItem[] = [
    {
      id: "h",
      k: "h",
      x: 0.8,
      y: 1.6,
      s: 104,
      t: fill(N === 1 ? C.headOne : C.head, v),
      fit: 5.0,
    },
    { k: "p", x: 0.8, below: "h", gap: 36, w: 4.7, o: 0.7, t: C.local },
    { id: "st", k: "p", x: x0, y: yTop + (dh + hgt) / 2 + 0.3, t: fill(C.stat, { n }) },
    {
      k: "m",
      cls: "wrap",
      x: x0,
      below: "st",
      gap: 8,
      w: 11.4 - x0,
      o: 0.6,
      t: v.harnesses,
    },
    { id: "hint", k: "m", x: 0.8, y: 6.5, t: fill(C.hint, v), o: 0.6 },
  ];
  if (!has.doctor) {
    text.push({
      id: "s",
      k: "btn",
      x: 0.8,
      y: 5.3,
      solid: true,
      t: COPY.slides.doctor.share,
      act: "share",
    });
    // settings fixes save no tokens, so they come without a doctor slide; the prompt stays one press away
    if (HH && fixRows(st).length)
      text.push({
        id: "f",
        k: "btn",
        after: "s",
        gap: 14,
        t: COPY.slides.doctor.fix,
        act: "fix",
      });
  }
  return {
    name: "welcome",
    bg: "paper",
    fg: "ink",
    verb: "repack",
    stagger: 0,
    blocks,
    text,
    // the brand chip sits under the hint as a large credit, then travels to its footer corner on the next slide
    brand: "hint",
  };
}

// 2 — N days: one strip per harness, a block per run of days it was used, most active days first; every label starts at the axis, above its lane
export function daysSlide(st: Ctx): Slide {
  const { D, COPY, W0, N, IDS, HARNESS_ROWS, H_COLOR, H_ID, DAYS_ROWS } = st;
  const C = COPY.slides.days;
  // "still on disk" only when Claude Code's cleanup is what cut the history off: core found a retention
  // no longer than the window (the keep-a-year fix) and the chats span about the 30-day default
  const cleanup = D.doctor.settingsFixes.some(
      (f) => f.harness === "claude-code" && f.rule === "short-history",
    ),
    // `--days` cut usage history, so the first chat here need not be the oldest on the machine, and
    // the cleanup can't explain what the cut dropped from other harnesses
    full = W0.usageDays !== undefined,
    trimmed =
      !full &&
      cleanup &&
      HARNESS_ROWS.some((r) => r.h === "claude-code" && r.span >= 28 && r.span <= 31);
  const x0 = 5.5,
    span = 5.9,
    dw = span / N,
    { y0, rh, bh } = DAYS_ROWS;
  const blocks: Record<string, BlockSpec> = {},
    text: TextItem[] = [];
  HARNESS_ROWS.forEach(({ h, n, runs, more }, i) => {
    const y = y0 + i * rh,
      own = H_ID[h] || need(IDS[10 + i]);
    // one block per run of days, so a pause shows as a gap
    runs.forEach(([a, len], k) => {
      blocks[k === 0 ? own : need(more[k - 1])] = {
        r: [x0 + a * dw, y, len * dw, bh],
        c: H_COLOR[h] || "h",
        rad: 6,
        gap: 0,
      };
    });
    text.push({
      k: "m",
      s: 15,
      x: x0,
      y: y - 0.3,
      html: `${logo(st, HARNESS_ICON[h])}${nm(HARNESS[h] || h)}<b>${days1(st, n)}</b>`,
    });
    // a faint lane under each strip ties a short, late strip back to its label
    if (i < HARNESS_ROWS.length - 1)
      text.push({ k: "rule", x: x0, y: y + bh + 0.1, w: span, hpx: 1, o: 0.12 });
  });
  const order = HARNESS_ROWS;
  // the date axis: a rule under the last strip, a tick every 7 days and at both ends, the dates under the end ticks
  const yR = y0 + (order.length - 1) * rh + bh + 0.2,
    tk = 0.09;
  text.push({ k: "rule", x: x0, y: yR, w: span, hpx: 1.5, o: 0.45 });
  for (let d = 0; d <= N; d += 7)
    text.push({ k: "rule", x: x0 + d * dw, y: yR, wpx: 1.5, h: tk, o: 0.45 });
  if (N % 7) text.push({ k: "rule", x: x0 + span, y: yR, wpx: 1.5, h: tk, o: 0.45 });
  text.push({ k: "m", x: x0, y: yR + tk + 0.06, t: shortDate(W0.firstDay), o: 0.6 });
  // one day: its date once
  if (W0.lastDay !== W0.firstDay)
    text.push({
      k: "m",
      x: x0 + span,
      y: yR + tk + 0.06,
      a: "r",
      t: shortDate(W0.lastDay),
      o: 0.6,
    });
  text.push(
    { id: "n", k: "num", x: 0.8, y: 1.05, count: N, fit: 4.4 },
    {
      id: "h",
      k: "h",
      x: 0.8,
      below: "n",
      gap: 6,
      s: 96,
      t: fill(trimmed ? C.head : full ? C.headFull : C.headNew, { days: N }),
      fit: 4.4,
    },
    {
      k: "p",
      x: 0.8,
      below: "h",
      gap: 40,
      w: 4.3,
      t: fill(
        trimmed
          ? C.body
          : full
            ? N === 1
              ? C.bodyFullOne
              : C.bodyFull
            : N === 1
              ? C.bodyOne
              : C.bodyNew,
        {
          from: longDateIn(W0.firstDay, W0.lastDay),
          to: longDate(W0.lastDay),
        },
      ),
    },
  );
  return { name: "days", bg: "paper", fg: "ink", gap: 0, verb: "repack", blocks, text };
}

// 3 — tokens: flood
export function tokensSlide(st: Ctx): Slide {
  const { D, COPY } = st;
  const C = COPY.slides.tokens,
    novels = D.totals.tokens / 1e5,
    unit = tokUnit(D.totals.tokens);
  return {
    name: "tokens",
    bg: "paper",
    fg: "paper",
    verb: "flood",
    blocks: {
      d: {
        r: [0, 0, 12, 8],
        c: "skill",
        rad: 0,
        z: 10,
        acc: { t: "circle", c: "skill2", s: 1.5, at: [1, 1] },
      },
    },
    text: [
      {
        id: "n",
        k: "num",
        x: 0.8,
        y: 1.0,
        s: 230,
        count: D.totals.tokens / unit[0],
        dec: unit[2],
        suf: unit[1],
        fit: 10.4,
      },
      { id: "h", k: "h", x: 0.8, below: "n", gap: 2, s: 150, t: C.head, fit: 10.4 },
      {
        k: "p",
        x: 0.8,
        below: "h",
        gap: 44,
        w: 4.6,
        // under 100k tokens there is no whole novel to count; three figures, like the headline
        t: [
          fill(novels < 1 ? C.bodySmall : C.body, {
            novels:
              novels >= 1e6
                ? (novels / 1e6).toFixed(1) + " million"
                : Number(novels.toPrecision(3)).toLocaleString("en-US"),
          }),
          fill(D.totals.sessions.subagent ? C.startedAgents : C.started, {
            sessions: comma(D.totals.sessions.main),
            subagents: comma(D.totals.sessions.subagent),
          }),
        ].join(" "),
      },
    ],
  };
}

// 4 — dollars: the flood becomes the background; the top three models rise from the floor as a podium, first in the
// middle, standing on a plinth that names the next ones, each under a column
export function dollarsSlide(st: Ctx): Slide {
  const { D, COPY, CH, U, priced, cacheShare } = st;
  const placed = priced.slice(0, 3),
    named = priced.slice(3, 5),
    shownUsd = [...placed, ...named].reduce((a, m) => a + m.usd, 0);
  // "N more" counts every other model, unpriced ones included; its dollars are whatever the shown ones leave
  const restN = D.models.length - placed.length - named.length,
    rest = D.dollars.usd - shownUsd;
  const solo = placed.length === 1;
  const cells = [
    ...named.map(
      (m, i) =>
        `${placed.length + i + 1}&nbsp;${logo(st, provider(m.model))}${nm(modelName(m.model))}<b>${fUsd(m.usd)}</b>`,
    ),
    ...(restN > 0 && rest >= 0.5
      ? [`${esc(fill(COPY.more, { n: restN }))}<b>${fUsd(rest)}</b>`]
      : []),
  ];
  const plinth = !solo && cells.length > 0;
  const cw = solo ? 3.4 : 1.7,
    step = cw + 0.15,
    x0 = solo ? 7.4 : 6.2,
    floor = plinth ? 7.12 : 8;
  const podium = [
    { id: "e", x: x0 + (solo ? 0 : step), top: 1.25 },
    { id: PODIUM_IDS[0], x: x0, top: 2.75 },
    { id: PODIUM_IDS[1], x: x0 + 2 * step, top: 3.85 },
  ];
  const blocks: Record<string, BlockSpec> = {
    d: { r: [0, 0, 12, 8], c: "skill", rad: 0, z: 0, absorb: true },
  };
  const text: TextItem[] = [],
    ranks: TextItem[] = [];
  placed.forEach((m, rank) => {
    const { id, x, top } = need(podium[rank]),
      h = floor - top,
      lp = rank ? 38 : 46;
    blocks[id] = {
      r: [x, top, cw, h],
      c: "paper",
      rad: 8,
      from: "bottom",
      z: 2,
      dur: 1150 - rank * 150,
      delay: 120 + rank * 160,
      acc: {
        t: "logo",
        name: provider(m.model) ?? "",
        c: "skill",
        px: lp,
        at: [0.5, ((lp / 2 + 30) * U) / (h * CH)],
      },
    };
    text.push({
      k: "m",
      s: 17,
      cls: "stack wrap",
      x: x + 0.14,
      y: top + ((lp + 50) * U) / CH,
      w: cw - 0.28,
      c: "skill",
      fit: cw - 0.28,
      html: `${nm(modelName(m.model))}<b>${fUsd(m.usd)}</b>`,
    });
    if (!solo)
      ranks.push({
        k: "h",
        s: 88,
        x: x + 0.14,
        y: floor - 0.2 - (88 * 0.9 * U) / CH,
        c: "skill",
        o: 0.16,
        t: String(rank + 1),
      });
  });
  if (plinth) {
    const py = floor + 0.1;
    blocks[PODIUM_IDS[2]] = {
      r: [x0, py, 2 * step + cw, 8.4 - py],
      c: "paper",
      rad: 8,
      from: "bottom",
      z: 2,
      delay: 40,
    };
    cells.forEach((html, i) =>
      text.push({
        k: "m",
        s: 16,
        cls: "stack wrap ctr",
        x: x0 + i * step + 0.1,
        y: py + 0.13,
        w: cw - 0.2,
        c: "skill",
        fit: cw - 0.2,
        html,
      }),
    );
  }
  const C = COPY.slides.dollars;
  text.push(
    {
      id: "n",
      k: "num",
      x: 0.8,
      y: 1.15,
      s: 150,
      // under a dollar, a fixed "<$1" rather than "$0" or a count from "<$0"
      ...(D.dollars.usd < 1 ? { t: fUsd(D.dollars.usd) } : { count: D.dollars.usd, pre: "$" }),
      sep: true,
      fit: 5.4,
    },
    { id: "h", k: "h", x: 0.8, below: "n", gap: 30, t: C.head, fit: 5.4 },
    {
      id: "b",
      k: "p",
      x: 0.8,
      below: "h",
      gap: 40,
      w: 4.6,
      t: fill(D.dollars.unpricedTokens > 0 ? C.partial : C.body, {
        date: shortDate(D.dollars.prices.fetched),
        // a share, not two 13-digit counts: ">99%" when only a sliver has no price
        priced: fPct(D.dollars.pricedTokens / (D.dollars.pricedTokens + D.dollars.unpricedTokens)),
      }),
    },
  );
  if (cacheShare >= 0.01)
    text.push({
      k: "p",
      x: 0.8,
      below: "b",
      gap: 22,
      w: 4.6,
      c: "skill2",
      html: fill(esc(C.cache), { cache: `<b>${(cacheShare * 100).toFixed(1)}%</b>` }),
    });
  text.push(...ranks);
  return {
    name: "dollars",
    bg: "skill",
    fg: "paper",
    verb: "rise",
    bgFrom: "d",
    blocks,
    text,
  };
}

// 5 — limits: the column becomes the page; each week of the plan's limit rises as a bar, full weeks in orange
export function limitsSlide(st: Ctx): Slide {
  const { D, COPY, DAY_IDS } = st;
  const C = COPY.slides.limits,
    L = need(D.limits);
  const weeks = L.perWeek,
    x0 = 6.1,
    span = 5.35,
    slot = span / weeks.length,
    base = 7.05,
    maxH = 4.9;
  // the week that held the most dollars is 'e', so the busiest-day bar comes out of it next
  const top = weeks.reduce((b, w, i) => (w.usd > need(weeks[b]).usd ? i : b), 0),
    rest = DAY_IDS.filter((id) => id !== "e");
  const blocks: Record<string, BlockSpec> = {},
    text: TextItem[] = [];
  weeks.forEach((w, i) => {
    const v = Math.min(w.peakPct, 100) / 100,
      id = i === top ? "e" : need(rest[i]);
    blocks[id] = {
      r: [x0 + i * slot, base - Math.max(v, 0.012) * maxH, slot, Math.max(v, 0.012) * maxH],
      c: w.peakPct >= 100 ? "mcp" : "skill",
      rad: 4,
      gap: 8,
      z: i === top ? 3 : 2,
      from: "bottom",
      delay: 80 + i * 40,
    };
  });
  const dateOf = (resetsAt: number) =>
    shortDate(new Date(resetsAt * 1000).toISOString().slice(0, 10));
  text.push(
    { k: "rule", x: x0, y: base - maxH, w: span, hpx: 1.5, o: 0.35 },
    { k: "m", cls: "ax", x: x0 + span, y: base - maxH - 0.32, a: "r", t: C.full, o: 0.6 },
    { k: "rule", x: x0, y: base, w: span, hpx: 1.5, o: 0.35 },
    {
      k: "m",
      cls: "ax",
      x: x0,
      y: base + 0.12,
      t: dateOf(need(weeks[0]).resetsAt),
      o: 0.6,
    },
    {
      k: "m",
      cls: "ax",
      x: x0 + span,
      y: base + 0.12,
      a: "r",
      t: dateOf(need(weeks.at(-1)).resetsAt),
      o: 0.6,
    },
    {
      id: "n",
      k: "num",
      x: 0.8,
      y: 1.15,
      s: 150,
      count: L.usdPer1Pct,
      pre: "$",
      dec: 2,
      fit: 4.8,
    },
    {
      id: "h",
      k: "h",
      x: 0.8,
      below: "n",
      gap: 30,
      s: 72,
      t: fill(C.head, { harness: HARNESS[L.harness] || L.harness }),
      fit: 4.8,
    },
    {
      id: "b",
      k: "p",
      x: 0.8,
      below: "h",
      gap: 36,
      w: 4.7,
      t: fill(L.maxedWeeks ? C.body : C.bodyNever, {
        full: fUsd(L.usdFullWeek),
        maxed: L.maxedWeeks,
        weeks: L.weeks,
      }),
    },
  );
  if (L.claudeReached)
    text.push({
      k: "p",
      x: 0.8,
      below: "b",
      gap: 22,
      w: 4.7,
      o: 0.62,
      t: fill(C.claude, { n: comma(L.claudeReached) }),
    });
  return {
    name: "limits",
    bg: "paper",
    fg: "ink",
    verb: "repack",
    wipeFrom: "e",
    blocks,
    text,
  };
}
