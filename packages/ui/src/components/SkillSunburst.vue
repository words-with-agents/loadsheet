<script setup lang="ts">
import type { Sheet, Usage } from "@loadsheet/schema";
import {
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
} from "@ui-sdk/vue/segmented-control";
import { usePreferredReducedMotion } from "@vueuse/core";
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, useTemplateRef, watch } from "vue";
import { fmt, harnessName, itemName, plural } from "../lib/report";
import { compareBy, foldList, folds, useSort } from "../lib/table";
import { onKey } from "../lib/ui";
import {
  arcIn,
  descendants,
  findNode,
  labelOf,
  lerpArc,
  neverCalled,
  pathTo,
  radiusAt,
  ringLabel,
  sectorPath,
  shows,
  skillLinks,
  stopsFor,
  sunTree,
  type Arc,
  type Ring,
  type SunNode,
} from "../lib/sunburst";
import SortHeader from "./SortHeader.vue";
import TableBar from "./TableBar.vue";

/**
  Skill calls as rings: harness, then project, then skill (or the reverse with the skill at the centre). Clicking
  an arc zooms into it and the table under the chart lists the skills it holds, on the shared cells. A red hatched
  rim round each harness is the share of its installed skills never called, listed at the foot of the table by the
  tokens each loads a session. The page's headline names the chart, so it carries no heading of its own.
*/
const props = defineProps<{ usage: Usage | undefined; sheets: readonly Sheet[] }>();

const RAD = 300;
const SIZE = 2 * (RAD + 20);
const BOX = { x: -SIZE / 2, y: -SIZE / 2, width: SIZE, height: SIZE };
/** How long a shape that went out stays in the mask: a little past the fade in `app.css`. */
const FADED = 200;
const TOP = 5;
/** Harness colour slots in `tokens.css`; any harness past them reuses one. */
const SLOTS = ["claude-code", "codex", "grok", "antigravity", "gemini", "cursor"];
const slot = (h: string) => {
  const i = SLOTS.indexOf(h);
  return i >= 0 ? i : [...h].reduce((n, c) => n + c.charCodeAt(0), 0) % SLOTS.length;
};
const hc = (h: string) => `var(--hc-${slot(h)})`;

const links = computed(() => skillLinks(props.usage));
const harnesses = computed(() => {
  const calls = new Map<string, number>();
  for (const l of links.value) calls.set(l.h, (calls.get(l.h) ?? 0) + l.n);
  return [...calls].sort((a, b) => b[1] - a[1]).map(([id, n]) => ({ id, n }));
});
const dead = computed(() => neverCalled(props.sheets, links.value));

/** The harness on view, or all of them. Usage holds it so the grid under the sunburst shows the same one. */
const hf = defineModel<string | null>("harness", { default: null });
const flip = ref(false);
const order = computed<[Ring, Ring, Ring]>(() => (flip.value ? ["s", "p", "h"] : ["h", "p", "s"]));
const shown = computed(() => links.value.filter((l) => !hf.value || l.h === hf.value));
const root = computed(() => sunTree(shown.value, order.value));
const name = (n: SunNode) => (n.depth ? ringLabel(n.ring, n.id, harnessName) : "");
/** The name where there is room for it in full: the breadcrumb, the hub and screen readers. */
const fullName = (n: SunNode) => (n.depth ? ringLabel(n.ring, n.id, harnessName, true) : "");

