/** One open dialog's state, its redraws, and handing the image off: the PNG, the clipboard, the download, the posts. */

import { type ShareCopy, fill } from "../copy.ts";
import { CMD, SCALE, SITE, THUMB, fontsLoaded } from "./canvas.ts";
import {
  type Card,
  type Item,
  type ShareInput,
  cardsFor,
  itemsIn,
  loadLogo,
  paintCard,
} from "./cards.ts";
import { type Dom, mountMarkup, renderItems, renderSteps } from "./markup.ts";

/** What the dialog's controls hold; `copied` is whether the current image is on the clipboard. */
interface ShareState {
  copied: boolean;
  show: Record<Item, boolean>;
}

export interface Session {
  input: ShareInput;
  T: ShareCopy;
  dom: Dom;
  state: ShareState;
  cards: [Card, ...Card[]];
  /** The picked card. */
  card: Card;
  /** Which items the input has a figure for. */
  has: Record<Item, boolean>;
  thumbs: { card: Card; el: HTMLCanvasElement }[];
  logo: HTMLImageElement | null;
  /** The PNG of the current card, once asked for; a redraw or a close drops it, as it is stale then. */
  pending: Promise<Blob> | null;
  blobTimer: number;
  toastTimer: number;
  painted: boolean;
  destroyed: boolean;
  /** What had the focus when the dialog opened, to give it back on close. */
  lastFocus: HTMLElement | SVGElement | null;
}

export function createSession(root: HTMLElement, input: ShareInput, T: ShareCopy): Session {
  const cards = cardsFor(input);
  const has = itemsIn(input);
  const dom = mountMarkup(
    root,
    T,
    cards.map((c) => c.tpl),
    cards[0].tpl,
  );
  return {
    input,
    T,
    dom,
    state: { copied: false, show: { ...has } },
    cards,
    card: cards[0],
    has,
    thumbs: dom.thumbs.flatMap((el) => {
      const card = cards.find((c) => c.tpl === el.dataset.thumb);
      return card ? [{ card, el }] : [];
    }),
    logo: null,
    pending: null,
    blobTimer: 0,
    toastTimer: 0,
    painted: false,
    destroyed: false,
    lastFocus: null,
  };
}

/** Lists the picked card's items. */
export function showItems(s: Session) {
  renderItems(s.dom, s.T, s.card.items, s.has, s.state.show);
}

function paintEnv(s: Session) {
  return {
    input: s.input,
    K: s.T.card,
    on: (item: Item) => s.has[item] && s.state.show[item],
    logo: s.logo,
  };
}

/** The first paint and newly loaded assets affect every card. */
export function draw(s: Session) {
  const env = paintEnv(s);
  for (const { card, el } of s.thumbs) paintCard(el, card, THUMB, env);
  drawMain(s, env);
}

/** Each item belongs to just one card. */
export function drawCurrent(s: Session) {
  const env = paintEnv(s);
  const thumb = s.thumbs.find(({ card }) => card === s.card);
  if (thumb) paintCard(thumb.el, s.card, THUMB, env);
  drawMain(s, env);
}

/** A different image invalidates both the queued PNG and the clipboard step. */
function drawMain(s: Session, env = paintEnv(s)) {
  paintCard(s.dom.canvas, s.card, SCALE, env);
  s.painted = true;
  s.state.copied = false;
  renderSteps(s.dom, s.T, false);
  s.pending = null;
  scheduleBlob(s);
}

/** Picks a card by its key; a key no card has is ignored. */
export function select(s: Session, tpl: string) {
  const card = s.cards.find((c) => c.tpl === tpl);
  if (!card) return;
  s.card = card;
  for (const r of s.dom.radios) r.checked = r.value === tpl;
  showItems(s);
  if (s.painted) drawMain(s);
  else draw(s); // programmatic selection before the dialog first opens
}

