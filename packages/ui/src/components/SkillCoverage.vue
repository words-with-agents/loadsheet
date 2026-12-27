<script setup lang="ts">
import { NO_REPOSITORY } from "@loadsheet/core";
import type { Coverage, Sheet, Usage } from "@loadsheet/schema";
import { useResizeObserver } from "@vueuse/core";
import { computed, ref, useTemplateRef, watch } from "vue";
import { coverage, LEVELS, movePrompt, type CoverageSkill } from "../lib/coverage";
import { fmt, harnessName, itemName, lastSegment, plural } from "../lib/report";
import { compareBy, foldList, folds, useSort } from "../lib/table";
import { copied, copy, esc, hideTip, showTip } from "../lib/ui";
import SortHeader from "./SortHeader.vue";
import TableBar from "./TableBar.vue";

/**
  Which projects call which skill: one row per skill, one column per project, a cell shaded by its calls. A skill
  called in one or two repositories still loads in every other project's sessions, so the list under the grid
  says what moving each one into its projects saves, with a prompt to do it. The skills table above it already lists
  the never-called ones.
*/
const props = defineProps<{
  usage: Usage | undefined;
  sheets: readonly Sheet[];
  /** The harness the sunburst above has on view, or null for all of them. */
  harness: string | null;
  /** The report's coverage rows, which say which harnesses record skill calls. */
  readings: readonly Coverage[];
  /** The report left sessions or calls out, so it suggests no moves. */
  partial: boolean;
  /** The usage's days as a phrase: "in the last 30 days", or "from … to …". */
  span: string;
}>();

const ROWS = 12;
const STEP = 40;
const TOP = 5;

type Filter = "called" | "narrow";
/** `n` is the calls, or what a move saves while the narrow ones are on view. */
type Col = "n" | "projects" | "tokens";
const filter = ref<Filter>("called");
const pick = ref<string | null>(null);
const col = ref<string | null>(null);
const limit = ref(ROWS);
const moreMoves = ref(false);

const cov = computed(() =>
  coverage(props.usage, props.sheets, props.harness, props.readings, props.partial),
);
const { sort, by } = useSort<Col>("projects");

watch(
  () => props.harness,
  () => {
    pick.value = null;
    limit.value = ROWS;
    moreMoves.value = false;
  },
);
function setFilter(f: Filter) {
  filter.value = f;
  pick.value = null;
  limit.value = ROWS;
  Object.assign(sort, { key: f === "narrow" ? "n" : "projects", dir: "desc" });
}

const label = (p: string) => (p === NO_REPOSITORY ? p : lastSegment(p));
const np = computed(() => cov.value.projects.length);
/**
  The rotated labels lean right, about 4.5 characters per column at 55°: the header grows to fit the longest, and the
  last column takes the room the furthest-reaching one needs past it, so none hides under the Calls column.
*/
const labels = computed(() => {
  const len = cov.value.projects.map((p) => label(p.id).length);
  return {
    "--lh": Math.max(0, ...len),
    "--lw": Math.max(0, ...len.map((n, i) => n - 4.5 * (len.length - 1 - i))),
  };
});
const value = (row: CoverageSkill, col: Col) =>
  col === "n"
    ? filter.value === "narrow"
      ? row.saves
      : row.calls
    : col === "projects"
      ? row.projects.length
      : (row.tokens ?? 0);
