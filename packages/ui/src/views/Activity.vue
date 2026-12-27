<script setup lang="ts">
import {
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
} from "@ui-sdk/vue/segmented-control";
import {
  defaultDocument,
  useEventListener,
  useMutationObserver,
  usePreferredDark,
  useResizeObserver,
} from "@vueuse/core";
import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from "vue";
import HarnessMark from "../components/HarnessMark.vue";
import {
  HOUR,
  MIN,
  activityOf,
  concurrency,
  dayName,
  dur,
  groupsOf,
  hm,
  rowAtY,
  rowIndexAtY,
  rowsOf,
  type Chat,
  type Row,
  type Sub,
} from "../lib/activity";
import { fmt, harnessName, plural } from "../lib/report";
import { useLoadsheet } from "../lib/state";
import {
  chatTip,
  drawAxis,
  drawRows,
  model,
  readPalette,
  subTip,
  tOf,
  type Frame,
  type Palette,
} from "../lib/timeline";
import { hideTip, onKey, showTip } from "../lib/ui";
// The single-file app imports its routes before the shared sheet. Keep view rules last.
import "../styles/index.css";
import "../styles/activity.css";

/**
  Every chat and subagent of the last 3 days on one timeline, as the scan's activity runs hold them: a row per chat,
  grouped by project, its bursts joined by an idle line and its subagents in thin lanes under them. Drag or wheel to
  pan, ctrl+wheel to zoom. A shared report carries no usage, so no activity.
*/
const { report } = useLoadsheet();
const act = computed(() => activityOf(report.value));
const running = computed(() => act.value.liveChats + act.value.liveSubs);
const where = computed(() => {
  const n = report.value.machines.filter((m) => m.reachable).length;
  return n > 1 ? `on ${plural(n, "machine")}` : "on this machine";
});

const harnesses = computed(() => {
  const n = new Map<string, number>();
  for (const c of act.value.chats) n.set(c.harness, (n.get(c.harness) ?? 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1]);
});
const RANGES = [
  { v: "6", label: "6h" },
  { v: "24", label: "24h" },
  { v: "72", label: "3 days" },
];
const view = reactive({
  harness: "all",
  range: "24",
  closed: new Set<string>(),
  open: new Set<string>(),
});
const shown = computed(() =>
  act.value.chats.filter((c) => view.harness === "all" || c.harness === view.harness),
);
const conc = computed(() => concurrency(shown.value, act.value.since, act.value.now));
const groups = computed(() => groupsOf(shown.value));
const rows = computed(() => rowsOf(groups.value, view.closed, view.open));
const OVERSCAN = 240;
const HYSTERESIS = 120;
let scrollTop = 0;
let viewHeight = 900;
const winFirst = ref(0);
const winLast = ref(0);

function updateWindow() {
  const { list, height } = rows.value;
  const y = Math.max(0, Math.min(scrollTop, height - viewHeight));
  winFirst.value = rowIndexAtY(list, y - OVERSCAN);
  winLast.value = Math.min(list.length, rowIndexAtY(list, y + viewHeight + OVERSCAN) + 1);
}
watch(rows, updateWindow, { immediate: true });

const focusY = ref<number>();
// Keep the focused button and both Tab destinations mounted, even across a long list of subagents.
const tabStops = computed(() => {
  if (focusY.value === undefined) return [];
  const { list } = rows.value;
  const index = rowIndexAtY(list, focusY.value);
  let prev = index - 1;
  let next = index + 1;
  while (list[prev]?.kind === "s") prev--;
  while (list[next]?.kind === "s") next++;
  return [prev, index, next];
});
const visible = computed(() => {
  const { list, height } = rows.value;
  const first = winFirst.value;
  const last = winLast.value;
  const shown = list.slice(first, last);
  for (const i of tabStops.value) {
    if (list[i] && (i < first || i >= last)) shown.push(list[i]);
  }
  if (shown.length > last - first) shown.sort((a, b) => a.y - b.y);
  const top = shown[0]?.y ?? 0;
  let bottom = top;
  const items = shown.map((r) => {
    const gap = r.y - bottom;
    bottom = r.y + r.h;
    return { r, gap };
  });
  return { items, style: { paddingTop: `${top}px`, paddingBottom: `${height - bottom}px` } };
});
const ago = (c: Chat) => (c.live ? "running" : dur(act.value.now - c.end));