// The zoom: `from` and `to` are the focused nodes' keys; rAF drives `d` and hub `r` imperatively while `moving` is true.
const from = ref<string | null>(null);
const to = ref<string | null>(null);
const moving = ref(false);
const hubCircleEl = useTemplateRef<SVGCircleElement>("hubCircleEl");
const litEl = useTemplateRef<SVGGElement>("litEl");
interface TweenEntry {
  el: Element;
  x0a: number;
  x1a: number;
  y0a: number;
  y1a: number;
  x0b: number;
  x1b: number;
  y0b: number;
  y1b: number;
  lastD: string;
}
let tweenEntries: TweenEntry[] = [];
let tweenStopsA: number[] = [];
let tweenStopsB: number[] = [];
const sel = ref<string | null>(null);
const hover = shallowRef<SunNode | null>(null);
/** The arc that has keyboard focus: its ring is drawn round it and the mask has to cover the ring. */
const focused = shallowRef<SunNode | null>(null);
const rimHover = shallowRef<{ h: string; dead: number; installed: number } | null>(null);
const rowSkill = ref<string | null>(null);
const moreSkills = ref(false);
const moreDead = ref(false);
const deadFor = ref<string | null>(null);
const deadHead = ref<HTMLElement | null>(null);
const hubEl = ref<SVGGElement | null>(null);
const arcsEl = ref<SVGGElement | null>(null);

const fromNode = computed(() => findNode(root.value, from.value));
const focus = computed(() => findNode(root.value, to.value));
let frame = 0;
const motion = usePreferredReducedMotion();
/** The arc keyboard focus goes back to once a zoom out settles, the one the zoom left. */
let refocus: string | null = null;
/** The control the zoom out was pressed on; focus is left alone once the user has moved it on. */
let pressed: Element | null = null;
function settle() {
  const key = refocus;
  refocus = null;
  if (key === null) return;
  void nextTick(() => {
    const now = document.activeElement;
    if (now && now !== pressed && now !== document.body) return;
    const arc = [...(arcsEl.value?.querySelectorAll<SVGPathElement>("path") ?? [])].find(
      (p) => p.dataset.key === key,
    );
    (arc ?? hubEl.value)?.focus();
  });
}
/** Zoom into `node`. From the keyboard, focus follows: in to the hub, out to the arc it left. */
function zoom(node: SunNode, byKey = false) {
  cancelAnimationFrame(frame);
  const left = focus.value;
  from.value = to.value;
  to.value = node.depth ? node.key : null;
  sel.value = null;
  moreSkills.value = false;
  deadFor.value = null;
  refocus = null;
  pressed = document.activeElement;
  if (byKey) {
    const out = pathTo(left).includes(node) || !node.depth;
    if (out && left.depth) refocus = pathTo(left)[node.depth]!.key;
    else void nextTick(() => hubEl.value?.focus());
  }
  const still = motion.value === "reduce";
  if (still) {
    moving.value = false;
    tweenEntries = [];
    return settle();
  }
  const aNode = fromNode.value;
  const bNode = focus.value;
  tweenStopsA = stopsFor(rings(aNode));
  tweenStopsB = stopsFor(rings(bNode));
  moving.value = true;
  const start = performance.now();
  const buildTweenEntries = (): TweenEntry[] => {
    const g = arcsEl.value;
    if (!g) return [];
    const byKey = new Map<string, Element>();
    for (const child of g.children) {
      const k = child.getAttribute("data-key");
      if (k !== null) byKey.set(k, child);
    }
    const entries: TweenEntry[] = [];
    for (const { n } of arcs.value) {
      const el = byKey.get(n.key);
      if (!el) continue;
      const ca = arcIn(n, aNode);
      const cb = arcIn(n, bNode);
      entries.push({
        el,
        x0a: ca.x0,
        x1a: ca.x1,
        y0a: ca.y0,
        y1a: ca.y1,
        x0b: cb.x0,
        x1b: cb.x1,
        y0b: cb.y0,
        y1b: cb.y1,
        lastD: el.getAttribute("d") ?? "",
      });
    }
    return entries;
  };
  let entriesReady = false;
  const applyTween = (e: number) => {
    if (!entriesReady) {
      tweenEntries = buildTweenEntries();
      entriesReady = true;
    }
    const s0 = tweenStopsA[0]! + (tweenStopsB[0]! - tweenStopsA[0]!) * e;
    const s1 = tweenStopsA[1]! + (tweenStopsB[1]! - tweenStopsA[1]!) * e;
    const s2 = tweenStopsA[2]! + (tweenStopsB[2]! - tweenStopsA[2]!) * e;
    const s3 = tweenStopsA[3]! + (tweenStopsB[3]! - tweenStopsA[3]!) * e;
    const s4 = tweenStopsA[4]! + (tweenStopsB[4]! - tweenStopsA[4]!) * e;
    const radAt = (y: number) => {
      const i = y <= 0 ? 0 : y >= 3 ? 3 : y | 0;
      const f = y - i > 1 ? 1 : y - i < 0 ? 0 : y - i;
      const a = i === 0 ? s0 : i === 1 ? s1 : i === 2 ? s2 : s3;
      const b = i === 0 ? s1 : i === 1 ? s2 : i === 2 ? s3 : s4;
      return RAD * (a + (b - a) * f);
    };
    hubCircleEl.value?.setAttribute("r", String(radAt(1) - 4));
    for (let i = 0; i < tweenEntries.length; i++) {
      const item = tweenEntries[i]!;
      const x0 = item.x0a + (item.x0b - item.x0a) * e;
      const x1 = item.x1a + (item.x1b - item.x1a) * e;
      const y0 = item.y0a + (item.y0b - item.y0a) * e;
      const y1 = item.y1a + (item.y1b - item.y1a) * e;
      let d = "";
      if (y1 <= 4 && y0 >= 1 && x1 > x0 + 1e-6) {
        const r0 = radAt(y0);
        const r1 = radAt(y1);
        d = sectorPath(x0, x1, r0 + 0.75, Math.max(r0, r1 - 0.75));
      }
      if (d !== item.lastD) {
        item.lastD = d;
        item.el.setAttribute("d", d);
      }
    }
    const roots = litRoots.value;
    const maskGroup = litEl.value;
    if (roots?.length && maskGroup) {
      const active = new Map<string, string>();
      for (const top of roots) {
        const c = lerpArc(arcIn(top, aNode), arcIn(top, bNode), e);
        const wedge = sectorPath(c.x0, c.x1, radAt(c.y0), SIZE / 2, 0);
        if (wedge) active.set(`${top.key}\u0000`, wedge);
        for (let n = top.parent; n?.depth; n = n.parent) {
          const p = lerpArc(arcIn(n, aNode), arcIn(n, bNode), e);
          if (shows(p)) active.set(n.key, sectorPath(p.x0, p.x1, radAt(p.y0), radAt(p.y1), 0));
        }
      }
      const list = shapes.value;
      for (let i = 0; i < list.length; i++) {
        const s = list[i];
        if (!s || s.out !== undefined) continue;
        const nextD = active.get(s.key);
        if (nextD === undefined) continue;
        const pathEl = maskGroup.children[i + 1];
        if (pathEl) pathEl.setAttribute("d", nextD);
      }
    }
  };
  const step = (now: number) => {
    const progress = Math.min(1, (now - start) / 650);
    if (progress < 1) {
      applyTween(ease(progress));
      frame = requestAnimationFrame(step);
    } else {
      moving.value = false;
      tweenEntries = [];
      settle();
    }
  };
  frame = requestAnimationFrame(step);
}
onBeforeUnmount(() => cancelAnimationFrame(frame));
watch([hf, flip], () => {
  cancelAnimationFrame(frame);
  from.value = to.value = sel.value = deadFor.value = null;
  moving.value = false;
  tweenEntries = [];
  moreSkills.value = moreDead.value = false;
  hubCircleEl.value?.setAttribute("r", String(hubR.value));
});

