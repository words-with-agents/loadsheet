import { wrappedData } from "@loadsheet/core";
import { fill } from "../copy.ts";
export { wrappedData };
import {
  addAcc,
  applyStatic,
  createBlock,
  drainCells,
  dropCells,
  enterParts,
  exitParts,
  floodCells,
  growCells,
  hiddenRest,
  isMoving,
  leaveCells,
  moveBlock,
  parkedBox,
  setBgInstant,
  setFillInstant,
  showCells,
  visualNow,
  wipeBg,
} from "./blocks.ts";
import {
  clamp,
  type Ctx,
  fixPrompt,
  gridRect,
  listen,
  measure,
  need,
  type Story,
} from "./state.ts";
import {
  col,
  DUR,
  EXIT_DUR,
  EZ,
  EZ_EXIT,
  EZ_FLOOD,
  EZ_RE,
  EZ_RISE,
  EZ_X,
  PAIR,
  STAG,
  T_IN,
} from "./style.ts";
import {
  animateText,
  brandTarget,
  exitText,
  hidePop,
  placeBrand,
  prepareText,
  showPop,
} from "./text.ts";
import type { ActionName, Block, Rect, Slide, Target } from "./types.ts";

const HOLD = 3500;

// Each temporary layer child has one effect. Keep its handle so replacing a layer
// can stop even the elements already on their way out without a style flush.
const effects = new WeakMap<Element, Animation>();
const crossfades = new WeakMap<Story, Animation>();

export function playEffect(el: Element, frames: Keyframe[], options: KeyframeAnimationOptions) {
  const anim = el.animate(frames, options);
  effects.set(el, anim);
  return anim;
}

export function cancelEffect(el: Element) {
  effects.get(el)?.cancel();
  effects.delete(el);
}

export function clearLayer(layer: HTMLElement) {
  for (const el of layer.children) cancelEffect(el);
  layer.replaceChildren();
}

/* ---------- resolve a slide into targets ---------- */
function resolve(st: Ctx, S: Slide) {
  const out: Record<string, Target> = {};
  for (const id of st.IDS) {
    const b = S.blocks[id];
    if (!b) {
      out[id] = { hidden: true };
      continue;
    }
    let L: Rect, r: number;
    if (b.dot) {
      const [cx, cy, d] = b.dot,
        s = d * st.U;
      L = { x: cx * st.CW - s / 2, y: cy * st.CH - s / 2, w: s, h: s };
      r = s / 2;
    } else {
      L = gridRect(st, b.r, (b.gap ?? S.gap ?? 7) * st.U);
      r = Math.min((b.rad ?? 6) * st.U, L.w / 2, L.h / 2);
    }
    out[id] = {
      hidden: false,
      L,
      V: { ...L, r, op: b.op ?? 1 },
      color: b.c,
      acc: b.acc ?? null,
      z: b.z ?? 1,
      from: b.from,
      dot: !!b.dot,
      absorb: b.absorb,
      delay: b.delay,
      dur: b.dur,
    };
  }
  return out;
}

export function later(st: Story, fn: () => void, ms: number) {
  const g = st.gen;
  st.timers.push(
    window.setTimeout(() => {
      if (g === st.gen) fn();
    }, ms),
  );
}

export function clearTimers(st: Story) {
  st.timers.forEach(clearTimeout);
  st.timers = [];
}

/** The slide `n` makes from the data as it stands. */
export const slideAt = (st: Story, n: number) => need(st.slides[n])(st);

// Keep the slide's stagger order independent of which slide was opened first.
function blocksFor(st: Story, targets: Record<string, Target>) {
  const parent = need(st.storyEl.querySelector<HTMLElement>("#blocks"));
  const rows: { B: Block; t: Target }[] = [];
  for (const id of st.IDS) {
    const t = need(Object.hasOwn(targets, id) ? targets[id] : undefined);
    if (t.hidden && !st.pool[id]) continue;
    const B = (st.pool[id] ??= createBlock(st, id, parent));
    rows.push({ B, t });
  }
  return rows;
}