// ─── canvas
const scroller = ref<HTMLElement>();
const top = ref<HTMLElement>();
const axis = ref<HTMLCanvasElement>();
const tl = ref<HTMLCanvasElement>();
const col = ref<HTMLElement>();
const probe = ref<HTMLElement>();
// "Now" leaves this share of the viewport after now; a range's hours all fit before it.
const AHEAD = 0.1;
const spanOf = (hours: number) => (hours * HOUR) / (1 - AHEAD);
const span = ref(spanOf(24));
const t1 = ref(0);
const hover = shallowRef<{ c: Chat; s?: Sub }>();
function setHover(next: { c: Chat; s?: Sub } | undefined) {
  const cur = hover.value;
  if (cur?.c === next?.c && cur?.s === next?.s) return;
  hover.value = next;
}
/** The axis canvas's height. */
const AH = 92;
/** The canvases' width and the timeline's height, measured by `size`. */
const box = { w: 0, th: 0, dpr: 1 };
let C: Palette | undefined;

function frame(h: number): Frame | undefined {
  if (!box.w || !C) return undefined;
  return { w: box.w, h, dpr: box.dpr, t1: t1.value, span: span.value, act: act.value, C };
}

function resizeCanvas(canvas: HTMLCanvasElement, width: number, height: number) {
  // Canvas dimensions are integers, including on screens with a fractional pixel ratio.
  const w = Math.trunc(width);
  const h = Math.trunc(height);
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
}

function size() {
  const c = col.value;
  if (!c || !tl.value || !axis.value || !scroller.value || !top.value) return;
  bounds = undefined;
  const { w, th, dpr } = box;
  box.dpr = window.devicePixelRatio || 1;
  box.w = c.clientWidth;
  const topH = top.value.offsetHeight;
  box.th = Math.max(80, scroller.value.clientHeight - topH);
  viewHeight = box.th;
  scrollTop = scroller.value.scrollTop;
  updateWindow();
  c.style.minHeight = `${box.th}px`;
  tl.value.style.top = `${topH}px`;
  tl.value.style.height = `${box.th}px`;
  const axisChanged = box.w !== w || box.dpr !== dpr;
  if (!axisChanged && box.th === th) return;
  resizeCanvas(tl.value, box.w * box.dpr, box.th * box.dpr);
  if (axisChanged) resizeCanvas(axis.value, box.w * box.dpr, AH * box.dpr);
  scheduleDraw(axisChanged);
}

// A pan can move time and scroll the list in the same frame. Only time changes affect the axis.
let pending: number | undefined;
let axisDirty = false;
function scheduleDraw(withAxis = false) {
  axisDirty ||= withAxis;
  if (pending !== undefined) return;
  pending = requestAnimationFrame(() => {
    pending = undefined;
    if (axisDirty) {
      axisDirty = false;
      const c = axis.value?.getContext("2d");
      const f = frame(AH);
      if (c && f) drawAxis(c, f, conc.value);
    }
    const c = tl.value?.getContext("2d");
    const f = frame(box.th);
    if (c && f && scroller.value)
      drawRows(c, f, rows.value.list, scroller.value.scrollTop, hover.value);
  });
}

// ─── panning and zooming
function clamp() {
  const { since, now } = act.value;
  span.value = Math.min(Math.max(span.value, 20 * MIN), spanOf(72) + 2 * HOUR);
  t1.value = Math.min(Math.max(t1.value, since + span.value - HOUR), now + span.value * 0.5);
}
/** The time at a pixel across the canvases. */
const T = (x: number) => tOf({ w: box.w, t1: t1.value, span: span.value }, x);
function zoomAt(f: number, px: number) {
  const t = T(px);
  span.value *= f;
  clamp();
  t1.value = t + (1 - px / box.w) * span.value;
  clamp();
}
const toNow = () => {
  t1.value = act.value.now + span.value * AHEAD;
  clamp();
};
function setRange(v: string) {
  view.range = v;
  span.value = spanOf(Number(v));
  toNow();
}
function zoom(f: number) {
  zoomAt(f, box.w * 0.8);
  view.range = "";
}

let drag:
  | { x: number; y: number; t1: number; top: number; moved: boolean; touch: boolean }
  | undefined;
