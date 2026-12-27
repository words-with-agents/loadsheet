<script setup lang="ts">
import { useResizeObserver } from "@vueuse/core";
import { computed, ref } from "vue";
import { esc, hideTip, showTip } from "../lib/ui";
import { fmt, type Kind } from "../lib/format";
import { squarify, type Rect } from "../lib/squarify";

export interface Block {
  id: string;
  /** The full name, always in the DOM so search and screen readers find it. */
  name: string;
  /** What the block shows when it has room. */
  label: string;
  value: number;
  group: Kind | "harness";
  dead?: boolean;
}

/**
  The map: one block per loaded thing, its area its tokens. Blocks group by kind, never-used ones cluster at the end of
  their kind, and both levels are squarified. A block too small to label keeps its name as hidden text and stays a button.
*/
const props = withDefaults(
  defineProps<{
    blocks: Block[];
    selected?: string;
    unit?: string;
    interactive?: boolean;
    width?: number;
    height?: number;
  }>(),
  { unit: "tokens a session", interactive: true, width: 960, height: 480 },
);
const emit = defineEmits<{ select: [id: string] }>();

const el = ref<HTMLElement>();
const size = ref({ w: 0, h: 0 });
useResizeObserver(el, ([entry]) => {
  if (!entry) return;
  const { width: w, height: h } = entry.contentRect;
  if (w !== size.value.w || h !== size.value.h) size.value = { w, h };
});

const GAP = 3;
/** Groups sit this much further apart than blocks inside one. */
const GROUP = 4;
const ORDER = ["harness", "mcp", "instr", "skill", "agent"] as const;

function inset<T>(rect: Rect<T>, padding: number): Rect<T> {
  const horizontal = Math.min(padding, rect.w / 4);
  const vertical = Math.min(padding, rect.h / 4);
  return {
    item: rect.item,
    x: rect.x + horizontal,
    y: rect.y + vertical,
    w: rect.w - horizontal * 2,
    h: rect.h - vertical * 2,
  };
}

/** A narrow kind stacks its blocks as full-width rows, so each name gets the whole width. */
function strips<T extends { value: number }>(
  items: T[],
  x: number,
  y: number,
  w: number,
  h: number,
) {
  const total = items.reduce((n, i) => n + i.value, 0);
  let top = y;
  return items.map((item) => {
    const ih = (item.value / total) * h;
    const r = { item, x, y: top, w, h: ih };
    top += ih;
    return r;
  });
}

const rects = computed(() => {
  // Before the first measure, lay out at a nominal size so the names are in the DOM from the first render.
  const W = size.value.w || props.width;
  const H = size.value.h || props.height;
  const total = props.blocks.reduce((n, b) => n + b.value, 0);
  if (!total) return [];
  // A floor of about 8×8px keeps every block clickable, however few tokens it adds.
  const floor = (total * 64) / (W * H);
  const leaf = (b: Block) => ({ b, value: Math.max(b.value, floor) });
  // Inside a kind, the used blocks come first, largest first, and the never-used ones follow, so they cluster at its end.
  const groups = ORDER.map((g) => {
    const mine = props.blocks
      .filter((b) => b.group === g && b.value > 0)
      .map(leaf)
      .sort((a, b) => Number(!!a.b.dead) - Number(!!b.b.dead) || b.value - a.value);
    return { items: mine, value: mine.reduce((n, x) => n + x.value, 0) };
  });
  const out: { b: Block; style: Record<string, string>; mode: "" | "s" | "t" }[] = [];
  for (const group of squarify(groups, 0, 0, W, H)) {
    const { item, x, y, w, h } = inset(group, GROUP / 2);
    const canStack =
      w < 200 && h > w * 1.5 && item.items.every((leaf) => (leaf.value / item.value) * h >= 8);
    const leaves = canStack
      ? strips(item.items, x, y, w, h)
      : squarify(item.items, x, y, w, h, true);
    for (const leaf of leaves) {
      const rect = inset(leaf, GAP / 2);
      out.push({
        b: rect.item.b,
        style: {
          left: `${(rect.x / W) * 100}%`,
          top: `${(rect.y / H) * 100}%`,
          width: `${(rect.w / W) * 100}%`,
          height: `${(rect.h / H) * 100}%`,
        },
        mode: rect.w >= 56 && rect.h >= 50 ? "" : rect.h >= 16 && rect.w >= 64 ? "s" : "t",
      });
    }
  }
  return out;
});

const kindClass = (b: Block) => `k-${b.group === "harness" ? "h" : b.dead ? "dead" : b.group}`;
function blockAt(e: MouseEvent) {
  const block = e.target instanceof Element && e.target.closest<HTMLElement>("[data-bi]");
  return block ? rects.value[Number(block.dataset.bi)]?.b : undefined;
}
function move(e: MouseEvent) {
  const b = blockAt(e);
  if (!b) return hideTip();
  showTip(e, `<b>${esc(b.name)}</b> · ${fmt(b.value)} ${props.unit}`);
}
function select(e: MouseEvent) {
  const b = blockAt(e);
  if (props.interactive && b && b.group !== "harness") emit("select", b.id);
}
</script>

<template>
  <div
    ref="el"
    class="tm"
    @mousemove="move"
    @mouseleave="hideTip"
    @click="select"
    :data-sel="(selected && interactive) || undefined"
  >
    <template v-for="(r, i) in rects" :key="r.b.id">
      <div
        v-if="r.b.group === 'harness' || !interactive"
        class="b"
        :class="[kindClass(r.b), r.mode]"
        :style="r.style"
        :data-bi="i"
      >
        <template v-if="r.mode !== 't'">
          <b>{{ r.b.label }}</b><span class="num">{{ fmt(r.b.value) }}</span>
        </template>
        <span v-if="r.mode === 't' || r.b.label !== r.b.name" class="sr">{{ r.b.name }}</span>
      </div>
      <button
        v-else
        type="button"
        class="b"
        :class="[kindClass(r.b), r.mode]"
        :style="r.style"
        :data-bi="i"
        :aria-label="`${r.b.name}, ${fmt(r.b.value)} ${unit}${r.b.dead ? ', never used' : ''}`"
        :aria-pressed="selected === r.b.id"
      >
        <template v-if="r.mode !== 't'">
          <b>{{ r.b.label }}</b><span class="num">{{ fmt(r.b.value) }}</span>
        </template>
        <span v-if="r.mode === 't' || r.b.label !== r.b.name" class="sr">{{ r.b.name }}</span>
      </button>
    </template>
  </div>
</template>
