import { esc } from "../../ui.ts";
import { fill } from "../copy.ts";
import { HARNESS_NAMES as HARNESS, modelName, provider } from "../share-input.ts";
import { ACTIONS } from "./nav.ts";
import {
  clamp,
  comma,
  type Ctx,
  div,
  fPct,
  gridRect,
  HARNESS_ICON,
  logo,
  longDate,
  need,
  nm,
  type Story,
  weekday,
} from "./state.ts";
import { bezier, col, CSS_EZ, DUR, T_OUT, T_SET } from "./style.ts";
import type {
  BarHit,
  NumFormat,
  NumText,
  RoundHit,
  Slide,
  TextItem,
  TextRow,
  WrappedDay,
} from "./types.ts";

/* ---------- text: never travels, only wipes ---------- */
const OPEN = "inset(-25% -8% -35% -8%)";

const SHUT_R = "inset(-25% -8% -35% 108%)";

const SHUT_L = "inset(-25% 108% -35% -8%)";

const SHUT_B = "inset(135% -8% -35% -8%)";

const BRAND_K = 1.5;

function fmtNum(v: number, it: NumFormat) {
  let s = v.toFixed(it.dec ?? 0);
  if (it.sep) s = s.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return (it.pre ?? "") + s + (it.suf ?? "");
}

function makeText(st: Story, it: TextItem, S: Slide): TextRow {
  const { doc, textEl } = st;
  const el = doc.createElement(it.k === "btn" ? "button" : "div");
  el.className = "t " + it.k + (it.cls ? " " + it.cls : "");
  textEl.append(el);
  if (it.id) el.dataset.tid = it.id;
  if (it.x != null) {
    el.style.left = (it.x / 12) * 100 + "%";
    if (it.a === "r") {
      el.style.right = ((12 - it.x) / 12) * 100 + "%";
      el.style.left = "auto";
      el.style.textAlign = "right";
    }
  }
  if (it.y != null) el.style.top = (it.y / 8) * 100 + "%";
  if (it.k !== "rule" && it.w != null) el.style.width = (it.w / 12) * 100 + "%";
  if (it.s) el.style.fontSize = `calc(var(--u)*${it.s})`;
  el.style.color = col(it.c || S.fg);
  if (it.o != null) el.style.opacity = String(it.o);
  fillText(st, el, it, S);
  return { it, el };
}

/** What the item says, or draws; a line takes its size from the grid or from px. */
function fillText(st: Story, el: HTMLElement, it: TextItem, S: Slide) {
  switch (it.k) {
    case "rule":
      if (it.wpx !== undefined) {
        el.style.width = it.wpx * st.U + "px";
        el.style.height = (it.h / 8) * 100 + "%";
      } else {
        el.style.width = (it.w / 12) * 100 + "%";
        el.style.height = it.hpx * st.U + "px";
      }
      break;
    case "btn": {
      el.setAttribute("type", "button");
      const label = st.doc.createElement("span");
      label.textContent = it.t;
      el.append(label);
      if (it.solid) {
        el.classList.add("solid");
        el.style.setProperty("--btn-on", col(S.bg));
      }
      el.addEventListener("pointerdown", (e) => e.stopPropagation());
      el.addEventListener("pointerup", (e) => e.stopPropagation());
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        ACTIONS[it.act](st, el);
      });
      break;
    }
    case "num":
      if (it.count === undefined) {
        el.textContent = it.t;
        break;
      }
      el.textContent = fmtNum(it.count, it);
      el.dataset.final = el.textContent;
      el.style.width =
        el.getBoundingClientRect().width / parseFloat(getComputedStyle(el).fontSize) + 0.04 + "em";
      break;
    default:
      if (it.html !== undefined) el.innerHTML = it.html;
      else el.textContent = it.t;
  }
}

// the last line's baseline, in viewport px: an empty inline-block sits on it
function baselineOf(st: Story, el: Element) {
  const { doc } = st;
  const m = doc.createElement("span");
  m.style.cssText = "display:inline-block;width:0;height:0;vertical-align:baseline";
  el.append(m);
  const y = m.getBoundingClientRect().bottom;
  m.remove();
  return y;
}