function transition(st: Story, S: Slide, T: Record<string, Target>, from: string | null) {
  const { pool } = st;
  clearTimers(st);
  // a flood keeps the old slide (text and leaving blocks) on stage until it is spreading over them
  const flood = S.verb === "flood",
    hold = flood ? 320 : 0;
  exitText(st, false, hold);
  // Measure new text and brand anchor before block moves dirty hundreds of pooled elements.
  const textRows = prepareText(st, S);
  const brand = brandTarget(st, S, textRows);
  exitParts(st, T, false);
  // Only the Tokens flood can be carried into the Dollars background. If another slide reused its block,
  // let that block exit normally and let the wipe bring the colour.
  const rows = blocksFor(st, T).map(({ B, t }) => {
    const skipAbsorb = !t.hidden && t.absorb && (from !== "tokens" || B.hidden);
    return { B, t: skipAbsorb ? ({ hidden: true } as const) : t, v0: visualNow(B) };
  });
  const V0s = Object.fromEntries(rows.map(({ B, v0 }) => [B.id, v0]));
  const interrupted = rows.some(({ B }) => isMoving(B));
  // projects ↔ models is one move: hero "a" turns into the top row while the cells' membrane becomes the background
  const flooding = from === "projects" && S.name === "models" ? st.cells : null,
    draining = from === "models" && S.name === "projects" ? S.cells : undefined,
    pair = flooding ? 1 : draining ? -1 : 0;

  if (flooding) floodCells(st, flooding, S.bg);
  else if (draining) drainCells(st, draining, S.bg);
  else {
    leaveCells(st);
    if (S.cells) growCells(st, S.cells);
  }
  if (!pair && S.bgFrom && pool[S.bgFrom]?.hidden === false) {
    const v = need(V0s[S.bgFrom]);
    if (v.x <= 1 && v.y <= 1 && v.x + v.w >= st.W - 1 && v.y + v.h >= st.H - 1)
      setBgInstant(st, S.bg);
  }
  const src = S.wipeFrom ? V0s[S.wipeFrom] : undefined,
    wipeSrc = src && src.w > 0 ? src : null;
  const cx = S.wipeX != null ? S.wipeX * st.CW : wipeSrc ? wipeSrc.x + wipeSrc.w / 2 : st.W / 2,
    cy = wipeSrc ? wipeSrc.y + wipeSrc.h / 2 : st.H / 2;
  if (!pair) wipeBg(st, S.bg, cx, cy, S.wipeAt ?? 60, S.wipeDur ?? 900, S.wipe);

  // leavers first and fast, underneath; then the blocks that stay or arrive, biggest first
  const active = rows.filter(({ B, t }) => !(t.hidden && B.hidden));
  // blocks already on stage set off first, so none sits parked in its old shape while the rest moves; new ones follow
  const leavers = active.filter(({ t }) => t.hidden),
    movers = active
      .flatMap(({ B, t, v0 }) =>
        t.hidden ? [] : [{ B, t, on: B.hidden ? 0 : 1, a: Math.max(v0.w * v0.h, t.L.w * t.L.h) }],
      )
      .sort((p, q) => q.on - p.on || q.a - p.a);
  leavers.forEach(({ B, t }, i) =>
    moveBlock(
      st,
      B,
      t,
      {
        delay: (interrupted ? 0 : hold) + Math.min(i * 6, 90),
        dur: interrupted ? 260 : EXIT_DUR,
        ez: EZ_EXIT,
      },
      V0s,
    ),
  );

  const dur = interrupted ? 560 : DUR,
    ez = interrupted ? EZ_RE : flood ? EZ_FLOOD : EZ;
  // a slide can set its own order through per-block delays (stagger: 0)
  const step =
    movers.length > 1
      ? S.stagger != null && !interrupted
        ? S.stagger
        : Math.min(interrupted ? 14 : STAG, 330 / (movers.length - 1))
      : 0;
  const base = interrupted ? 0 : leavers.length ? 130 : 90;
  let land = base;
  movers.forEach(({ B, t, on }, i) => {
    const delay = base + i * step;
    // a block's own pace is for rising onto the stage; one already there moves with the rest, so its colour change
    // lands with the background's (the limits bar turning back into the dollars column)
    const rise = !interrupted && !on ? t.dur : undefined,
      bd = rise ?? dur,
      bdl = delay + (!interrupted && t.delay ? t.delay : 0);
    const hero = pair !== 0 && B.id === "a" && !interrupted;
    moveBlock(
      st,
      B,
      t,
      hero
        ? { delay: 0, dur: PAIR, ez: EZ_X, lead: pair }
        : {
            delay: bdl,
            dur: bd,
            ez: rise ? EZ_RISE : ez,
            arc: S.verb === "dots" && t.dot ? (i % 2 ? 1 : -1) : 0,
          },
      V0s,
    );
    land = Math.max(land, hero ? PAIR : bdl + bd);
  });
  for (const { B, t } of rows)
    if (!t.hidden && t.absorb)
      later(
        st,
        () => {
          B.tr?.anim?.cancel();
          B.tr = null;
          B.accs.forEach((A) => A.el.remove());
          B.accs = [];
          clearLayer(B.fillsEl);
          B.hidden = true;
          B.rest = hiddenRest(st);
          applyStatic(B);
        },
        land + 40,
      );
  if (S.parts) enterParts(st, S.parts, V0s, false);

  // the words start while the move is still settling (its decelerating half), so blocks and text land as one motion
  const textAt = hold + base + Math.round(dur * 0.42);
  animateText(st, S, textRows, textAt, false);
  st.settleAt = performance.now() + Math.max(land, textAt + 640);
  return brand;
}

