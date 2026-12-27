import {
  DAY,
  MIN,
  dayName,
  dur,
  hm,
  rowIndexAtY,
  type Activity,
  type Burst,
  type Chat,
  type Concurrency,
  type Row,
  type Sub,
} from "./activity";
import { fmt, harnessName, plural } from "./report";
import { esc } from "./ui";
import { modelName } from "./wrapped/share-input";

/** The theme's colours and fonts as canvas styles, read from the page so the timeline matches it. */
export interface Palette {
  fg: string;
  fgSoft: string;
  muted: string;
  dim: string;
  line: string;
  line2: string;
  sunk: string;
  group: string;
  acc: string;
  accSoft: string;
  accHl: string;
  onAcc: string;
  /** A harness with no colour of its own in `harness`. */
  other: string;
  sub: string;
  idle: string;
  mono: string;
  sans: string;
  harness: Record<string, string>;
}

// Write all the colours before reading any of them. The swatches inherit new token values on theme changes.
function createSwatches(probe: HTMLElement) {
  const swatch = (color: string) => {
    const el = probe.ownerDocument.createElement("i");
    el.style.color = color;
    probe.append(el);
    return el;
  };
  return {
    fg: swatch("var(--foreground)"),
    fgSoft: swatch("color-mix(in srgb, var(--foreground) 22%, transparent)"),
    muted: swatch("var(--muted-foreground)"),
    dim: swatch("var(--ui-text-dimmed)"),
    line: swatch("var(--border)"),
    input: swatch("var(--input)"),
    sunk: swatch("var(--secondary)"),
    background: swatch("var(--background)"),
    acc: swatch("var(--acc)"),
    accSoft: swatch("color-mix(in srgb, var(--acc) 22%, transparent)"),
    accHl: swatch("color-mix(in srgb, var(--acc) 7%, transparent)"),
    other: swatch("var(--k-harness)"),
    sub: swatch("var(--k-agent)"),
    claude: swatch("var(--logo-claude)"),
    codex: swatch("var(--logo-codex)"),
  };
}
const swatches = new WeakMap<HTMLElement, ReturnType<typeof createSwatches>>();

/** Reads the palette through `probe`, a hidden element whose computed colour resolves each token. */
export function readPalette(probe: HTMLElement): Palette {
  let colors = swatches.get(probe);
  if (!colors) {
    colors = createSwatches(probe);
    swatches.set(probe, colors);
  }
  const rgb = (el: HTMLElement) => getComputedStyle(el).color;
  const background = rgb(colors.background);
  const input = rgb(colors.input);
  const st = getComputedStyle(probe);
  return {
    fg: rgb(colors.fg),
    fgSoft: rgb(colors.fgSoft),
    muted: rgb(colors.muted),
    dim: rgb(colors.dim),
    line: rgb(colors.line),
    line2: input,
    sunk: rgb(colors.sunk),
    group: background,
    acc: rgb(colors.acc),
    accSoft: rgb(colors.accSoft),
    accHl: rgb(colors.accHl),
    onAcc: background,
    other: rgb(colors.other),
    sub: rgb(colors.sub),
    idle: input,
    harness: { "claude-code": rgb(colors.claude), codex: rgb(colors.codex) },
    // A host page may not set the kit's font tokens.
    mono: st.getPropertyValue("--font-mono").trim() || "ui-monospace, monospace",
    sans: st.getPropertyValue("--font-sans").trim() || "system-ui, sans-serif",
  };
}

/** One drawing of the timeline: `span` milliseconds ending at `t1`, across `w` by `h` CSS pixels. */
export interface Frame {
  w: number;
  h: number;
  dpr: number;
  t1: number;
  span: number;
  act: Activity;
  C: Palette;
}

/** The width and time range a pixel-to-time conversion needs. */
type Span = Pick<Frame, "w" | "t1" | "span">;

/** Where a time falls across the frame, in pixels. */
const xOf = (f: Span, t: number) => ((t - (f.t1 - f.span)) / f.span) * f.w;
/** The time at a pixel across the frame. */
export const tOf = (f: Span, x: number) => f.t1 - f.span + (x / f.w) * f.span;