/** Resolves once the fonts and the logo are in, and redraws with them. */
export function whenReady(s: Session) {
  const logo = loadLogo(s.input.topModel?.logo ?? null).then((img) => {
    s.logo = img;
  });
  return Promise.all([fontsLoaded(), logo])
    .then(() => document.fonts.ready)
    .then(() => {
      if (!s.destroyed) draw(s);
    });
}

/* ---------- PNG ---------- */
const makeBlob = (canvas: HTMLCanvasElement) =>
  new Promise<Blob>((res, rej) =>
    canvas.toBlob((b) => (b ? res(b) : rej(new Error("toBlob failed"))), "image/png"),
  );

function scheduleBlob(s: Session) {
  clearTimeout(s.blobTimer);
  s.blobTimer = window.setTimeout(() => {
    void png(s);
  }, 120);
}

// Returns a promise synchronously so ClipboardItem can take it inside the click (Safari).
export function png(s: Session): Promise<Blob> {
  if (s.pending) return s.pending;
  const encoding = (s.pending = makeBlob(s.dom.canvas));
  void encoding.catch(() => {
    if (s.pending === encoding) s.pending = null;
  });
  return encoding;
}

const snapshot = (s: Session) => ({
  blob: png(s),
  filename: `loadsheet-wrapped-${s.card.tpl}.png`,
});
type Snapshot = ReturnType<typeof snapshot>;

function copyImage({ blob }: Snapshot) {
  if (!navigator.clipboard || typeof ClipboardItem === "undefined")
    return Promise.reject(new Error("no clipboard"));
  return navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
}

export async function download(s: Session) {
  const { blob, filename } = snapshot(s);
  const url = URL.createObjectURL(await blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function toast(s: Session, msg: string) {
  s.dom.toast.textContent = msg;
  s.dom.toast.classList.add("on");
  clearTimeout(s.toastTimer);
  s.toastTimer = window.setTimeout(() => s.dom.toast.classList.remove("on"), 3200);
}

/**
 * Copies the image, or downloads it when the clipboard refuses or stalls. False when the dialog was closed or
 * destroyed, or a redraw replaced `pending`, meanwhile: that image is stale, so nothing was handed off.
 */
export async function copyStep(s: Session) {
  const card = snapshot(s);
  const current = () => !s.destroyed && card.blob === s.pending;
  const ok = await Promise.race([
    copyImage(card).then(
      () => true,
      () => false,
    ),
    new Promise<boolean>((r) => setTimeout(() => r(false), 1500)),
  ]);
  if (!current()) return false;
  if (!ok) {
    await card.blob;
    if (!current()) return false;
    await download(s);
  }
  if (ok) s.state.copied = true; // a redraw resets it
  renderSteps(s.dom, s.T, s.state.copied);
  toast(s, ok ? s.T.copied : s.T.copyFailed);
  return true;
}

/* ---------- posts: no numbers in the text, so the toggles stay the only thing that decides what is shared ---------- */
export type Network = keyof ShareCopy["networks"];

/**
 * Each network's compose link; the image can't ride along, so it goes on the clipboard.
 * @internal
 */
export function intents(T: ShareCopy): Record<Network, string> {
  const text = fill(T.post, { cmd: CMD });
  return {
    x:
      "https://x.com/intent/tweet?text=" +
      encodeURIComponent(text) +
      "&url=" +
      encodeURIComponent(SITE),
    bluesky: "https://bsky.app/intent/compose?text=" + encodeURIComponent(text + " " + SITE),
    // the feed composer, unlike share-offsite, takes a pasted image
    linkedin:
      "https://www.linkedin.com/feed/?shareActive=true&text=" +
      encodeURIComponent(text + " " + SITE),
  };
}

// Intents can't carry an image, so every post copies it again (the clipboard may hold something else by now),
// before opening: a new tab steals focus and Chrome rejects clipboard writes from an unfocused page.
export async function postTo(s: Session, net: Network) {
  const url = intents(s.T)[net];
  if (await copyStep(s)) window.open(url, "_blank", "noopener");
}