/* place text relative to other text, so longer copy pushes its neighbours instead of running into them */
function layoutText(st: Story, rows: TextRow[]) {
  const byId: Record<string, HTMLElement> = {};
  for (const { it, el } of rows) if (it.id) byId[it.id] = el;
  const elOf = (id: string) => need(byId[id]);
  for (const { it, el } of rows) {
    if (it.fit) {
      const max = it.fit * st.CW,
        // a centred child wider than the box spills to the left too, where scrollWidth misses it
        w = Math.max(
          el.getBoundingClientRect().width,
          el.scrollWidth,
          ...[...el.children].map((c) => c.getBoundingClientRect().width),
        );
      if (w > max) el.style.fontSize = (parseFloat(getComputedStyle(el).fontSize) * max) / w + "px";
    }
    // wrapped text gets shorter by more than its font does, so step down until it fits
    if (it.fitH)
      for (let step = 0; step < 12 && el.getBoundingClientRect().height > it.fitH * st.CH; step++)
        el.style.fontSize = parseFloat(getComputedStyle(el).fontSize) * 0.92 + "px";
    if (it.below) {
      const r = elOf(it.below).getBoundingClientRect();
      el.style.top = Math.max((it.y ?? 0) * st.CH, r.bottom + (it.gap ?? 0) * st.U) + "px";
    }
    if (it.baseOn)
      // a list's lines are block spans: the marker goes in the last one, not on a new line after it
      el.style.top =
        el.offsetTop +
        baselineOf(st, elOf(it.baseOn)) -
        baselineOf(st, el.lastElementChild ?? el) +
        "px";
    if (it.after) {
      const r = elOf(it.after).getBoundingClientRect();
      el.style.left = r.right + (it.gap ?? 0) * st.U + "px";
      el.style.top = r.top + "px";
    }
    if (it.side !== undefined) {
      const ref = elOf(it.side),
        r = ref.getBoundingClientRect(),
        left = r.right + (it.gap ?? 0) * st.U;
      el.dataset.side = it.side;
      ref.dataset.sideRef = it.side;
      el.style.left = left + "px";
      el.style.width = Math.max(0, it.right * st.CW - left) + "px";
      // measured from the number's top, then moved down to share its baseline
      el.style.top = r.top + "px";
      el.style.top = r.top + baselineOf(st, ref) - baselineOf(st, el) + "px";
    }
  }
}

export const fTok = (n: number) =>
  n >= 1e9 ? (n / 1e9).toFixed(2) + "B" : n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : comma(n);

export const popRow = (k: string, v: string, mix?: boolean) =>
  `<div class="prow${mix ? " mix" : ""}"><span>${k}</span><span>${v}</span></div>`;

function popHtml(st: Ctx, d: WrappedDay) {
  const { D, COPY } = st;
  const C = COPY.slides.busiest.pop,
    row = popRow;
  const h =
    `<div class="pd">${esc(fill(C.date, { weekday: weekday(d.day), date: longDate(d.day) }))}</div>` +
    row(esc(C.tokens), fTok(d.tokens)) +
    row(esc(C.sessions), comma(d.sessions)) +
    row(esc(C.subagents), comma(d.subagentSessions)) +
    row(esc(C.requests), comma(d.requests));
  // the day's top agents and models, from the report's per-day usage; a group with one entry says nothing new and is left out
  const mix = D.dayMix[d.day],
    total = d.tokens || 1,
    groups: string[] = [];
  if (mix)
    for (const [list, name, icon] of [
      [mix.h, (k: string) => HARNESS[k] || k, (k: string) => HARNESS_ICON[k]],
      [mix.m, modelName, provider],
    ] as const) {
      const top = list.filter(([, t]) => t / total >= 0.01).slice(0, 2);
      if (top[0] && top[0][1] / total < 0.995)
        groups.push(
          top
            .map(([k, t]) => row(`${logo(st, icon(k))}${nm(name(k))}`, fPct(t / total), true))
            .join(""),
        );
    }
  return h + groups.map((g) => '<div class="ps"></div>' + g).join("");
}

