/**
 * loadsheet Wrapped: the approved v5 story, one slide per fact, its blocks morphing from slide to slide. A
 * transcription of the prototype's engine; it reads `document` and `window`, so it runs only in the browser, from a
 * view's onMounted. Everything it adds to the page, `destroy()` takes away again.
 */
import type { WrappedData } from "@loadsheet/core";
import { fill, type WrappedCopy } from "./copy.ts";
import { modelName, shareInputFromWrapped } from "./share-input.ts";
import { mountShareModal, type ShareModal } from "./share-modal.ts";
import { createBlock, dropCells, setBgInstant } from "./story/blocks.ts";
import { clearTimers, go, listenInput, next, openShare, prev, slideAt } from "./story/nav.ts";
import { compactionsSlide, doctorSlide, quadrantSlide } from "./story/slides-context.ts";
import { busiestSlide, rhythmSlide, togetherSlide, turnsSlide } from "./story/slides-time.ts";
import {
  daysSlide,
  dollarsSlide,
  limitsSlide,
  tokensSlide,
  welcomeSlide,
} from "./story/slides-usage.ts";
import { modelsSlide, projectsSlide, toneSlide, toneWordsSlide } from "./story/slides-work.ts";
import {
  clamp,
  createContext,
  type Ctx,
  div,
  fixPrompt,
  measure,
  need,
  type Story,
} from "./story/state.ts";
import { CSS, MARK_SVG } from "./story/style.ts";
import type { Slide } from "./story/types.ts";

export interface WrappedOptions {
  copy: WrappedCopy;
  /** The slide to start on, from 1. */
  slide?: number;
  /** Plays the story on its own, a slide every few seconds. */
  auto?: boolean;
  /** Opens the share dialog at the start. */
  share?: boolean;
  /** Called with the slide on screen, from 1, as it changes. */
  onSlide?: (slide: number) => void;
  /** The last slide's Share button: the host records the open dialog (e.g. as `#share`). */
  onShare?: () => void;
  /** The dialog closed. */
  onShareClose?: () => void;
}

/** What `window.wrapped` holds while the story is mounted, for the checks and the console. */
interface WrappedApi {
  fixPrompt: () => string;
  go: (slide: number) => void;
  next: () => void;
  prev: () => void;
  readonly slide: number;
  count: number;
  share: ShareModal;
}

declare global {
  interface Window {
    wrapped?: WrappedApi;
  }
}

// the faces the slides measure with must be loaded first, or the layout is measured in a fallback font
const FONTS = ['400 40px "Geist Pixel Square"', '700 40px "Geist"', '500 14px "Geist Mono"'];

/* ---------- slides, all from D ----------
     text items: {k, x, y, w, s, ...} in grid units. Layout helpers, resolved in order once the text is on the page:
     fit: max width, shrinks the font; below: id + gap (U px) stacks under it, y as the floor;
     side: id, sits right of a number with its last baseline on the number's baseline, up to `right`;
     after: id, starts right of it at the same top; top: id, shares its top;
     baseOn: id, its last baseline on that one's last baseline. */
const SLIDES: [string, (st: Ctx) => Slide][] = [
  ["welcome", welcomeSlide],
  ["days", daysSlide],
  ["tokens", tokensSlide],
  ["dollars", dollarsSlide],
  ["limits", limitsSlide],
  ["busiest", busiestSlide],
  ["together", togetherSlide],
  ["rhythm", rhythmSlide],
  ["turns", turnsSlide],
  ["projects", projectsSlide],
  ["models", modelsSlide],
  ["tone", toneSlide],
  ["toneWords", toneWordsSlide],
  ["compactions", compactionsSlide],
  ["quadrant", quadrantSlide],
  ["doctor", doctorSlide],
];

const SHELL = `<div id="story">
  <div id="world"><div id="bg"></div><div id="cells" class="cells"></div><div id="blocks"></div><div id="parts"></div><div id="text" aria-live="polite"></div><div id="hits"></div></div>
  <div id="chrome">
    <div id="pop" role="tooltip" aria-hidden="true"></div>
    <div id="prog"></div>
    <div id="mark"><div id="markBg"></div>${MARK_SVG}<span id="markText"></span><a id="markBy" target="_blank" rel="noopener"></a></div>
    <div id="toast" role="status"></div>
  </div>
</div>
<div id="share" hidden></div>`;

/** Takes over the page around the story: its scroll, its style. Returns what gives it all back. */
function claimPage(host: HTMLElement) {
  const doc = host.ownerDocument,
    html = doc.documentElement;
  const before = {
    title: doc.title,
    bodyBg: doc.body.style.background,
    bodyOverflow: doc.body.style.overflow,
    htmlOverflow: html.style.overflow,
  };
  doc.body.style.overflow = "hidden";
  html.style.overflow = "hidden";
  const styleEl = doc.createElement("style");
  styleEl.dataset.wrapped = "";
  styleEl.textContent = CSS;
  doc.head.append(styleEl);
  host.innerHTML = SHELL;
  return () => {
    host.replaceChildren();
    styleEl.remove();
    doc.title = before.title;
    doc.body.style.background = before.bodyBg;
    doc.body.style.overflow = before.bodyOverflow;
    html.style.overflow = before.htmlOverflow;
    delete html.dataset.slide;
    delete html.dataset.done;
  };
}