const ease = (x: number) => (x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2);
const rings = (n: SunNode) => Math.min(3, order.value.length - n.depth);
const stops = computed(() => stopsFor(rings(moving.value ? fromNode.value : focus.value)));
const r = (y: number) => radiusAt(stops.value, RAD, y);
/** Where a node's arc sits at rest (or at zoom start before rAF ticks). */
const place = computed(() => {
  const target = moving.value ? fromNode.value : focus.value;
  return (n: SunNode) => arcIn(n, target);
});
const visibleNodes = computed(() => {
  const b = focus.value;
  if (!moving.value) return descendants(b);
  const a = fromNode.value;
  if (a === b) return descendants(b);
  const [base, extra] = a.depth < b.depth ? [a, b] : [b, a];
  const out = descendants(base);
  const seen = new Set(out);
  for (const n of descendants(extra)) if (!seen.has(n)) out.push(n);
  return out;
});
const fillClass = (n: SunNode) => {
  if (flip.value) return n.ring === "s" ? "sb-fa" : n.ring === "p" ? "sb-fp" : `sb-f${slot(n.id)}`;
  return `sb-${n.ring}${slot(n.harness)}`;
};
type Entry = { n: SunNode; c: Arc; fill: string; tail: boolean };
const arcs = computed(() => {
  const p = place.value;
  const b = focus.value;
  const isMoving = moving.value;
  // Keep a separate target if it is wide enough at either end of a zoom (1.65px at the rim).
  const individual = (c: Arc) => shows(c) && (c.y0 === 1 || c.x1 - c.x0 >= 0.0055);
  const out: Entry[] = [];
  // Depth-first traversal interleaves adjacent arcs with their children.
  const tails = new Map<string, Entry>();
  for (const n of visibleNodes.value) {
    const c = p(n);
    const end = isMoving ? arcIn(n, b) : c;
    if (!shows(c) && !shows(end)) continue;
    const fill = fillClass(n);
    const tail = !individual(c) && !individual(end);
    const key = tail ? `${n.depth}:${fill}` : "";
    const prev = tail && tails.get(key);
    if (prev && Math.abs(prev.n.x1 - n.x0) < 1e-6) {
      // Extend both the displayed arc and the source geometry used by the zoom tween.
      prev.n.x1 = n.x1;
      prev.c.x1 = c.x1;
    } else {
      const entry = { n: tail ? { ...n } : n, c, fill, tail };
      out.push(entry);
      if (tail) tails.set(key, entry);
    }
  }
  return out;
});
const labels = computed(() =>
  moving.value
    ? []
    : arcs.value.flatMap(({ n, c, tail }) => {
        if (tail) return [];
        const l = labelOf(name(n), c, r);
        return l ? [{ n, ...l }] : [];
      }),
);
const pathOf = (c: Arc) =>
  shows(c)
    ? sectorPath(c.x0, c.x1, r(c.y0) + (c.y0 >= 1 ? 0.75 : 0), Math.max(r(c.y0), r(c.y1) - 0.75))
    : "";