/** A copy of the stage as it is, to fade out over the next slide; the cells' SVG keeps working in it. */
function ghostOf(worldEl: HTMLElement) {
  const ghost = worldEl.cloneNode(true) as HTMLElement; // cloneNode types its copy as a Node
  ghost.id = "ghost";
  ghost.setAttribute("aria-hidden", "true");
  // the cells' SVG keeps its ids under new names, so its filter and hatches still resolve in the copy
  ghost.querySelectorAll("[id]").forEach((n) => {
    if (n.closest(".cc")) n.id += "-ghost";
    else n.removeAttribute("id");
  });
  ghost.querySelectorAll(".cc [filter], .cc [fill]").forEach((n) => {
    for (const a of ["filter", "fill"]) {
      const v = n.getAttribute(a);
      if (v?.startsWith("url(#")) n.setAttribute(a, v.replace(/\)$/, "-ghost)"));
    }
  });
  return ghost;
}

function applyInstant(st: Story, S: Slide, T: Record<string, Target>, crossfade: boolean) {
  const { worldEl, cellsEl } = st;
  clearTimers(st);
  const a = crossfades.get(st);
  if (a) {
    const target = (a.effect as KeyframeEffect | null)?.target; // element.animate makes every animation here
    a.cancel();
    target?.remove();
    crossfades.delete(st);
  }
  const ghost = crossfade ? ghostOf(worldEl) : null;
  if (ghost) worldEl.after(ghost);
  cancelEffect(st.toastEl);
  exitText(st, true);
  const textRows = prepareText(st, S);
  const brand = brandTarget(st, S, textRows);
  exitParts(st, T, true);
  setBgInstant(st, S.bg);
  dropCells(st);
  clearLayer(cellsEl);
  if (S.cells) showCells(st, S.cells, "grown");
  for (const { B, t } of blocksFor(st, T)) {
    const parked = B.hidden && !B.tr;
    B.tr?.anim?.cancel();
    B.tr = null;
    if (B.accs.length) {
      for (const A of B.accs) {
        A.tr?.anim?.cancel();
        A.reveal?.cancel();
      }
      B.accsEl.replaceChildren();
      B.accs = [];
    }
    if (t.hidden || t.absorb) {
      B.hidden = true;
      B.rest = hiddenRest(st);
      B.L = parkedBox(st);
      if (!parked) {
        clearLayer(B.fillsEl);
        applyStatic(B);
      }
      continue;
    }
    B.hidden = false;
    B.L = t.L;
    B.rest = t.V;
    B.el.style.zIndex = String(t.z);
    setFillInstant(B, t.color);
    applyStatic(B);
    if (t.acc) {
      const A = addAcc(st, B, t.acc, t.L);
      A.el.style.transform = "none";
      B.accs.push(A);
    }
  }
  if (S.parts) enterParts(st, S.parts, {}, true);
  animateText(st, S, textRows, 0, true);
  st.settleAt = performance.now();
  if (ghost) {
    const fade = ghost.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration: 150,
      easing: "linear",
      fill: "forwards",
    });
    crossfades.set(st, fade);
    fade.onfinish = () => {
      ghost.remove();
      if (crossfades.get(st) === fade) crossfades.delete(st);
    };
  }
  return brand;
}