export function showPop(st: Story, el: HTMLElement, html: string) {
  const { hitsEl, popEl, RM } = st;
  st.popFor?.classList.remove("on");
  st.popFor = el;
  el.classList.add("on");
  popEl.innerHTML = html;
  st.cells?.highlight(el.dataset.cell ? +el.dataset.cell : null);
  popEl.setAttribute("aria-hidden", "false");
  const cx = Number(el.dataset.cx),
    top = Number(el.dataset.top),
    hw = Number(el.dataset.hw ?? 0),
    pw = popEl.offsetWidth,
    ph = popEl.offsetHeight,
    m = 12 * st.U;
  // above the bar while that stays inside the chart; beside it on tall bars, so it never covers the headline
  const chartTop = Math.min(
    ...[...hitsEl.querySelectorAll<HTMLElement>(".hit")].map(
      (c) => Number(c.dataset.top) || Infinity,
    ),
  );
  let x = clamp(cx - pw / 2, m, st.W - pw - m),
    y = top - ph - 12 * st.U;
  // a skill dot's pile has open space above it, and the lists beside it would be covered
  const overDot = el.classList.contains("dot") && y >= m;
  if (y < chartTop && !overDot) {
    const side = 16 * st.U + hw,
      beside = clamp(top, chartTop, st.H - ph - m);
    if (cx + side + pw <= st.W - m) [x, y] = [cx + side, beside];
    else if (cx - side - pw >= m) [x, y] = [cx - side - pw, beside];
    else {
      // no room on either side, as on a phone: centred under the target, or above it when it sits low
      const below = top + 2 * hw + 12 * st.U;
      y = below + ph <= st.H - m ? below : Math.max(m, top - ph - 12 * st.U);
    }
  }
  popEl.getAnimations().forEach((a) => a.cancel());
  popEl.style.transform = `translate(${x.toFixed(1)}px,${y.toFixed(1)}px)`;
  popEl.style.opacity = "1";
  if (!RM.matches)
    popEl.animate(
      [
        { opacity: 0, transform: `translate(${x.toFixed(1)}px,${(y + 6 * st.U).toFixed(1)}px)` },
        { opacity: 1, transform: `translate(${x.toFixed(1)}px,${y.toFixed(1)}px)` },
      ],
      { duration: 160, easing: T_SET },
    );
}

export function hidePop(st: Story, el?: HTMLElement) {
  const { popEl } = st;
  if (el && el !== st.popFor) return;
  st.popFor?.classList.remove("on");
  st.popFor = null;
  st.cells?.highlight(null);
  popEl.setAttribute("aria-hidden", "true");
  popEl.getAnimations().forEach((a) => a.cancel());
  popEl.style.opacity = "0";
}

// one line per popover row, its cells joined by spaces
function plainText(st: Story, html: string) {
  const { doc } = st;
  const t = doc.createElement("template");
  t.innerHTML = html;
  return [...t.content.children]
    .filter((r) => !r.classList.contains("ps"))
    .map((r) =>
      r.children.length ? [...r.children].map((c) => c.textContent).join(" ") : r.textContent,
    )
    .join(", ");
}

/** A project cell or a skill dot: a circle on the stage. */
function placeRoundHit(st: Story, el: HTMLElement, h: RoundHit) {
  const { x, y } = h.round,
    r = h.round.r * 0.92;
  el.classList.add(h.dot ? "dot" : "round");
  el.style.left = x - r + "px";
  el.style.top = y - r + "px";
  el.style.width = el.style.height = 2 * r + "px";
  el.dataset.cx = String(x);
  el.dataset.hw = String(r);
  el.dataset.top = String(y - r);
  if (h.cell != null) el.dataset.cell = String(h.cell);
  // a skill dot has no cell to light, so its ring hugs the dot, a little outside it
  if (h.dot) el.style.setProperty("--di", r - h.dot - 3 * st.U + "px");
  return h.html;
}

/** A busiest-day column: the bar itself, grown upward to a minimum height. */
function placeBarHit(st: Story, el: HTMLElement, h: BarHit) {
  const bar = gridRect(st, h.r, h.gap * st.U),
    minH = h.minH * st.U;
  const hh = Math.max(bar.h, minH),
    top = bar.y + bar.h - hh;
  el.style.left = bar.x + "px";
  el.style.top = top + "px";
  el.style.width = bar.w + "px";
  el.style.height = hh + "px";
  el.dataset.cx = String(bar.x + bar.w / 2);
  el.dataset.top = String(bar.y);
  el.dataset.day = h.day.day;
  el.dataset.bar = h.id;
  el.style.setProperty("--bt", bar.y - top - 3 * st.U + "px"); // the focus ring hugs the bar, even where the target is taller
  return popHtml(st, h.day);
}