const solid = (n: SunNode) => n.depth === 1 || (flip.value && n.ring === "s");

const selected = computed(() => (sel.value ? findNode(root.value, sel.value) : null));
/** The arcs that stay lit while the rest dims, each with its ancestors and all it holds; null when none dims. */
const litRoots = computed(() => {
  if (hover.value) return [hover.value];
  if (rowSkill.value) {
    const s = rowSkill.value;
    const list: SunNode[] = [];
    for (const n of pathTo(focus.value)) if (n.ring === "s" && n.id === s) list.push(n);
    for (const n of visibleNodes.value) if (n.ring === "s" && n.id === s) list.push(n);
    return list;
  }
  return selected.value && [selected.value];
});
/**
  The lit arcs as shapes in the mask over the arcs, by key: a wedge from each lit arc out to the edge covers all it
  holds, and a sector covers each ancestor. A hover changes these few shapes and leaves every arc as it is.
*/
const lit = computed(() => {
  const out = new Map<string, string>();
  for (const top of litRoots.value ?? []) {
    const c = place.value(top);
    const wedge = sectorPath(c.x0, c.x1, r(c.y0), SIZE / 2, 0);
    if (wedge) out.set(`${top.key}\u0000`, wedge);
    for (let n = top.parent; n?.depth; n = n.parent) {
      const p = place.value(n);
      if (shows(p)) out.set(n.key, sectorPath(p.x0, p.x1, r(p.y0), r(p.y1), 0));
    }
  }
  return out;
});
// Keep each fading path in place. Removing one makes the tabs recheck focus across the entire panel.
type Shape = { key: string; d: string; out?: number };
const shapes = shallowRef<(Shape | null)[]>([]);
watch(lit, (now) => {
  const at = performance.now();
  const added = new Map(now);
  const free: number[] = [];
  const slots = shapes.value.map((s, i): Shape | null => {
    if (s) {
      const d = now.get(s.key);
      if (d) {
        added.delete(s.key);
        return { key: s.key, d };
      }
      if (s.out === undefined) return { ...s, out: at };
      if (at - s.out < FADED) return s;
    }
    free.push(i);
    return null;
  });
  for (const [key, d] of added) slots[free.pop() ?? slots.length] = { key, d };
  shapes.value = slots;
});