const dragging = ref(false);
function down(e: PointerEvent, el: HTMLCanvasElement | undefined, onTimeline: boolean) {
  drag = {
    x: e.clientX,
    y: e.clientY,
    t1: t1.value,
    top: scroller.value?.scrollTop ?? 0,
    moved: false,
    touch: e.pointerType === "touch" && onTimeline,
  };
  if (!drag.touch) {
    el?.setPointerCapture(e.pointerId);
    dragging.value = true;
  }
  hideTip();
}
function move(e: PointerEvent, onTimeline: boolean) {
  if (drag) {
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    t1.value = drag.t1 - (dx / box.w) * span.value;
    clamp();
    if (!drag.touch && onTimeline && scroller.value) scroller.value.scrollTop = drag.top - dy;
    return;
  }
  if (onTimeline) hoverAt(e);
}
function up(e: PointerEvent, onTimeline: boolean) {
  const was = drag;
  drag = undefined;
  dragging.value = false;
  if (was && !was.moved && onTimeline) {
    const row = rowAt(e)?.row;
    if (row?.kind === "r" && row.c.subs.length) toggleChat(row.c);
  }
}
function cancel() {
  drag = undefined;
  dragging.value = false;
}
function leave() {
  bounds = undefined;
  if (drag) return;
  hideTip();
  setHover(undefined);
}
function wheel(e: WheelEvent, el: HTMLCanvasElement | undefined, onTimeline: boolean) {
  if (!el) return;
  if (e.ctrlKey || e.metaKey || (!onTimeline && Math.abs(e.deltaY) > Math.abs(e.deltaX))) {
    e.preventDefault();
    zoomAt(Math.exp(e.deltaY * 0.002), e.clientX - el.getBoundingClientRect().left);
    view.range = "";
    return;
  }
  if (Math.abs(e.deltaX) > Math.abs(e.deltaY) || e.shiftKey) {
    e.preventDefault();
    t1.value += ((e.deltaX || e.deltaY) / box.w) * span.value;
    clamp();
  }
}
function key(e: KeyboardEvent) {
  // Arrows also move between a segmented control's items.
  if (
    e.target instanceof Element &&
    e.target.closest('input,textarea,[data-slot^="segmented-control"]')
  )
    return;
  if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
    t1.value += span.value * (e.key === "ArrowLeft" ? -0.15 : 0.15);
    clamp();
  } else if (e.key === "+" || e.key === "=") zoom(0.7);
  else if (e.key === "-") zoom(1 / 0.7);
}

// ─── hover and tooltips
let bounds: DOMRect | undefined;
function rowAt(e: PointerEvent) {
  if (!tl.value) return undefined;
  const r = (bounds ??= tl.value.getBoundingClientRect());
  const y = e.clientY - r.top + (scroller.value?.scrollTop ?? 0);
  return {
    row: rowAtY(rows.value.list, y),
    px: e.clientX - r.left,
    py: y,
  };
}
function hoverAt(e: PointerEvent) {
  const at = rowAt(e);
  const row = at?.row;
  if (!at || !row || row.kind === "g") {
    hideTip();
    setHover(undefined);
    return;
  }
  const t = T(at.px);
  const tol = (6 / box.w) * span.value;
  const near = (l: { start: number; end: number }) => t >= l.start - tol && t <= l.end + tol;
  if (row.kind === "s") {
    setHover({ c: row.c, s: row.s });
    if (near(row.s)) showTip(e, subTip(row.s, row.c));
    else hideTip();
    return;
  }
  const ch = row.c;
  const lanes = row.y + 8 + 14 + 2;
  const s =
    at.py >= lanes
      ? ch.subs.find(
          (x) =>
            Math.abs(at.py - (lanes + 2 + x.lane * 4)) <= 3 &&
            x.bursts.some((b) => t >= b.a - tol && t <= b.b + tol),
        )
      : undefined;
  setHover(s ? { c: ch, s } : { c: ch });
  if (s) showTip(e, subTip(s, ch));
  else if (near(ch)) showTip(e, chatTip(ch, t));
  else hideTip();
}