/** The engine's state around the elements the shell made. */
function createStory(host: HTMLElement, D: WrappedData, opt: WrappedOptions): Story {
  const doc = host.ownerDocument;
  const storyEl = need(host.querySelector<HTMLElement>("#story"));
  const $ = (s: string) => need(storyEl.querySelector<HTMLElement>(s));
  const ctx = createContext(D, opt.copy);
  const slides = SLIDES.filter(([name]) => ctx.has[name] ?? true).map(([, make]) => make);
  const shareEl = need(host.querySelector<HTMLElement>("#share"));
  // The share dialog opens from the story's CTA or #share; it gets a plain object, not D.
  const SHARE = mountShareModal(
    shareEl,
    shareInputFromWrapped(D, {
      harness: ctx.HNAME,
      span: opt.copy.slides.rhythm.span,
      modelName,
      logo: (k) => (k && ctx.ICON[k]) || null,
    }),
    opt.copy.share,
  );
  const prog = $("#prog");
  return {
    ...ctx,
    opt,
    doc,
    html: doc.documentElement,
    cleanups: [],
    storyEl,
    slides,
    bgEl: $("#bg"),
    partsEl: $("#parts"),
    textEl: $("#text"),
    worldEl: $("#world"),
    chromeEl: $("#chrome"),
    pool: {},
    parts: [],
    bgColor: null,
    cellsEl: $("#cells"),
    cells: null,
    hitsEl: $("#hits"),
    popEl: $("#pop"),
    popFor: null,
    settleAt: 0,
    lastPt: null,
    realMove: false,
    hitHtml: new WeakMap(),
    liveText: [],
    markEl: $("#mark"),
    markBgEl: $("#markBg"),
    brandAnims: [],
    AUTO: !!opt.auto,
    RM: matchMedia("(prefers-reduced-motion: reduce)"),
    cur: -1,
    gen: 0,
    timers: [],
    destroyed: false,
    // progress segments, story style
    bars: slides.map(() => div("", div("seg", prog))),
    segAnim: null,
    paused: false,
    autoTimer: 0,
    shown: null,
    shareEl,
    toastEl: $("#toast"),
    SHARE,
    wheelLock: 0,
    wheelAt: 0,
    downAt: 0,
    holdTimer: 0,
    held: false,
    downX: 0,
    downY: 0,
    rz: 0,
  };
}

/** The chrome's text and the credit link. */
function fillChrome(st: Story) {
  const { opt, storyEl, doc } = st;
  doc.title = fill(st.N === 1 ? opt.copy.titleOne : opt.copy.title, { days: st.N });
  need(storyEl.querySelector("#markText")).textContent = opt.copy.mark;
  // the credit to Words With Agents: the one live link in the chrome, so a tap on it opens the organisation instead of turning the slide
  const byEl = need(storyEl.querySelector<HTMLAnchorElement>("#markBy"));
  byEl.textContent = opt.copy.by;
  byEl.href = opt.copy.byHref;
  for (const t of ["pointerdown", "pointerup", "click"])
    byEl.addEventListener(t, (e) => e.stopPropagation());
}

/** Mounts the story into `host` and starts it. */
export function mountWrapped(host: HTMLElement, D: WrappedData, opt: WrappedOptions) {
  const releasePage = claimPage(host);
  const st = createStory(host, D, opt);
  const { doc, slides, SHARE } = st;
  fillChrome(st);
  measure(st);
  const blocksEl = need(st.storyEl.querySelector<HTMLElement>("#blocks"));
  for (const id of st.IDS) st.pool[id] = createBlock(st, id, blocksEl);
  st.shareEl.hidden = true;
  listenInput(st);

  /* ---------- start ---------- */
  const api: WrappedApi = {
    fixPrompt: () => fixPrompt(st),
    go: (n) => go(st, n - 1),
    next: () => next(st),
    prev: () => prev(st),
    get slide() {
      return st.cur + 1;
    },
    count: slides.length,
    share: SHARE,
  };
  window.wrapped = api;
  const requestedSlide = opt.slide ?? 1;
  const startAt = Number.isInteger(requestedSlide)
    ? clamp(requestedSlide - 1, 0, slides.length - 1)
    : 0;
  setBgInstant(st, slideAt(st, startAt).bg);
  if (opt.share) openShare(st, true);
  void Promise.all(FONTS.map((f) => doc.fonts.load(f)))
    .catch(() => undefined)
    .then(() => doc.fonts.ready)
    .then(() =>
      requestAnimationFrame(() => {
        if (!st.destroyed) go(st, startAt, true);
      }),
    );

  return {
    api,
    /** Opens or closes the share dialog, as `#share` comes and goes. */
    openShare: (on: boolean) => openShare(st, on),
    destroy() {
      st.destroyed = true;
      st.gen++;
      clearTimers(st);
      clearTimeout(st.autoTimer);
      clearTimeout(st.rz);
      clearTimeout(st.holdTimer);
      st.segAnim?.cancel();
      dropCells(st);
      for (const fn of st.cleanups) fn();
      SHARE.destroy();
      host.querySelectorAll("*").forEach((el) => el.getAnimations().forEach((a) => a.cancel()));
      releasePage();
      if (window.wrapped === api) delete window.wrapped;
    },
  };
}
