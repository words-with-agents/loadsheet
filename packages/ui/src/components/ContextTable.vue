<script setup lang="ts">
import { useEventListener, useResizeObserver } from "@vueuse/core";
import {
  computed,
  nextTick,
  onBeforeMount,
  onMounted,
  ref,
  shallowReactive,
  useTemplateRef,
  watch,
} from "vue";
import {
  type CItem,
  type Segment,
  HDOC,
  KVAR,
  firstSentence,
  groupName,
  groupNote,
  share,
  short,
  sourceFile,
  tok,
  useView,
} from "../lib/context";
import { harnessName } from "../lib/format";
import { esc, hideTip, onKey, showTip, tipBeside } from "../lib/ui";

/**
  The same segments as rows. Skills open into where they come from; every list shows its top five and folds the
  rest behind one full-width row. An item with a description shows its first sentence, and the whole of it on click.
*/
/** `free: false` leaves out the last row, the window left free, where there is no session to fill it (a pack). */
const props = withDefaults(defineProps<{ free?: boolean }>(), { free: true });
const view = useView();
const st = view.st;
const TOP = 5;

const prepare = (i: CItem) => ({
  ...i,
  nameLo: i.name.toLowerCase(),
  summary: i.description && firstSentence(i.description),
});
type Item = ReturnType<typeof prepare>;

const prepared = computed(() =>
  view.ctx().segments.map((s) => {
    const items = s.items.map(prepare);
    const loaded = items.filter((i) => i.tokens > 0);
    const groups =
      s.id === "skill"
        ? [...Map.groupBy(loaded, (i) => i.group)]
            .map(([group, items]) => ({
              key: `${s.id}:${group}`,
              name: groupName(group),
              note: groupNote(group, items),
              items,
              off: false,
              tokens: items.reduce((n, i) => n + i.tokens, 0),
            }))
            .sort((a, b) => b.tokens - a.tokens)
        : [];
    if (s.id === "skill" && loaded.length < items.length) {
      groups.push({
        key: "skill:off",
        name: "Installed, not loaded",
        note: "they add nothing before you type",
        items: items.filter((i) => i.tokens === 0),
        off: true,
        tokens: 0,
      });
    }
    return { s, items, loaded: loaded.length, groups };
  }),
);

type Row =
  | { t: "grp"; key: string; s: Segment; open: boolean; canOpen: boolean; n: number }
  | {
      t: "src";
      key: string;
      s: Segment;
      name: string;
      note: string;
      tokens: number;
      n: number;
      open: boolean;
      off: boolean;
    }
  | { t: "it"; key: string; s: Segment; i: Item; lvl: number; open: boolean }
  | { t: "more"; key: string; list: string; lvl: number; n: number; tokens: number }
  | { t: "fewer"; key: string; list: string; lvl: number }
  | { t: "free"; key: string; tokens: number | undefined }
  | { t: "none"; key: string };

const rows = computed<Row[]>(() => {
  const q = st.q.trim().toLowerCase();
  const matching = (items: Item[]) => (q ? items.filter((i) => i.nameLo.includes(q)) : items);
  const out: Row[] = [];
  const list = (s: Segment, items: Item[], key: string, lvl: number) => {
    const full = st.all || !!q || st.more.has(key) || items.length <= TOP + 1;
    let n = 0;
    let tokens = 0;
    for (const [index, i] of items.entries()) {
      if (!full && index >= TOP && (!st.flash || st.flash !== `item:${s.id}:${i.id}`)) {
        n++;
        tokens += i.tokens;
        continue;
      }
      const k = `${s.id}:${i.id}`;
      out.push({ t: "it", key: `it:${k}`, s, i, lvl, open: !!i.description && st.desc.has(k) });
    }
    if (!full) {
      out.push({ t: "more", key: `more:${key}`, list: key, lvl, n, tokens });
    } else if (st.more.has(key) && !st.all && !q && items.length > TOP + 1)
      out.push({ t: "fewer", key: `more:${key}`, list: key, lvl });
  };
  for (const { s, items, loaded, groups } of prepared.value) {
    const canOpen = items.length > 0;
    const open = canOpen && (st.all || !!q || st.open.has(s.id));
    if (s.id !== "skill") {
      const hits = matching(items);
      if (q && !hits.length) continue;
      out.push({ t: "grp", key: `grp:${s.id}`, s, open, canOpen, n: q ? hits.length : loaded });
      if (open) list(s, hits, s.id, 1);
      continue;
    }
    const matches = q ? groups.map((g) => ({ ...g, items: matching(g.items) })) : groups;
    const n = q ? matches.reduce((total, g) => total + g.items.length, 0) : loaded;
    if (q && !n) continue;
    out.push({ t: "grp", key: `grp:${s.id}`, s, open, canOpen, n });
    if (!open) continue;
    for (const { key, name, note, tokens, items, off } of matches) {
      if (!items.length) continue;
      const gopen = st.all || !!q || st.src.has(key);
      out.push({
        t: "src",
        key: `src:${key}`,
        s,
        name,
        note,
        tokens,
        n: items.length,
        open: gopen,
        off,
      });
      if (gopen) list(s, items, key, 2);
    }
  }
  if (q && !out.length) out.push({ t: "none", key: "none" });
  else if (!q && props.free) out.push({ t: "free", key: "free", tokens: view.ctx().free });
  return out;
});