// ─── the list
function scroll() {
  scrollTop = scroller.value!.scrollTop;
  // Redraw the canvas at every offset, but only move the list when its buffer runs low.
  const { list } = rows.value;
  if (
    (winFirst.value > 0 && list[winFirst.value]!.y > scrollTop - HYSTERESIS) ||
    (winLast.value < list.length && list[winLast.value]!.y < scrollTop + viewHeight + HYSTERESIS)
  )
    updateWindow();
  scheduleDraw();
  hideTip();
}
function focusRow(row: Row) {
  focusY.value = row.y;
  const el = scroller.value!;
  if (row.y < el.scrollTop) el.scrollTop = row.y;
  else if (row.y + row.h > el.scrollTop + viewHeight) el.scrollTop = row.y + row.h - viewHeight;
}
function toggleGroup(project: string) {
  if (view.closed.has(project)) view.closed.delete(project);
  else view.closed.add(project);
}
function toggleChat(c: Chat) {
  if (!c.subs.length) return;
  if (view.open.has(c.key)) view.open.delete(c.key);
  else view.open.add(c.key);
}
function pick(c: Chat) {
  toggleChat(c);
  if (c.end < t1.value - span.value || c.start > t1.value) {
    t1.value = Math.min(act.value.now + span.value * 0.1, c.end + span.value * 0.15);
    clamp();
  }
}

const retheme = () => {
  if (probe.value) C = readPalette(probe.value);
  scheduleDraw(true);
};
onMounted(() => {
  toNow();
  size();
  retheme();
});
useEventListener("resize", size);
useEventListener(
  "scroll",
  () => {
    bounds = undefined;
  },
  { capture: true },
);
useEventListener("keydown", key);
// The canvas draws with the theme's tokens, so it redraws when the host switches theme or the system one changes.
useMutationObserver(defaultDocument?.documentElement, retheme, {
  attributes: true,
  attributeFilter: ["data-theme", "class"],
});
watch(usePreferredDark(), retheme);
onBeforeUnmount(() => {
  if (pending !== undefined) cancelAnimationFrame(pending);
  hideTip();
});
useResizeObserver(col, size);
watch([t1, span, conc], () => scheduleDraw(true));
watch([hover, rows], () => scheduleDraw());
</script>