function updateProgress(st: Story, n: number) {
  const { html, slides, AUTO, RM, bars } = st;
  if (st.segAnim) {
    st.segAnim.cancel();
    st.segAnim = null;
  }
  bars.forEach((b, i) => {
    b.style.transform = `scaleX(${i < n ? 1 : 0})`;
  });
  const bar = need(bars[n]);
  bar.style.transform = "scaleX(1)";
  clearTimeout(st.autoTimer);
  const hold = n === slides.length - 1 ? HOLD + 1500 : HOLD;
  const done = () => {
    if (st.cur < slides.length - 1) go(st, st.cur + 1);
    else html.dataset.done = "1";
  };
  if (RM.matches) {
    if (AUTO) st.autoTimer = window.setTimeout(done, hold);
    return;
  }
  st.segAnim = bar.animate([{ transform: "scaleX(0)" }, { transform: "scaleX(1)" }], {
    duration: AUTO ? hold : 420,
    easing: AUTO ? "linear" : T_IN,
  });
  if (AUTO) st.segAnim.onfinish = done;
  if (st.paused) st.segAnim.pause();
}

export function go(st: Story, n: number, first?: boolean) {
  const { opt, html, slides, chromeEl, RM } = st;
  if (st.destroyed) return;
  n = clamp(n, 0, slides.length - 1);
  if (n === st.cur && !first) return;
  st.cur = n;
  st.gen++;
  const S = slideAt(st, n),
    T = resolve(st, S),
    from = st.shown;
  st.shown = S.name;
  const setChrome = () => {
    chromeEl.style.setProperty("--fg", col(S.fg));
    chromeEl.style.color = col(S.fg);
  };
  html.dataset.slide = String(n + 1);
  opt.onSlide?.(n + 1);
  updateProgress(st, n);
  let brand;
  if (RM.matches) {
    brand = applyInstant(st, S, T, !first);
    setChrome();
  } else {
    brand = transition(st, S, T, from);
    later(st, setChrome, first ? 0 : 520);
  }
  placeBrand(st, S, first || RM.matches, 90, brand);
}

export const next = (st: Story) => go(st, st.cur + 1);

export const prev = (st: Story) => go(st, st.cur - 1);

function toast(st: Story, msg: string) {
  const { toastEl } = st;
  toastEl.textContent = msg;
  cancelEffect(toastEl);
  playEffect(
    toastEl,
    [{ opacity: 0 }, { opacity: 1, offset: 0.1 }, { opacity: 1, offset: 0.85 }, { opacity: 0 }],
    { duration: 2400, easing: "linear" },
  );
}

const shareOpen = (st: Story) => !st.shareEl.hidden;

/** What the story's buttons do, by their `act`. */
export const ACTIONS: Record<ActionName, (st: Story, el: HTMLElement) => void> = {
  share: (st, el) => {
    el.focus({ preventScroll: true });
    st.opt.onShare?.();
    openShare(st, true);
  },
  fix: (st) => {
    const C = st.COPY.slides.doctor;
    (navigator.clipboard ? navigator.clipboard.writeText(fixPrompt(st)) : Promise.reject()).then(
      () => toast(st, fill(C.copied, { harness: st.HNAME })),
      () => toast(st, fill(C.copyFailed, { harness: st.HNAME })),
    );
  },
};

export function openShare(st: Story, on: boolean) {
  const { RM, shareEl, SHARE } = st;
  if (on === shareOpen(st)) return;
  if (!on) {
    SHARE.close();
    return;
  }
  SHARE.open();
  if (RM.matches) return;
  shareEl.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220, easing: "linear" });
  need(shareEl.querySelector(".lss-in")).animate(
    [
      { transform: "translateY(24px) scale(.97)", opacity: 0 },
      { transform: "none", opacity: 1 },
    ],
    { duration: 420, easing: T_IN },
  );
}