const max = computed(() => Math.max(1, ...view.ctx().segments.map((s) => s.tokens)));
const barWidth = (v: number) => `${Math.max((v / max.value) * 100, v ? 0.4 : 0)}%`;
const win = computed(() => view.ctx().window);
const doc = computed(() => HDOC[view.harness()]);

const body = useTemplateRef<HTMLTableSectionElement>("body");
const client = ref(false);
const windowed = computed(() => client.value && rows.value.length > 120);
// Hydrate the complete server table before removing offscreen rows.
onBeforeMount(() => {
  client.value = !import.meta.env.SSR && !document.querySelector(".setup-table tbody tr");
});
onMounted(() => {
  client.value = !import.meta.env.SSR;
});

const first = ref(0);
const height = ref(29);
const viewport = ref(0);
const count = computed(() => Math.max(45, Math.ceil(viewport.value / height.value) + 16));
const start = computed(() =>
  windowed.value ? Math.min(first.value, Math.max(0, rows.value.length - count.value)) : 0,
);
const visibleRows = computed(() =>
  windowed.value ? rows.value.slice(start.value, start.value + count.value) : rows.value,
);

// Collapsed items are a single line. Remember taller rows even while they are offscreen.
const measured = shallowReactive(new Map<string, number>());
const offsets = computed(() => {
  const edges = [0];
  if (windowed.value)
    for (const r of rows.value) {
      const size = r.t === "it" && !r.open ? height.value : (measured.get(r.key) ?? height.value);
      edges.push(edges.at(-1)! + size);
    }
  return edges;
});
const before = computed(() => offsets.value[start.value]!);
const after = computed(() =>
  windowed.value
    ? offsets.value.at(-1)! - offsets.value[start.value + visibleRows.value.length]!
    : 0,
);

let revealing = false;
function updateWindow() {
  if (!windowed.value || !body.value || revealing) return;
  viewport.value = window.innerHeight;
  const top = -body.value.getBoundingClientRect().top;
  const edges = offsets.value;
  let lo = 0;
  let hi = edges.length - 1;
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (edges[mid]! <= top) lo = mid;
    else hi = mid;
  }
  first.value = Math.max(0, lo - 8);
}
useEventListener(["scroll", "resize"], updateWindow, { passive: true });
function measureRows() {
  if (!windowed.value || !body.value) return;
  const elements = body.value.children;
  const skip = before.value ? 1 : 0;
  let sampled = false;
  visibleRows.value.forEach((r, i) => {
    if (r.t === "it" && !r.open) {
      // A spacer has no cells, so the adjacent row can lose half a collapsed border.
      if (sampled || i === 0 || i === visibleRows.value.length - 1) return;
      sampled = true;
      const size = elements[i + skip]!.getBoundingClientRect().height;
      if (size) height.value = size;
    } else {
      measured.set(r.key, elements[i + skip]!.getBoundingClientRect().height);
    }
  });
  updateWindow();
}
useResizeObserver(body, measureRows);