/** The axis ticks: the smallest round step at least 64 pixels apart, on local time. */
function ticks(f: Frame) {
  const steps = [5, 10, 15, 30, 60, 120, 180, 360, 720].map((m) => m * MIN);
  const step = steps.find((s) => (s / f.span) * f.w >= 64) ?? DAY;
  const off = new Date().getTimezoneOffset() * MIN;
  const out: number[] = [];
  for (let t = Math.ceil((f.t1 - f.span - off) / step) * step + off; t <= f.t1; t += step)
    out.push(t);
  return out;
}

// Reused across axis redraws during drag-pan and zoom so frames allocate no per-column typed arrays.
let axisChats = new Float32Array(0);
let axisAll = new Float32Array(0);

/** The axis, `h` pixels high: days, hour ticks, how many agents worked at once, and "now". */
export function drawAxis(c: CanvasRenderingContext2D, f: Frame, conc: Concurrency) {
  const { C, w, h } = f;
  const { since, now } = f.act;
  const { main, sub, peak } = conc;
  c.setTransform(f.dpr, 0, 0, f.dpr, 0, 0);
  c.clearRect(0, 0, w, h);
  const stripTop = 30;
  const stripH = h - stripTop - 4;
  c.font = `500 11px ${C.sans}`;
  c.textBaseline = "middle";
  const d0 = new Date(f.t1 - f.span);
  d0.setHours(0, 0, 0, 0);
  for (let t = d0.getTime(); t < f.t1; t += DAY) {
    c.fillStyle = C.fg;
    c.fillText(dayName(t), Math.max(0, xOf(f, t)) + 6, 10);
    if (xOf(f, t) > 0) {
      c.fillStyle = C.line2;
      c.fillRect(Math.round(xOf(f, t)), 0, 1, h);
    }
  }
  c.font = `11px ${C.mono}`;
  for (const t of ticks(f)) {
    c.fillStyle = C.dim;
    c.fillText(hm(t), xOf(f, t) + 4, 23);
    c.fillStyle = C.line;
    c.fillRect(Math.round(xOf(f, t)), 16, 1, 14);
  }
  c.fillStyle = C.sunk;
  if (xOf(f, since) > 0) c.fillRect(0, stripTop, xOf(f, since), stripH);
  if (peak) {
    const sy = (v: number) => stripTop + stripH - (v / peak) * stripH;
    const cols = Math.ceil(w);
    if (axisChats.length < cols) {
      axisChats = new Float32Array(cols);
      axisAll = new Float32Array(cols);
    }
    const chats = axisChats;
    const all = axisAll;
    for (let x = 0; x < cols; x++) {
      const a = Math.floor((tOf(f, x) - since) / MIN);
      const b = Math.floor((tOf(f, x + 1) - since) / MIN);
      let m = 0;
      let s = 0;
      // `i` stays inside the minute arrays, which noUncheckedIndexedAccess can't see.
      for (let i = Math.max(0, a); i <= Math.min(main.length - 1, Math.max(a, b)); i++)
        if (main[i]! + sub[i]! > s) {
          s = main[i]! + sub[i]!;
          m = main[i]!;
        }
      chats[x] = m;
      all[x] = s;
    }
    const area = (arr: Float32Array, fill: string) => {
      c.fillStyle = fill;
      c.beginPath();
      c.moveTo(0, sy(0));
      let prev = -1;
      for (let x = 0; x < cols; x++) {
        const v = arr[x]!;
        if (v !== prev) {
          if (x > 0) c.lineTo(x, sy(prev));
          c.lineTo(x, sy(v));
          prev = v;
        }
      }
      if (cols > 0) c.lineTo(cols, sy(prev));
      c.lineTo(cols, sy(0));
      c.fill();
    };
    area(all, C.accSoft);
    area(chats, C.acc);
  }
  const nx = xOf(f, now);
  if (nx >= 0 && nx <= w) {
    c.fillStyle = C.acc;
    c.fillRect(Math.round(nx), stripTop - 4, 1.5, h);
    const label = `now ${hm(now)}`;
    c.font = `600 11px ${C.mono}`;
    const lw = c.measureText(label).width + 10;
    const lx = Math.min(w - lw - 2, nx - lw / 2);
    c.beginPath();
    c.roundRect(lx, 2, lw, 17, 4);
    c.fill();
    c.fillStyle = C.onAcc;
    c.fillText(label, lx + 5, 11);
  }
}