<template>
  <main class="pg-body act-page">
    <div class="ph">
      <div>
        <h1 class="px">
          <template v-if="running"
            ><span class="act-on">{{ fmt(running) }}</span>
            {{ running === 1 ? "agent running now" : "agents running now" }}</template
          >
          <template v-else>Nothing running now</template>
        </h1>
        <p class="sub">
          {{ plural(act.chats.length, "chat") }} and {{ plural(act.subs, "subagent") }} in the last
          3 days, {{ where }}.
        </p>
      </div>
    </div>
    <div class="act-tools">
      <SegmentedControl
        v-if="harnesses.length > 1"
        class="act-seg"
        aria-label="Harness"
        :value="view.harness"
        @update:value="(v) => v && (view.harness = v)"
      >
        <SegmentedControlIndicator />
        <SegmentedControlItem value="all"
          >All <b class="num">{{ fmt(act.chats.length) }}</b></SegmentedControlItem
        >
        <SegmentedControlItem v-for="[id, n] in harnesses" :key="id" :value="id"
          ><HarnessMark :id="id" />{{ harnessName(id) }}
          <b class="num">{{ fmt(n) }}</b></SegmentedControlItem
        >
      </SegmentedControl>
      <span class="act-sp" />
      <SegmentedControl
        class="act-seg"
        aria-label="Range"
        :value="view.range"
        @update:value="(v) => v && setRange(v)"
      >
        <SegmentedControlIndicator />
        <SegmentedControlItem v-for="r in RANGES" :key="r.v" :value="r.v">{{
          r.label
        }}</SegmentedControlItem>
      </SegmentedControl>
      <button
        type="button"
        data-slot="button"
        data-size="sm"
        class="act-zoom"
        aria-label="Zoom out"
        @click="zoom(1 / 0.6)"
      >
        −
      </button>
      <button
        type="button"
        data-slot="button"
        data-size="sm"
        class="act-zoom"
        aria-label="Zoom in"
        @click="zoom(0.6)"
      >
        +
      </button>
      <button type="button" data-slot="button" data-size="sm" @click="toNow">Now</button>
    </div>
    <div class="act-card">
      <div ref="scroller" class="act-scroll" @scroll.passive="scroll">
        <div ref="top" class="act-top">
          <div class="act-peak">
            <div>
              <div class="act-k">Working at once</div>
              <div class="act-n">{{ fmt(conc.peak) }} <small>peak</small></div>
            </div>
            <div v-if="conc.peak" class="act-at">
              {{ plural(conc.peakChats, "chat") }} and {{ plural(conc.peakSubs, "subagent") }},
              {{ dayName(conc.peakAt) }} {{ hm(conc.peakAt) }}
            </div>
          </div>
          <canvas
            ref="axis"
            class="act-axis"
            :class="{ 'act-drag': dragging }"
            aria-label="Time axis and how many agents worked at once"
            @pointerdown="down($event, axis, false)"
            @pointermove="move($event, false)"
            @pointerup="up($event, false)"
            @pointercancel="cancel"
            @pointerleave="leave"
            @wheel="wheel($event, axis, false)"
          />
        </div>
        <div class="act-body">
          <div
            class="act-list"
            :style="visible.style"
            @focusout="focusY = undefined"
            @pointerleave="setHover(undefined)"
          >
            <template
              v-for="{ r, gap } in visible.items"
              :key="
                r.kind === 'g'
                  ? `g:${r.project}`
                  : r.kind === 'r'
                    ? r.c.key
                    : `${r.c.key}:${r.s.id}`
              "
            >
              <div v-if="gap" :style="{ height: `${gap}px` }" aria-hidden="true" />
              <div
                v-if="r.kind === 'g'"
                class="act-g"
                :class="{ 'act-g-first': r.y === 0 }"
                @pointerenter="setHover(undefined)"
                role="button"
                tabindex="0"
                @focus="focusRow(r)"
                :aria-expanded="!view.closed.has(r.project)"
                @click="toggleGroup(r.project)"
                @keydown="onKey($event, () => toggleGroup(r.project))"
              >
                <svg class="act-chev" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                  <path
                    d="M4.5 3 7.5 6 4.5 9"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.5"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  />
                </svg>
                <span class="act-name">{{ r.project }}</span>
                <span class="act-meta"
                  >{{ plural(r.chats.length, "chat")
                  }}<template v-if="r.subs"> · {{ fmt(r.subs) }} sub</template
                  ><template v-if="r.live">
                    · <span class="act-on">{{ fmt(r.live) }} running</span></template
                  ></span
                >
              </div>
              <div
                v-else-if="r.kind === 'r'"
                class="act-r"
                :class="{ 'act-hl': hover?.c === r.c && !hover.s }"
                role="button"
                tabindex="0"
                @focus="focusRow(r)"
                :aria-expanded="r.c.subs.length ? view.open.has(r.c.key) : undefined"
                @click="pick(r.c)"
                @keydown="onKey($event, () => pick(r.c))"
                @pointerenter="setHover({ c: r.c })"
              >
                <svg
                  v-if="r.c.subs.length"
                  class="act-chev"
                  :data-open="view.open.has(r.c.key) || undefined"
                  width="12"
                  height="12"
                  viewBox="0 0 12 12"
                  aria-hidden="true"
                >
                  <path
                    d="M4.5 3 7.5 6 4.5 9"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.5"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  />
                </svg>
                <div class="act-t1">
                  <HarnessMark :id="r.c.harness" />
                  <span class="act-ti" :class="{ 'act-untitled': !r.c.titled }">{{
                    r.c.title
                  }}</span>
                  <span class="act-state" :class="{ 'act-on': r.c.live }">{{ ago(r.c) }}</span>
                </div>
                <div class="act-t2">
                  <span v-if="r.c.subs.length" class="act-subs"
                    >{{ fmt(r.c.subs.length) }} sub</span
                  >
                  <span>{{ model(r.c.model) }}</span>
                </div>
              </div>
              <div
                v-else
                class="act-s"
                :class="{ 'act-hl': hover?.s === r.s }"
                @pointerenter="setHover({ c: r.c, s: r.s })"
              >
                <span class="act-sd" aria-hidden="true" />
                <span class="act-ti">{{ r.s.type || "Subagent" }}</span>
                <span class="act-ty">{{ r.s.live ? "running" : dur(r.s.end - r.s.start) }}</span>
              </div>
            </template>
            <p v-if="!rows.list.length" class="act-empty">
              {{
                act.chats.length
                  ? "No agents match."
                  : "No agent made a request in the last 3 days."
              }}
            </p>
          </div>
          <div ref="col" class="act-col" :style="{ height: `${Math.max(rows.height, 1)}px` }">
            <canvas
              ref="tl"
              class="act-tl"
              :class="{ 'act-drag': dragging }"
              aria-label="Each chat's bursts of requests, and its subagents under them"
              @pointerdown="down($event, tl, true)"
              @pointermove="move($event, true)"
              @pointerup="up($event, true)"
              @pointercancel="cancel"
              @pointerleave="leave"
              @wheel="wheel($event, tl, true)"
            />
          </div>
        </div>
      </div>
    </div>
    <i ref="probe" class="act-probe" aria-hidden="true" />
  </main>
</template>