function toggleGrp(s: Segment, canOpen: boolean) {
  if (!canOpen) {
    st.sel = st.sel === s.id ? null : s.id;
    return;
  }
  st.all = false;
  if (st.open.has(s.id)) st.open.delete(s.id);
  else st.open.add(s.id);
  st.sel = st.open.has(s.id) ? s.id : null;
}
function toggle(set: Set<string>, key: string) {
  if (!windowed.value || set !== st.desc) st.all = false;
  st.flash = null;
  if (set.has(key)) set.delete(key);
  else set.add(key);
}
const why = (s: Segment, i: CItem) => {
  const file = sourceFile(i);
  const what = s.id === "subagent" ? "hand work to this agent" : "use this skill";
  return `${esc(harnessName(view.harness()))} puts this description in every session so the agent knows when to ${what}.${file ? `<br><span class="dim">From the frontmatter of ${esc(file)}</span>` : ""}`;
};

/** The map sent you to a row: bring it to the centre and keep it lit until the next press or key. */
const lit = ref(false);
/** Kept once a row was sent to, so the page is tall enough to centre a row near its end. */
const room = ref(false);
const unlight = () => (lit.value = false);
useEventListener(["pointerdown", "keydown"], unlight, { capture: true });
watch(
  () => st.revealPending,
  async (pending) => {
    if (!pending) return;
    st.revealPending = false;
    const flash = !!st.flash;
    lit.value = flash;
    room.value = true;
    revealing = true;
    if (rows.value.length > 120) {
      const target = rows.value.findIndex((r) =>
        !flash
          ? r.t === "grp" && r.s.id === st.sel
          : r.t === "src"
            ? r.key.slice(4) === st.flash
            : r.t === "it" && `item:${r.s.id}:${r.i.id}` === st.flash,
      );
      first.value = Math.max(0, target - Math.floor(count.value / 2));
    }
    // The router scrolls to the top once the switch to the table has rendered; wait it out.
    await nextTick();
    await new Promise((done) => requestAnimationFrame(done));
    if (windowed.value) {
      measureRows();
      await nextTick();
    }
    // The tile that sent you here is gone with the map, so a keyboard carries on from its row, or a "+N more"
    // tile from its group's.
    const row = body.value?.querySelector<HTMLElement>(flash ? "tr.flash" : "tr.grp.on");
    row?.scrollIntoView({ block: "center" });
    row?.focus({ preventScroll: true });
    revealing = false;
  },
  { immediate: true, flush: "post" },
);
</script>