function enterHits(st: Story, S: Slide) {
  const { hitsEl, hitHtml } = st;
  for (const h of S.hits ?? []) {
    const el = div("hit", hitsEl);
    const html = h.round ? placeRoundHit(st, el, h) : placeBarHit(st, el, h);
    el.tabIndex = 0;
    el.setAttribute("aria-label", plainText(st, html));
    hitHtml.set(el, html);
    el.setAttribute("aria-describedby", "pop");
    el.addEventListener("pointermove", () => {
      if (st.realMove && st.popFor !== el) showPop(st, el, html);
    });
    // a finger lifting off also leaves; touch closes the popover by tapping elsewhere
    el.addEventListener("pointerleave", (e) => e.pointerType === "mouse" && hidePop(st, el));
    el.addEventListener("focus", () => showPop(st, el, html));
    el.addEventListener("blur", () => hidePop(st, el));
  }
}

function exitHits(st: Story) {
  const { hitsEl } = st;
  hidePop(st);
  hitsEl.replaceChildren();
}

export function exitText(st: Story, immediate: boolean, delay = 0) {
  exitHits(st);
  for (const el of st.liveText) {
    if (immediate) {
      el.remove();
      continue;
    }
    const from = getComputedStyle(el).clipPath;
    el.getAnimations().forEach((a) => a.cancel());
    el.setAttribute("aria-hidden", "true");
    el.classList.add("leaving");
    if (el.dataset.shown !== "1" || !from || from === "none") {
      el.remove();
      continue;
    }
    const a = el.animate([{ clipPath: from }, { clipPath: SHUT_R }], {
      duration: 220,
      delay,
      easing: T_OUT,
      fill: "forwards",
    });
    a.onfinish = () => el.remove();
  }
  st.liveText = [];
}

function countUp(st: Story, el: HTMLElement, it: NumText, count: number, delay: number) {
  const dur = 1100,
    ez = bezier(0.16, 1, 0.3, 1),
    g = st.gen;
  el.textContent = fmtNum(0, it);
  setTimeout(() => {
    if (g !== st.gen) return;
    const t0 = performance.now();
    const tick = (now: number) => {
      if (g !== st.gen) return;
      const p = clamp((now - t0) / dur, 0, 1);
      el.textContent = p >= 1 ? fmtNum(count, it) : fmtNum(count * ez(p), it);
      if (p < 1) requestAnimationFrame(tick);
      else el.dataset.counted = "1";
    };
    requestAnimationFrame(tick);
  }, delay);
}

const isLabel = (it: TextItem) => it.k === "m" || it.k === "rule";

/** Each item with the ms its wipe starts: the number, then the headline, the sentence and the buttons, 70ms apart; the chart labels follow in a quick run. */
function planText(rows: TextRow[], at: number) {
  const plan: [TextRow, number][] = [];
  let li = 0,
    mi = 0;
  for (const row of rows) if (row.it.k === "num") plan.push([row, at]);
  const hasNum = plan.length > 0;
  for (const row of rows) {
    const { it } = row;
    if (isLabel(it)) plan.push([row, at + 110 + li++ * 12 + (it.wait ?? 0)]);
    else if (it.k !== "num") plan.push([row, at + (mi++ + (hasNum ? 1 : 0)) * 70]);
  }
  return plan;
}