// A text vnode updates its data in place. Replacing the label's textContent also triggers a tab scan.
const HubText = ({ value }: { value: string }) => value;
const hubR = computed(() => r(1) - 4);
const hub = computed(() => {
  const cut = (s: string) => {
    const room = Math.floor((hubR.value * 1.7) / 6.2);
    return s.length > room ? `${s.slice(0, room - 1)}…` : s;
  };
  if (rimHover.value) {
    const { h, dead: d, installed } = rimHover.value;
    return {
      a: fmt(d),
      b: cut(`of ${installed} ${harnessName(h)} skills never called`),
      dead: true,
    };
  }
  const f = focus.value;
  if (hover.value) {
    const share = f.value ? Math.round((hover.value.value / f.value) * 100) : 0;
    return {
      a: fmt(hover.value.value),
      b: cut(`${fullName(hover.value)} · ${share}%`),
      dead: false,
    };
  }
  return {
    a: fmt(f.value),
    b: cut(f.depth ? `calls · ${fullName(f)}` : "skill calls"),
    dead: false,
  };
});

function onArc(n: SunNode, byKey = false) {
  if (n === focus.value) return n.parent && zoom(n.parent, byKey);
  if (n.children.length) return zoom(n, byKey);
  sel.value = sel.value === n.key ? null : n.key;
}
function arcEvent(event: Event) {
  const path = event.target;
  if (!(path instanceof Element) || path.getAttribute("role") !== "button") return;
  const node = findNode(root.value, path.getAttribute("data-key"));
  switch (event.type) {
    case "mouseenter":
      hover.value = node;
      break;
    case "mouseleave":
      hover.value = null;
      break;
    case "focus":
      hover.value = focused.value = node;
      break;
    case "blur":
      hover.value = focused.value = null;
      break;
    case "click":
      onArc(node);
      break;
    case "keydown":
      if (event instanceof KeyboardEvent && (event.key === "Enter" || event.key === " ")) {
        event.preventDefault();
        onArc(node, true);
      }
  }
}

function onHub(byKey = false) {
  const p = focus.value.parent;
  if (p) zoom(p, byKey);
}