/** The timeline beside the list, scrolled `scroll` pixels down, with the `hover`ed chat or subagent lit. */
export function drawRows(
  c: CanvasRenderingContext2D,
  f: Frame,
  rows: readonly Row[],
  scroll: number,
  hover: { c: Chat; s?: Sub } | undefined,
) {
  const { C, w, h } = f;
  const { since, now } = f.act;
  c.setTransform(f.dpr, 0, 0, f.dpr, 0, 0);
  c.clearRect(0, 0, w, h);
  const lo = f.t1 - f.span;
  const hi = f.t1;
  c.fillStyle = C.line;
  for (const t of ticks(f)) c.fillRect(Math.round(xOf(f, t)), 0, 1, h);
  const d0 = new Date(lo);
  d0.setHours(0, 0, 0, 0);
  c.fillStyle = C.line2;
  for (let t = d0.getTime() + DAY; t < hi; t += DAY) c.fillRect(Math.round(xOf(f, t)), 0, 1, h);
  if (xOf(f, since) > 0) {
    c.fillStyle = C.sunk;
    c.fillRect(0, 0, xOf(f, since), h);
  }
  // Jump to the first row visible below `scroll`, then stop once past the viewport.
  const loIdx = rowIndexAtY(rows, scroll);
  c.textBaseline = "middle";
  const chatFont = `11px ${C.mono}`;
  c.font = chatFont;
  for (let i = loIdx; i < rows.length; i++) {
    const r = rows[i]!;
    if (r.y >= scroll + h) break;
    const y = r.y - scroll;
    if (r.kind === "g") {
      c.fillStyle = C.group;
      c.fillRect(0, y, w, r.h);
      if (r.y) {
        c.fillStyle = C.line;
        c.fillRect(0, y, w, 1);
      }
      c.fillStyle = C.fgSoft;
      const bursts = r.bursts;
      // Project bursts are merged, so their ends are sorted too.
      let first = 0;
      let end = bursts.length;
      while (first < end) {
        const mid = (first + end) >>> 1;
        if (bursts[mid]!.b <= lo) first = mid + 1;
        else end = mid;
      }
      for (let j = first; j < bursts.length; j++) {
        const b = bursts[j]!;
        if (b.a >= hi) break;
        c.fillRect(xOf(f, b.a), y + r.h / 2 - 1, Math.max(1, xOf(f, b.b) - xOf(f, b.a)), 2);
      }
      continue;
    }
    if (hover && hover.c === r.c && (r.kind === "r" ? !hover.s : hover.s === r.s)) {
      c.fillStyle = C.accHl;
      c.fillRect(0, y, w, r.h);
    }
    if (r.kind === "r") drawChat(c, f, r.c, y);
    else drawSub(c, f, r.s, y, chatFont);
  }
  const nx = xOf(f, now);
  if (nx >= 0 && nx <= w) {
    c.fillStyle = C.acc;
    c.fillRect(Math.round(nx), 0, 1.5, h);
  }
}

const inView = (f: Frame, b: Burst) => b.b >= f.t1 - f.span && b.a <= f.t1;

const labels = new WeakMap<Chat, string>();
function chatLabel(ch: Chat) {
  let label = labels.get(ch);
  if (!label) {
    label = `${dur(ch.active)} active · ${plural(ch.requests, "request")}`;
    labels.set(ch, label);
  }
  return label;
}