export function enterText(st: Story, S: Slide, at: number, instant: boolean) {
  const rows = S.text.map((it) => makeText(st, it, S));
  layoutText(st, rows);
  for (const [{ it, el }, delay] of planText(rows, at)) {
    const count = it.k === "num" ? it.count : undefined;
    st.liveText.push(el);
    el.style.clipPath = OPEN;
    if (instant) {
      el.dataset.shown = "1";
      if (count !== undefined) el.dataset.counted = "1";
      continue;
    }
    if (it.fall) {
      fall(st, el, delay);
      continue;
    }
    const shut = it.k === "num" ? SHUT_B : SHUT_L;
    const rise = /^(num|h|p|btn)$/.test(it.k) ? 16 * st.U : 0,
      d = it.k === "num" ? 640 : isLabel(it) ? 420 : 520;
    el.animate(
      it.fade
        ? [
            { opacity: 0, transform: `translateY(${rise.toFixed(1)}px)` },
            { opacity: 1, transform: "translateY(0px)" },
          ]
        : rise
          ? [
              { clipPath: shut, transform: `translateY(${rise.toFixed(1)}px)` },
              { clipPath: OPEN, transform: "translateY(0px)" },
            ]
          : [{ clipPath: shut }, { clipPath: OPEN }],
      { duration: d, delay, easing: T_SET, fill: "backwards" },
    );
    setTimeout(() => {
      el.dataset.shown = "1";
    }, delay);
    if (it.k === "num" && count !== undefined) countUp(st, el, it, count, delay);
  }
  enterHits(st, S);
}

// each word drops from above the item and fades in over a soft band added on top of its box; the box's own edge
// cuts off anything above that band, so no word crosses the labels over it. The biggest land first
const FALL_EZ = "cubic-bezier(.32,.72,0,1)";
function fall(st: Story, el: HTMLElement, at: number) {
  const edge = 48 * st.U,
    first = el.firstElementChild!,
    was = first.getBoundingClientRect().top;
  // grow the box up by the band and down for descenders, then move it back so the words stay where layout put them
  el.style.padding = `${edge.toFixed(1)}px 0 ${(edge / 2).toFixed(1)}px`;
  el.style.marginTop = `${(was - first.getBoundingClientRect().top).toFixed(1)}px`;
  el.style.maskImage = `linear-gradient(transparent, #000 ${edge.toFixed(1)}px)`;
  const top = el.getBoundingClientRect().top;
  for (const word of el.querySelectorAll<HTMLElement>(".drop")) {
    const lift = word.getBoundingClientRect().bottom - top;
    word.animate(
      [
        { transform: `translateY(${(-lift).toFixed(1)}px)`, opacity: 0 },
        { opacity: 1, offset: 0.3 },
        { transform: "translateY(0px)", opacity: 1 },
      ],
      {
        duration: 820,
        delay: at + Number(word.dataset.rank) * 50,
        easing: FALL_EZ,
        fill: "backwards",
      },
    );
  }
  setTimeout(() => {
    el.dataset.shown = "1";
  }, at);
}

function brandTarget(st: Story, S: Slide) {
  const { markEl } = st;
  const hint = S.brand ? st.liveText.find((el) => el.dataset.tid === S.brand) : undefined;
  if (!hint) return { t: "none", bg: 1 };
  // the logo's left edge on the hint's left edge, the chip's ground faded out so it reads as a credit line
  const r = hint.getBoundingClientRect(),
    k = BRAND_K;
  const x = r.left - 8 * st.U * k - markEl.offsetLeft,
    y = r.bottom + 16 * st.U - 7 * st.U * k - markEl.offsetTop;
  return { t: `translate(${x.toFixed(1)}px,${y.toFixed(1)}px) scale(${k})`, bg: 0 };
}

export function placeBrand(st: Story, S: Slide, instant: boolean, delay = 0) {
  const { markEl, markBgEl } = st;
  const T = brandTarget(st, S),
    from = getComputedStyle(markEl).transform,
    fromBg = +getComputedStyle(markBgEl).opacity;
  st.brandAnims.forEach((a) => a.cancel());
  st.brandAnims = [];
  markEl.style.transform = T.t;
  markBgEl.style.opacity = String(T.bg);
  if (instant) return;
  // the chip travels with the blocks' move; its ground fades out early on the way in, back in late on the way out
  st.brandAnims = [
    markEl.animate([{ transform: from }, { transform: T.t }], {
      duration: DUR,
      delay,
      easing: CSS_EZ,
      fill: "backwards",
    }),
    markBgEl.animate([{ opacity: fromBg }, { opacity: T.bg }], {
      duration: DUR * 0.5,
      delay: delay + (T.bg ? DUR * 0.45 : 0),
      easing: "linear",
      fill: "backwards",
    }),
  ];
}