const release = (st: Story, e: PointerEvent) => {
  clearTimeout(st.holdTimer);
  if (!st.downAt) return;
  st.downAt = 0;
  if (st.held) {
    st.held = false;
    st.paused = false;
    if (st.segAnim && st.segAnim.playState === "paused") st.segAnim.play();
    return;
  }
  if (e.type !== "pointerup") return;
  const dx = e.clientX - st.downX,
    dy = e.clientY - st.downY;
  const hit =
    e.pointerType !== "mouse" && Math.hypot(dx, dy) <= 12
      ? e.target instanceof Element
        ? e.target.closest<HTMLElement>("#hits .hit")
        : null
      : null;
  if (hit) {
    showPop(st, hit);
    return;
  }
  if (Math.hypot(dx, dy) > 40) {
    ((Math.abs(dx) >= Math.abs(dy) ? dx : dy) < 0 ? next : prev)(st);
    return;
  }
  (e.clientX < innerWidth * 0.3 ? prev : next)(st);
};

/** Pointer, key, wheel and resize: every way into the story, each taken off again on destroy. */
export function listenInput(st: Story) {
  const { opt, storyEl, shareEl, slides } = st;
  listen(
    st,
    window,
    "pointermove",
    (e) => {
      st.realMove =
        !!st.lastPt &&
        (e.clientX !== st.lastPt.x || e.clientY !== st.lastPt.y) &&
        performance.now() >= st.settleAt;
      st.lastPt = { x: e.clientX, y: e.clientY };
    },
    true,
  );
  listen(st, shareEl, "share:close", () => opt.onShareClose?.());
  listen(st, window, "keydown", (e) => {
    if (shareOpen(st)) return; // the card handles its own keys, Escape included
    if (e.key === "Escape" && st.popFor?.classList.contains("dot")) {
      e.preventDefault();
      hidePop(st);
      return;
    }
    if (
      e.target instanceof Element &&
      e.target.closest("button, a") &&
      (e.key === " " || e.key === "Enter")
    )
      return;
    if (e.key === "ArrowRight" || e.key === " " || e.key === "Enter" || e.key === "PageDown") {
      e.preventDefault();
      next(st);
    } else if (e.key === "ArrowLeft" || e.key === "PageUp") {
      e.preventDefault();
      prev(st);
    } else if (e.key === "Home") go(st, 0);
    else if (e.key === "End") go(st, slides.length - 1);
  });
  listen(
    st,
    window,
    "wheel",
    (e) => {
      if (shareOpen(st)) return;
      e.preventDefault();
      const now = performance.now(),
        d = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
      if (now < st.wheelLock) {
        st.wheelLock = Math.min(st.wheelAt + 2400, Math.max(st.wheelLock, now + 160));
        return;
      }
      if (Math.abs(d) < 4) return;
      st.wheelAt = now;
      st.wheelLock = now + 900;
      (d > 0 ? next : prev)(st);
    },
    { passive: false },
  );
  listen(st, storyEl, "pointerdown", (e) => {
    if (e.button !== 0) return;
    st.downAt = performance.now();
    st.held = false;
    st.downX = e.clientX;
    st.downY = e.clientY;
    st.holdTimer = window.setTimeout(() => {
      st.held = true;
      st.paused = true;
      if (st.segAnim) st.segAnim.pause();
    }, 220);
  });
  listen(st, storyEl, "pointermove", (e) => {
    if (st.downAt && Math.hypot(e.clientX - st.downX, e.clientY - st.downY) > 12)
      clearTimeout(st.holdTimer);
  });
  listen(st, storyEl, "pointerup", (e) => release(st, e));
  listen(st, storyEl, "pointercancel", (e) => release(st, e));
  listen(st, storyEl, "contextmenu", (e) => e.preventDefault());
  listen(st, window, "resize", () => {
    clearTimeout(st.rz);
    st.rz = window.setTimeout(() => {
      if (st.cur < 0) return;
      st.gen++;
      measure(st);
      const S = slideAt(st, st.cur);
      const brand = applyInstant(st, S, resolve(st, S), false);
      placeBrand(st, S, true, 0, brand);
    }, 80);
  });
}