const rows = computed(() =>
  (filter.value === "narrow" ? cov.value.narrow : cov.value.called)
    .slice()
    .sort(compareBy((row) => value(row, sort.key), sort.dir)),
);
/** Each number column's bars scale to its largest row. */
const maxima = computed(() => {
  const max = { n: 0, projects: 0, tokens: 0 };
  for (const row of rows.value) {
    max.n = Math.max(max.n, value(row, "n"));
    max.projects = Math.max(max.projects, row.projects.length);
    max.tokens = Math.max(max.tokens, row.tokens ?? 0);
  }
  return max;
});
/** Whether the grid folds after ROWS rows, or the move list after TOP; one more row is shown rather than folded. */
const foldGrid = (n: number) => folds(n, ROWS);
const foldMoves = (n: number) => folds(n, TOP);
const rowCells = computed(() => {
  const { projects, level } = cov.value;
  const build = (row: CoverageSkill) => {
    const calls = new Map(row.projects);
    return projects.map(({ id }) => {
      const n = calls.get(id);
      return {
        id,
        level: n === undefined ? undefined : `l${level(n)}`,
        sr: `${id}: ${plural(n ?? 0, "call")}`,
      };
    });
  };
  const cache = new WeakMap<CoverageSkill, ReturnType<typeof build>>();
  return (row: CoverageSkill) => {
    let cells = cache.get(row);
    if (!cells) {
      cells = build(row);
      cache.set(row, cells);
    }
    return cells;
  };
});
const rowsShown = computed(() => {
  const shown = foldGrid(rows.value.length) ? rows.value.slice(0, limit.value) : rows.value;
  return shown.map((row) => ({ row, cells: rowCells.value(row) }));
});
const remaining = computed(() => rows.value.length - rowsShown.value.length);

const picked = computed(() => rows.value.find((r) => r.s === pick.value));
const column = computed(() => cov.value.projects.find((p) => p.id === col.value));
const narrowSaves = computed(() => cov.value.narrow.reduce((n, s) => n + s.saves, 0));

const dimCol = (p: string) => !!col.value && col.value !== p;

// The veils scroll with the table. When a row is picked, the others are already dim.
const grid = useTemplateRef<HTMLTableElement>("grid");
const pickedIndex = computed(() => rowsShown.value.findIndex(({ row }) => row.s === pick.value));
const leftVeil = useTemplateRef<HTMLElement>("leftVeil");
const rightVeil = useTemplateRef<HTMLElement>("rightVeil");
function positionVeils() {
  const table = grid.value;
  const left = leftVeil.value;
  const right = rightVeil.value;
  if (!table || !left || !right || !column.value) return;
  const body = table.tBodies[0]!;
  const row = body.children[0]!;
  const wrapper = table.parentElement!;
  const bounds = wrapper.getBoundingClientRect();
  const origin = bounds.left - wrapper.scrollLeft;
  const first = row.children[1]!.getBoundingClientRect();
  const index = cov.value.projects.indexOf(column.value) + 1;
  const active = row.children[index]!.firstElementChild!.getBoundingClientRect();
  const last = row.children[np.value]!.firstElementChild!.getBoundingClientRect();
  const selected = body.children[pickedIndex.value]?.getBoundingClientRect();
  const top = selected?.top ?? first.top;
  const bottom =
    selected?.bottom ?? body.children[rowsShown.value.length - 1]!.getBoundingClientRect().bottom;
  // Read geometry together, then move just the two overlays without rendering the grid again.
  const place = (el: HTMLElement, start: number, end: number) => {
    el.style.left = `${start - origin}px`;
    el.style.top = `${top - bounds.top}px`;
    el.style.width = `${end - start}px`;
    el.style.height = `${bottom - top}px`;
  };
  place(left, first.left, active.left);
  place(right, active.right, last.right);
}
watch([column, rowsShown, pick, grid], positionVeils, { flush: "post" });
useResizeObserver(grid, positionVeils);

function onCell(e: MouseEvent) {
  const cell = e.target instanceof Element && e.target.closest<HTMLElement>("td.cv-x");
  if (!cell) return hideTip();
  const skill = cell.parentElement!.dataset.skill!;
  const p = cell.dataset.project!;
  const c = cov.value.cell(skill, p);
  const head = `<span class="mono">${esc(itemName(skill))}</span> in <span class="mono">${esc(p)}</span><br>`;
  if (!c) return showTip(e, `${head}<span class="muted">not called here</span>`);
  const by =
    c.by.size > 1
      ? ` · ${[...c.by]
          .sort((a, b) => b[1] - a[1])
          .map(([h, n]) => `${esc(harnessName(h))} ${fmt(n)}`)
          .join(" · ")}`
      : "";
  showTip(e, `${head}<b class="num">${plural(c.n, "call")}</b>${by}`);
}

const moves = computed(() => foldList(cov.value.narrow, TOP, moreMoves.value));
const promptKey = (s: string) => `cov:${s}`;
const copyPrompt = (row: CoverageSkill) =>
  copy(movePrompt(row, props.span, harnessName), "Prompt copied", promptKey(row.s));