function drawChat(c: CanvasRenderingContext2D, f: Frame, ch: Chat, y: number) {
  const { C, w } = f;
  const now = f.act.now;
  if (ch.end < f.t1 - f.span || ch.start > f.t1) {
    c.fillStyle = C.dim;
    if (ch.end < f.t1 - f.span) c.fillText(`← ${hm(ch.end)}`, 6, y + 15);
    else {
      const t = `${hm(ch.start)} →`;
      c.fillText(t, w - c.measureText(t).width - 6, y + 15);
    }
    return;
  }
  const by = y + 8;
  const bh = 14;
  c.fillStyle = C.idle;
  const sa = Math.max(xOf(f, ch.start), -5);
  const sb = Math.min(xOf(f, ch.end), w + 5);
  c.fillRect(sa, by + bh / 2 - 0.5, sb - sa, 1);
  c.fillStyle = C.harness[ch.harness] ?? C.other;
  c.beginPath();
  for (const b of ch.bursts) {
    if (!inView(f, b)) continue;
    c.roundRect(xOf(f, b.a), by, Math.max(2, xOf(f, b.b) - xOf(f, b.a)), bh, 3);
  }
  c.fill();
  c.fillStyle = C.sub;
  for (const s of ch.subs) {
    const ly = by + bh + 4 + s.lane * 4;
    for (const b of s.bursts)
      if (inView(f, b)) c.fillRect(xOf(f, b.a), ly, Math.max(2, xOf(f, b.b) - xOf(f, b.a)), 2.5);
  }
  const lx = Math.max(xOf(f, ch.end), ch.live ? xOf(f, now) + 4 : 0);
  if (lx + 12 < w - 4) {
    const txt = chatLabel(ch);
    if (lx + 8 + c.measureText(txt).width < w - 4) {
      c.fillStyle = ch.live ? C.acc : C.muted;
      c.fillText(txt, lx + 8, by + bh / 2 + 1);
    }
  }
  if (ch.live) {
    c.fillStyle = C.acc;
    c.beginPath();
    c.arc(xOf(f, now), by + bh / 2, 4, 0, 7);
    c.fill();
  }
}

function drawSub(c: CanvasRenderingContext2D, f: Frame, s: Sub, y: number, chatFont: string) {
  const { C, w } = f;
  c.fillStyle = C.idle;
  const a = Math.max(xOf(f, s.start), -5);
  const b = Math.min(xOf(f, s.end), w + 5);
  if (b > a) c.fillRect(a, y + 13, b - a, 1);
  c.fillStyle = C.sub;
  c.beginPath();
  for (const r of s.bursts) {
    if (!inView(f, r)) continue;
    c.roundRect(xOf(f, r.a), y + 9, Math.max(2, xOf(f, r.b) - xOf(f, r.a)), 8, 2);
  }
  c.fill();
  if (xOf(f, s.end) < w - 40 && xOf(f, s.end) > 0) {
    c.font = `10.5px ${C.mono}`;
    c.fillStyle = C.dim;
    c.fillText(dur(s.end - s.start), xOf(f, s.end) + 6, y + 13.5);
    c.font = chatFont;
  }
}

// ─── tooltips
/** A model's display name; empty when there is none. */
export const model = (id: string) => (id ? modelName(id) : "");
const kv = (rows: readonly (readonly [string, string])[]) =>
  rows.map(([k, v]) => `<br><span class="dim">${k}</span> <b>${esc(v)}</b>`).join("");
/** A chat's tooltip at time `t`, naming the burst `t` falls in. */
export function chatTip(c: Chat, t: number) {
  const b = c.bursts.find((x) => t >= x.a && t <= x.b);
  return (
    `<strong>${esc(c.title)}</strong><br>${esc(`${c.project}, ${harnessName(c.harness)}`)}` +
    kv([
      ["Model", model(c.model) || "–"],
      ["Span", `${hm(c.start)} → ${c.live ? "now" : hm(c.end)}`],
      ["Active", `${dur(c.active)} in ${plural(c.bursts.length, "burst")}`],
      ...(b
        ? [["This burst", `${hm(b.a)}–${hm(b.b)}, ${plural(b.requests, "request")}`] as const]
        : []),
      ["Requests", fmt(c.requests)],
      ["Subagents", fmt(c.subs.length)],
    ])
  );
}
export function subTip(s: Sub, c: Chat) {
  return (
    `<strong>${esc(s.type || "Subagent")}</strong><br>${esc(`in ${c.title}`)}` +
    kv([
      ["Model", model(s.model) || "–"],
      ["Ran", `${hm(s.start)} → ${s.live ? "now" : hm(s.end)}, ${dur(s.end - s.start)}`],
      ["Requests", fmt(s.requests)],
    ])
  );
}