// The rim shows round the harness ring when the chart starts at the harnesses, at rest, at the top or on one harness.
const rim = computed(() => {
  if (flip.value || moving.value || (focus.value.depth && focus.value.ring !== "h")) return [];
  const r0 = RAD + 5;
  const r1 = RAD + 12;
  const list = focus.value.depth ? [focus.value] : root.value.children;
  return list
    .map((n) => ({ n, c: arcIn(n, focus.value) }))
    .filter(({ n, c }) => n.ring === "h" && c.x1 - c.x0 > 1e-6)
    .flatMap(({ n, c }) => {
      const d = dead.value.get(n.id);
      if (!d?.installed) return [];
      const mid = c.x0 + (c.x1 - c.x0) * (1 - d.skills.length / d.installed);
      return [
        { h: n.id, key: `${n.id}:c`, path: sectorPath(c.x0, mid, r0, r1, 0.6), dead: false, d },
        { h: n.id, key: `${n.id}:d`, path: sectorPath(mid, c.x1, r0, r1, 0.6), dead: true, d },
      ].filter((p) => p.path);
    });
});
function onRim(h: string) {
  deadFor.value = h;
  moreDead.value = false;
  deadHead.value?.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

// The breadcrumb and the table follow the selected leaf, else the focused arc.
const atNode = computed(() => findNode(root.value, sel.value ?? to.value));
const chain = computed(() => pathTo(atNode.value));
const crumbs = computed(() => chain.value.map((n) => ({ key: n.key, label: fullName(n) })));
function go(key: string | null) {
  const n = findNode(root.value, key);
  zoom(n.children.length ? n : (n.parent ?? root.value));
}

const rows = computed(() => {
  const by = new Map<
    string,
    { s: string; n: number; projects: Set<string>; by: Map<string, number> }
  >();
  for (const l of shown.value) {
    if (!chain.value.every((n) => l[n.ring] === n.id)) continue;
    const row = by.get(l.s) ?? { s: l.s, n: 0, projects: new Set(), by: new Map() };
    row.n += l.n;
    row.projects.add(l.p);
    row.by.set(l.h, (row.by.get(l.h) ?? 0) + l.n);
    by.set(l.s, row);
  }
  const order = compareBy(sorted, sort.dir);
  return [...by.values()].sort((a, b) => order(a, b) || (a.s < b.s ? -1 : 1));
});
const { sort, by: sortBy } = useSort<"n" | "projects">("n");
const sorted = (row: { n: number; projects: Set<string> }) =>
  sort.key === "n" ? row.n : row.projects.size;
const maxCalls = computed(() => rows.value.reduce((m, row) => Math.max(m, row.n), 0));
const maxProjects = computed(() =>
  rows.value.reduce((m, row) => Math.max(m, row.projects.size), 0),
);
const fold = (n: number) => folds(n, TOP);
// The table body renders again only for `flip` and the two lists of rows it shows: a hover lights arcs, never a row.
const rowsShown = computed(() => foldList(rows.value, TOP, moreSkills.value));

const deadHarness = computed(
  () => deadFor.value ?? hf.value ?? (!flip.value ? (chain.value[0]?.id ?? null) : null),
);
/** One row per harness and skill: a skill never called in one harness may be called in another. */
const deadList = computed(() => {
  const h = deadHarness.value;
  const of = h ? [dead.value.get(h)].filter((d) => d !== undefined) : [...dead.value.values()];
  return of
    .flatMap((d) => d.skills.map((s) => ({ ...s, h: d.harness })))
    .sort((a, b) => b.tokens - a.tokens || (a.item < b.item ? -1 : +(a.item > b.item)));
});
const deadShown = computed(() => foldList(deadList.value, TOP, moreDead.value));
const maxDead = computed(() => deadList.value.reduce((m, s) => Math.max(m, s.tokens), 0));
const deadTokens = computed(() =>
  deadHarness.value ? deadList.value.reduce((n, s) => n + s.tokens, 0) : 0,
);
</script>

<template>
  <section v-if="links.length" class="sb">
    <div class="sb-head">
      <SegmentedControl
        class="vsw"
        aria-label="Centre"
        :value="flip ? 'skill' : 'harness'"
        @update:value="(v) => v && (flip = v === 'skill')"
      >
        <SegmentedControlIndicator />
        <SegmentedControlItem value="harness">Harness first</SegmentedControlItem>
        <SegmentedControlItem value="skill">Skill first</SegmentedControlItem>
      </SegmentedControl>
    </div>
    <div v-if="harnesses.length > 1" class="fchips" role="group" aria-label="Harness">
      <button
        v-for="h in harnesses"
        :key="h.id"
        type="button"
        class="fchip"
        :aria-pressed="hf === h.id"
        @click="hf = hf === h.id ? null : h.id"
      >
        <i :style="{ background: hc(h.id) }" />{{ harnessName(h.id)
        }}<b class="num">{{ fmt(h.n) }}</b>
      </button>
    </div>
    <nav class="sb-crumbs" aria-label="Zoom">
      <button v-if="chain.length" type="button" @click="go(null)">
        {{ hf ? harnessName(hf) : "All harnesses" }}
      </button>
      <b v-else>{{ hf ? harnessName(hf) : "All harnesses" }}</b>
      <template v-for="(c, i) in crumbs" :key="c.key">
        <span aria-hidden="true">›</span>
        <b v-if="i === crumbs.length - 1">{{ c.label }}</b>
        <button v-else type="button" @click="go(c.key)">{{ c.label }}</button>
      </template>
      <span class="num muted">{{ plural(atNode.value, "call") }}</span>
    </nav>
    <svg
      class="sb-chart"
      style="contain: layout style"
      :viewBox="`${-SIZE / 2} ${-SIZE / 2} ${SIZE} ${SIZE}`"
      role="img"
      :aria-label="`${plural(focus.value, 'skill call')} by ${order.map((o) => ({ h: 'harness', p: 'project', s: 'skill' })[o]).join(', then ')}`"
    >
      <defs>
        <pattern
          id="sb-hatch"
          width="5"
          height="5"
          patternUnits="userSpaceOnUse"
          patternTransform="rotate(45)"
        >
          <rect width="5" height="5" class="sb-hatch-bg" />
          <rect width="2" height="5" class="sb-hatch-fg" />
        </pattern>
        <mask id="sb-lit" maskUnits="userSpaceOnUse" v-bind="BOX">
          <rect class="sb-dim" v-bind="BOX" />
          <g ref="litEl" class="sb-lit">
            <rect v-bind="BOX" :class="{ on: !litRoots }" />
            <path
              v-for="(s, slot) in shapes"
              :key="slot"
              :d="s?.d"
              :class="{
                on: s && s.out === undefined,
                ring: focused && s?.key === `${focused.key}\u0000`,
              }"
            />
          </g>
        </mask>
      </defs>
      <g
        class="sb-hub"
        ref="hubEl"
        :class="{ up: focus.depth > 0 }"
        :tabindex="focus.depth ? 0 : undefined"
        :role="focus.depth ? 'button' : undefined"
        :aria-label="focus.depth ? 'Zoom out' : undefined"
        @click="onHub()"
        @keydown="onKey($event, () => onHub(true))"
      >
        <circle ref="hubCircleEl" :r="hubR" />
        <text class="num a" :class="{ dead: hub.dead }" y="-4"><HubText :value="hub.a" /></text>
        <text class="b" y="18"><HubText :value="hub.b" /></text>
      </g>
      <g :mask="litRoots ? 'url(#sb-lit)' : undefined">
        <g
          ref="arcsEl"
          v-memo="[arcs]"
          class="sb-arcs"
          :shape-rendering="moving ? 'optimizeSpeed' : undefined"
          @mouseenter.capture="arcEvent"
          @mouseleave.capture="arcEvent"
          @focus.capture="arcEvent"
          @blur.capture="arcEvent"
          @click.capture="arcEvent"
          @keydown.capture="arcEvent"
        >
          <template v-for="{ n, c, fill, tail } in arcs" :key="n.key">
            <path
              v-if="tail"
              :data-key="n.key"
              :d="pathOf(c)"
              :class="fill"
              class="sb-tail"
              aria-hidden="true"
            />
            <path
              v-else
              :data-key="n.key"
              :d="pathOf(c)"
              :class="fill"
              tabindex="0"
              role="button"
              :aria-label="`${fullName(n)}, ${plural(n.value, 'call')}`"
            />
          </template>
        </g>
      </g>
      <g class="sb-labels" :class="{ moving }" aria-hidden="true">
        <text
          v-for="l in labels"
          :key="l.n.key"
          dy=".35em"
          :transform="l.transform"
          :class="{ in: l.inner, on: solid(l.n), mono: l.n.ring === 's' }"
        >
          {{ l.text }}
        </text>
      </g>
      <g class="sb-rim">
        <path
          v-for="p in rim"
          :key="p.key"
          :d="p.path"
          :class="{ dead: p.dead }"
          :tabindex="p.dead ? 0 : undefined"
          :role="p.dead ? 'button' : undefined"
          :aria-label="
            p.dead
              ? `${p.d.skills.length} of ${p.d.installed} ${harnessName(p.h)} skills never called`
              : undefined
          "
          @mouseenter="
            p.dead && (rimHover = { h: p.h, dead: p.d.skills.length, installed: p.d.installed })
          "
          @mouseleave="rimHover = null"
          @click="p.dead && onRim(p.h)"
          @keydown="p.dead && onKey($event, () => onRim(p.h))"
        />
      </g>
    </svg>
    <div class="ccard">
      <table class="ctable sbt">
        <thead>
          <tr>
            <th>Skill</th>
            <SortHeader col="n" :sort="sort" right @sort="sortBy('n')">Calls</SortHeader>
            <SortHeader col="projects" :sort="sort" right @sort="sortBy('projects')"
              >Projects</SortHeader
            >
            <th>Harness</th>
          </tr>
        </thead>
        <tbody v-memo="[flip, rowsShown, deadShown]">
          <tr
            v-for="row in rowsShown"
            :key="row.s"
            @mouseenter="rowSkill = row.s"
            @mouseleave="rowSkill = null"
          >
            <td class="mono">{{ itemName(row.s) }}</td>
            <td class="r"><TableBar :value="row.n" :max="maxCalls" :label="fmt(row.n)" /></td>
            <td class="r">
              <TableBar
                :value="row.projects.size"
                :max="maxProjects"
                :label="fmt(row.projects.size)"
              />
            </td>
            <td>
              <span class="mini split"
                ><i
                  v-for="[h, n] in row.by"
                  :key="h"
                  :style="{ width: `${(n / row.n) * 100}%`, background: hc(h) }"
              /></span>
            </td>
          </tr>
          <tr v-if="fold(rows.length)" class="more-row">
            <td colspan="4">
              <button
                type="button"
                class="more-b"
                :aria-expanded="moreSkills"
                @click="moreSkills = !moreSkills"
              >
                <span class="mi" :class="{ up: moreSkills }"
                  ><svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                    <path
                      d="M2.5 4.5 6 8l3.5-3.5"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="1.5"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                    /></svg
                ></span>
                <template v-if="moreSkills">Show less</template>
                <template v-else
                  >Show {{ rows.length - TOP }} more<span class="mv num">{{
                    plural(
                      rows.slice(TOP).reduce((n, x) => n + x.n, 0),
                      "call",
                    )
                  }}</span></template
                >
              </button>
            </td>
          </tr>
          <template v-if="!flip && deadList.length">
            <tr ref="deadHead" class="sb-dh">
              <td colspan="4">
                Never called{{ deadHarness ? ` in ${harnessName(deadHarness)}` : ""
                }}<span class="muted"
                  >{{ plural(deadList.length, "skill")
                  }}{{
                    deadTokens
                      ? ` · ${fmt(deadTokens)} tokens a session`
                      : " · tokens each loads a session"
                  }}</span
                >
              </td>
            </tr>
            <tr v-for="s in deadShown" :key="`${s.h}:${s.item}`" class="sb-dead">
              <td class="mono">
                <span class="sb-dn"
                  ><i v-if="!deadHarness" class="sb-dot" :style="{ background: hc(s.h) }" /><span
                    class="sb-dk"
                    >{{ itemName(s.item) }}</span
                  ><span v-if="!deadHarness" class="sb-dh-n">{{ harnessName(s.h) }}</span></span
                >
              </td>
              <td class="r num">0</td>
              <td class="r muted">—</td>
              <td>
                <TableBar
                  v-if="s.tokens"
                  :value="s.tokens"
                  :max="maxDead"
                  :label="`${fmt(s.tokens)} tokens`"
                />
                <span v-else class="muted">not loaded</span>
              </td>
            </tr>
            <tr v-if="fold(deadList.length)" class="more-row">
              <td colspan="4">
                <button
                  type="button"
                  class="more-b"
                  :aria-expanded="moreDead"
                  @click="moreDead = !moreDead"
                >
                  <span class="mi" :class="{ up: moreDead }"
                    ><svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                      <path
                        d="M2.5 4.5 6 8l3.5-3.5"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.5"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                      /></svg
                  ></span>
                  {{ moreDead ? "Show less" : `Show ${deadList.length - TOP} more` }}
                </button>
              </td>
            </tr>
          </template>
        </tbody>
      </table>
    </div>
  </section>
</template>