const chev = "M2.5 4.5 6 8l3.5-3.5";
</script>

<template>
  <section v-if="cov.called.length" class="cv">
    <h2>Skills by project</h2>
    <p class="cv-sub">
      A skill that only one or two projects call can live in those projects and stop loading
      everywhere else.
    </p>
    <div class="cv-ctl">
      <div class="fchips" role="group" aria-label="Skills">
        <button
          type="button"
          class="fchip"
          :aria-pressed="filter === 'called'"
          @click="setFilter('called')"
        >
          Called<b class="num">{{ fmt(cov.called.length) }}</b>
        </button>
        <button
          type="button"
          class="fchip"
          :aria-pressed="filter === 'narrow'"
          @click="setFilter('narrow')"
        >
          In 1–2 projects<b class="num">{{ fmt(cov.narrow.length) }}</b>
        </button>
      </div>
    </div>

    <p class="cv-read" role="status">
      <template v-if="picked && column">
        <span class="mono">{{ itemName(picked.s) }}</span> in
        <span class="mono">{{ column.id }}</span> ·
        <b class="num">{{ plural(cov.cell(picked.s, column.id)?.n ?? 0, "call") }}</b>
      </template>
      <template v-else-if="picked">
        <span class="mono">{{ itemName(picked.s) }}</span> · called in
        <b>{{ picked.projects.length }}</b> of {{ np }} projects ·
        <b class="num">{{ plural(picked.calls, "call") }}</b>
        <template v-if="picked.tokens !== undefined">
          · <span class="num">{{ fmt(picked.tokens) }}</span> tokens a session</template
        >
        <span v-if="picked.narrow" class="go">
          · moving it into {{ picked.reach.length === 1 ? "that project" : "those two" }} saves
          {{ fmt(picked.saves) }} tokens</span
        >
      </template>
      <template v-else-if="column">
        <span class="mono">{{ column.id }}</span> called <b>{{ column.skills }}</b> of
        {{ cov.called.length }} skills · <b class="num">{{ plural(column.calls, "call") }}</b> in
        <span class="num">{{ plural(column.sessions, "session") }}</span>
      </template>
      <template v-else-if="filter === 'narrow'">
        <b>{{ cov.narrow.length }}</b> skills load in every project but are called in one or two ·
        moving them saves <b class="num">{{ fmt(narrowSaves) }}</b> tokens {{ span }}
      </template>
    </p>

    <div class="cv-gw">
      <table ref="grid" class="ctable cv-g" :style="labels">
        <thead>
          <tr>
            <th class="cv-hn">Skill</th>
            <th
              v-for="(p, i) in cov.projects"
              :key="p.id"
              class="cv-hd"
              :class="{ 'cv-end': i === np - 1 }"
            >
              <button
                type="button"
                :class="{ dim: dimCol(p.id) }"
                :aria-pressed="col === p.id"
                :aria-label="p.id"
                @click="col = col === p.id ? null : p.id"
              >
                {{ label(p.id) }}
              </button>
            </th>
            <SortHeader class="cv-hn cv-k3" col="n" :sort="sort" right @sort="by('n')">{{
              filter === "narrow" ? "Saves" : "Calls"
            }}</SortHeader>
            <SortHeader class="cv-hn cv-k2" col="projects" :sort="sort" right @sort="by('projects')"
              >Projects</SortHeader
            >
            <SortHeader class="cv-hn cv-k1" col="tokens" :sort="sort" right @sort="by('tokens')"
              >Tokens</SortHeader
            >
          </tr>
        </thead>
        <tbody
          :class="{ 'cv-has-pick': !!pick }"
          @mouseover="onCell"
          @mousemove="onCell"
          @mouseleave="hideTip"
        >
          <tr
            v-for="{ row, cells } in rowsShown"
            :key="row.s"
            v-memo="[row, cells, pick === row.s, pick === row.s ? col : null, maxima, filter]"
            :class="{ 'cv-picked': pick === row.s }"
            :data-skill="row.s"
          >
            <th scope="row" class="cv-nm">
              <button
                type="button"
                :aria-pressed="pick === row.s"
                @click="pick = pick === row.s ? null : row.s"
              >
                {{ itemName(row.s) }}
              </button>
            </th>
            <td v-for="p in cells" :key="p.id" class="cv-x" :data-project="p.id" :aria-label="p.sr">
              <i :class="[p.level, { sel: pick === row.s && col === p.id }]" />
            </td>
            <td class="r cv-v cv-k3" :class="{ go: filter === 'narrow' }">
              <TableBar :value="value(row, 'n')" :max="maxima.n" :label="fmt(value(row, 'n'))" />
            </td>
            <td class="r cv-v cv-k2">
              <TableBar
                :value="row.projects.length"
                :max="maxima.projects"
                :label="fmt(row.projects.length)"
              />
            </td>
            <td class="r cv-v cv-k1">
              <TableBar
                :value="row.tokens ?? 0"
                :max="maxima.tokens"
                :label="row.tokens === undefined ? '—' : fmt(row.tokens)"
              />
            </td>
          </tr>
          <tr v-if="foldGrid(rows.length)" class="more-row">
            <td :colspan="np + 4">
              <button
                type="button"
                class="more-b"
                :aria-expanded="limit > ROWS"
                @click="limit = remaining ? limit + STEP : ROWS"
              >
                <span class="mi" :class="{ up: !remaining }"
                  ><svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                    <path
                      :d="chev"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="1.5"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                    /></svg
                ></span>
                <template v-if="remaining"
                  >Show {{ Math.min(STEP, remaining) }} more<template v-if="remaining > STEP">
                    of {{ remaining }}</template
                  ></template
                >
                <template v-else>Show less</template>
              </button>
            </td>
          </tr>
        </tbody>
      </table>
      <template v-if="column && rowsShown.length && (!pick || pickedIndex >= 0)">
        <span ref="leftVeil" aria-hidden="true" class="cv-veil" />
        <span ref="rightVeil" aria-hidden="true" class="cv-veil" />
      </template>
    </div>
    <div class="cv-scale" aria-hidden="true">
      fewer calls
      <i v-for="m in LEVELS" :key="m" :class="`l${m}`" />
      more
    </div>

    <template v-if="cov.narrow.length">
      <p class="cv-read cv-mh">
        <b>Move {{ plural(cov.narrow.length, "skill") }} into their projects</b> · saves
        <b class="num">{{ fmt(narrowSaves) }}</b> tokens {{ span }}
      </p>
      <div class="ccard">
        <table class="ctable cvt">
          <thead>
            <tr>
              <th>Skill</th>
              <th>Called in</th>
              <th class="r hide">Calls</th>
              <th class="r">Saves</th>
              <th><span class="sr">Prompt</span></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in moves" :key="row.s">
              <td class="mono">{{ itemName(row.s) }}</td>
              <td>
                <span v-for="[p, n] in row.reach" :key="p" class="cv-pch mono"
                  >{{ label(p) }}<span class="num muted">{{ fmt(n) }}</span></span
                >
              </td>
              <td class="r num hide">{{ fmt(row.reach.reduce((a, [, n]) => a + n, 0)) }}</td>
              <td class="r num go">{{ fmt(row.saves) }}</td>
              <td class="r">
                <button
                  type="button"
                  data-slot="button"
                  data-size="sm"
                  :class="{ ok: copied.key === promptKey(row.s) }"
                  @click="copyPrompt(row)"
                >
                  <template v-if="copied.key === promptKey(row.s)">Copied</template
                  ><span v-else>Copy<span class="cv-pw"> prompt</span></span>
                </button>
              </td>
            </tr>
            <tr v-if="foldMoves(cov.narrow.length)" class="more-row">
              <td colspan="5">
                <button
                  type="button"
                  class="more-b"
                  :aria-expanded="moreMoves"
                  @click="moreMoves = !moreMoves"
                >
                  <span class="mi" :class="{ up: moreMoves }"
                    ><svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                      <path
                        :d="chev"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.5"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                      /></svg
                  ></span>
                  <template v-if="moreMoves">Show less</template>
                  <template v-else
                    >Show {{ cov.narrow.length - TOP }} more<span class="mv num"
                      >{{
                        fmt(cov.narrow.slice(TOP).reduce((n, x) => n + x.saves, 0))
                      }}
                      tokens</span
                    ></template
                  >
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
  </section>
</template>