<template>
  <div class="ccard" :class="{ room }">
    <table class="ctable setup-table">
      <thead>
        <tr>
          <th>What loads</th>
          <th class="r">Tokens</th>
          <th class="c-bar"><span class="sr">Share</span></th>
          <th class="r">Of window</th>
          <th class="r c-n">Count</th>
        </tr>
      </thead>
      <tbody ref="body">
        <tr v-if="before" aria-hidden="true" :style="{ height: before + 'px' }" />
        <template v-for="r in visibleRows" :key="r.key">
          <tr
            v-if="r.t === 'grp'"
            class="grp"
            :class="{ open: r.open, on: st.sel === r.s.id }"
            tabindex="0"
            :aria-expanded="r.canOpen ? r.open : undefined"
            @click="toggleGrp(r.s, r.canOpen)"
            @keydown="onKey($event, () => toggleGrp(r.s, r.canOpen))"
          >
            <td>
              <span class="car"
                ><svg
                  v-if="r.canOpen"
                  width="12"
                  height="12"
                  viewBox="0 0 12 12"
                  aria-hidden="true"
                >
                  <path
                    d="M4.5 2.5 8 6 4.5 9.5"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.5"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  /></svg></span
              ><span class="sw" :style="{ background: KVAR[r.s.id] }" />{{ r.s.label }}
              <template v-if="r.s.id === 'harness'"
                ><span class="note">{{ r.s.sub }}</span
                ><a
                  v-if="doc"
                  class="doc"
                  :href="doc.url"
                  target="_blank"
                  rel="noopener"
                  @click.stop
                  >{{ doc.label }} ↗</a
                ></template
              >
            </td>
            <td class="r num">{{ short(r.s.tokens) }}</td>
            <td class="c-bar">
              <div class="mini-b" :style="{ '--bw': barWidth(r.s.tokens), '--bc': KVAR[r.s.id] }" />
            </td>
            <td class="r num muted">{{ share(r.s.tokens, win) }}</td>
            <td class="r num muted c-n">{{ r.canOpen ? r.n : "" }}</td>
          </tr>
          <tr
            v-else-if="r.t === 'src'"
            class="src"
            :class="{ open: r.open, off: r.off, flash: lit && st.flash === r.key.slice(4) }"
            tabindex="0"
            :aria-expanded="r.open"
            @click="toggle(st.src, r.key.slice(4))"
            @keydown="onKey($event, () => toggle(st.src, r.key.slice(4)))"
          >
            <td>
              <span class="car"
                ><svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                  <path
                    d="M4.5 2.5 8 6 4.5 9.5"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.5"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  /></svg></span
              >{{ r.name }}<span v-if="r.note" class="note">{{ r.note }}</span>
            </td>
            <td class="r num">{{ r.off ? "0" : short(r.tokens) }}</td>
            <td class="c-bar">
              <div
                v-if="!r.off"
                class="mini-b"
                :style="{ '--bw': barWidth(r.tokens), '--bc': KVAR[r.s.id] }"
              />
            </td>
            <td class="r num muted">{{ r.off ? "" : share(r.tokens, win) }}</td>
            <td class="r num muted c-n">{{ r.n }}</td>
          </tr>
          <tr
            v-else-if="r.t === 'it'"
            class="it"
            :class="[
              `l${r.lvl}`,
              {
                off: r.i.tokens === 0,
                'has-d': r.i.description,
                'd-open': r.open,
                flash: lit && st.flash === `item:${r.s.id}:${r.i.id}`,
              },
            ]"
            :tabindex="r.i.description ? 0 : -1"
            :aria-expanded="r.i.description ? r.open : undefined"
            @click="r.i.description && toggle(st.desc, `${r.s.id}:${r.i.id}`)"
            @keydown="
              r.i.description && onKey($event, () => toggle(st.desc, `${r.s.id}:${r.i.id}`))
            "
          >
            <td>
              <span v-if="r.i.description" class="car ic" aria-hidden="true" /><span class="nm">{{
                r.i.name
              }}</span
              ><span
                v-if="r.i.project && r.s.id !== 'pskill'"
                class="tag"
                :style="{ background: KVAR[r.s.id] }"
                >project</span
              >
              <span v-if="r.i.description && r.open" class="dfull"
                >{{ r.i.description
                }}<button
                  type="button"
                  class="dhelp"
                  aria-label="What is this text?"
                  @click.stop
                  @mouseenter="showTip($event, why(r.s, r.i))"
                  @mousemove="showTip($event, why(r.s, r.i))"
                  @mouseleave="hideTip"
                  @focus="tipBeside($event, why(r.s, r.i))"
                  @blur="hideTip"
                >
                  ?
                </button></span
              >
              <span v-else-if="r.i.description" class="desc">{{ r.i.summary }}</span>
            </td>
            <td class="r num">{{ r.i.tokens === 0 ? "0" : short(r.i.tokens) }}</td>
            <td class="c-bar">
              <div class="mini-b" :style="{ '--bw': barWidth(r.i.tokens), '--bc': KVAR[r.s.id] }" />
            </td>
            <td class="r num faint">{{ r.i.tokens === 0 ? "" : share(r.i.tokens, win) }}</td>
            <td class="c-n" />
          </tr>
          <tr v-else-if="r.t === 'more' || r.t === 'fewer'" class="more-row" :class="`l${r.lvl}`">
            <td colspan="5">
              <button
                type="button"
                class="more-b"
                @click="
                  r.t === 'more' ? st.more.add(r.list) : st.more.delete(r.list);
                  st.flash = null;
                "
              >
                <span class="mi" :class="{ up: r.t === 'fewer' }"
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
                <template v-if="r.t === 'more'"
                  >Show {{ r.n }} more<span class="mv num">{{ tok(r.tokens) }}</span></template
                >
                <template v-else>Show less</template>
              </button>
            </td>
          </tr>
          <tr v-else-if="r.t === 'free'">
            <td>
              <span class="car" /><span class="sw free" />{{
                r.tokens === undefined ? "Free for your chat is unknown" : "Free"
              }}
            </td>
            <td class="r num">{{ r.tokens === undefined ? "—" : short(r.tokens) }}</td>
            <td class="c-bar" />
            <td class="r num muted">{{ r.tokens === undefined ? "—" : share(r.tokens, win) }}</td>
            <td class="c-n" />
          </tr>
          <tr v-else>
            <td colspan="5" class="muted empty">Nothing loaded matches “{{ st.q }}”.</td>
          </tr>
        </template>
        <tr v-if="after" aria-hidden="true" :style="{ height: after + 'px' }" />
      </tbody>
    </table>
  </div>
</template>
