<script setup lang="ts">
import { estimateTokens } from "@loadsheet/core";
import { useEventListener } from "@vueuse/core";
import { computed, onMounted, reactive, shallowRef, toRef, useTemplateRef, watch } from "vue";
import SkillFiles from "../components/SkillFiles.vue";
import SortHeader from "../components/SortHeader.vue";
import StateBox from "../components/StateBox.vue";
import TableBar from "../components/TableBar.vue";
import { groupName, groupOf } from "../lib/context";
import { type MainsState, folderSource, useOpenFolder, useSkillMains } from "../lib/folders";
import { useHarness } from "../lib/harness";
import { type Line, day, fmt, harnessName, isDead, K, plural, uses } from "../lib/report";
import { FRONT_MATTER } from "../lib/skills";
import { useLoadsheet } from "../lib/state";
import { compareBy, dropGoneFilter, useSort } from "../lib/table";
import "../styles/skills.css";

/**
  Every skill of the current harness in the skill pack table: search, filter by source and use, sort by a column. A
  row opens in place to the skill's folder, which `loadsheet --ui` reads from disk; a built or shared report lists the
  skills alone.
*/
const h = useHarness();
const { report } = useLoadsheet();

// Asked for in the browser only: a prerendered page has no server to ask.
const mains = shallowRef<MainsState>({ state: "loading" });
onMounted(() => watch(useSkillMains(), (s) => (mains.value = s), { immediate: true }));

/** Whether the report can tell a skill nobody called from one it can't see calls of. */
const measured = computed(() =>
  report.value.coverage.some(
    (c) =>
      c.harness === h.current.value &&
      c.installed &&
      c.signals.modelUse !== "none" &&
      c.signals.userUse !== "none",
  ),
);

interface Row {
  line: Line;
  name: string;
  description: string;
  nameLo: string;
  descLo: string;
  group: string;
  uses: number;
  /** Loaded in sessions the report can read calls of, and called in none. */
  never: boolean;
  last?: string;
  lastMs: number;
  tokens: number;
  runs: number;
}
const rows = computed<Row[]>(() =>
  (h.sheet.value?.lines ?? [])
    .filter((l) => l.ref.kind === "skill" && l.scope)
    .map((l) => ({
      line: l,
      name: l.ref.name,
      description: l.description ?? "",
      nameLo: l.ref.name.toLowerCase(),
      descLo: l.description?.toLowerCase() ?? "",
      group: groupOf(l),
      uses: uses(l),
      never: measured.value && isDead(l),
      last: l.use.lastUsed,
      lastMs: l.use.lastUsed ? Date.parse(l.use.lastUsed) : 0,
      tokens: l.tokens.value,
      runs: estimateTokens(l.chars.listed + l.chars.body),
    })),
);
const days = computed(() => {
  const [from, to] = report.value.window;
  return Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;
});
const used = computed(() => rows.value.filter((r) => r.uses).length);
const never = computed(() => rows.value.filter((r) => r.never).length);
/**
  Whether the use columns and chips say anything: some skill has recorded calls, or the report reads every kind of call
  and some skill had none. A recorded call shows under partial coverage; only "never" needs both.
*/
const counted = computed(() => used.value > 0 || never.value > 0);

const bodies = computed(() => {
  const byPath = new Map<string, string>();
  if (mains.value.state === "ok")
    for (const [path, text] of Object.entries(mains.value.mains))
      byPath.set(path, text.replace(FRONT_MATTER, "").toLowerCase());
  return byPath;
});

type Col = "uses" | "last" | "tokens" | "runs";
const { sort, by } = useSort<Col>(counted.value ? "uses" : "tokens");
const st = reactive<{
  q: string;
  src: string;
  use: "all" | "used" | "never";
  open: string;
  show: number;
}>({
  q: "",
  src: "all",
  use: "all",
  open: "",
  show: 40,
});

// A harness with no counted use has no use columns to sort by and no use chips to filter with.
watch(counted, (on) => {
  if (!on && (sort.key === "uses" || sort.key === "last"))
    Object.assign(sort, { key: "tokens", dir: "desc" });
});
dropGoneFilter(toRef(st, "use"), () => ({ used: used.value, never: never.value }));

/** The open row's folder, asked for each time a row opens; none when no server sends files. */
const openRow = computed(() => rows.value.find((r) => r.name === st.open));
const folder = useOpenFolder(
  computed(() => openRow.value?.line.path),
  computed(() => mains.value.state === "ok"),
);
const source = computed(() => {
  const path = openRow.value?.line.path;
  return folder.value?.state === "ok" && openRow.value && path
    ? folderSource(path, folder.value.folder, openRow.value)
    : undefined;
});

const sources = computed(() => {
  const n = new Map<string, number>();
  for (const r of rows.value) n.set(r.group, (n.get(r.group) ?? 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1]).map(([id, count]) => ({ id, count }));
});

const VALUE: Record<Col, (r: Row) => number> = {
  uses: (r) => r.uses,
  last: (r) => r.lastMs,
  tokens: (r) => r.tokens,
  runs: (r) => r.runs,
};
const nameCollator = new Intl.Collator();
/** Rows that match the search, best match first: a name, then a description, then SKILL.md. */
const found = computed(() => {
  const q = st.q.trim().toLowerCase();
  const byCol = compareBy(VALUE[sort.key], sort.dir);
  const compare = (a: Row, b: Row) => byCol(a, b) || nameCollator.compare(a.name, b.name);
  const rank = (r: Row) => {
    const n = r.nameLo;
    if (n.includes(q)) return n.startsWith(q) || n.includes(`:${q}`) ? 4 : 3;
    if (r.descLo.includes(q)) return 2;
    return r.line.path && bodies.value.get(r.line.path)?.includes(q) ? 1 : 0;
  };
  const ranked = q
    ? rows.value.map((r) => ({ r, k: rank(r) })).filter((x) => x.k)
    : rows.value.map((r) => ({ r, k: 0 }));
  return ranked.sort((a, b) => b.k - a.k || compare(a.r, b.r)).map((x) => x.r);
});
const visible = computed(() =>
  found.value.filter(
    (r) =>
      (st.src === "all" || r.group === st.src) &&
      (st.use === "all" || (st.use === "used" ? r.uses > 0 : r.never)),
  ),
);
const shown = computed(() => {
  const q = st.q.trim();
  const needle = q.toLowerCase();
  return visible.value.slice(0, st.show).map((r) => {
    const at = needle ? r.descLo.indexOf(needle) : -1;
    if (at < 0) return { r, before: r.description, match: "", after: "" };
    return {
      r,
      before: r.description.slice(0, at),
      match: r.description.slice(at, at + q.length),
      after: r.description.slice(at + q.length),
    };
  });
});

/** A bar's full track is the largest value of its column among the rows the filters leave. */
const maxima = computed(() => {
  const max = { uses: 0, tokens: 0, runs: 0 };
  for (const r of visible.value) {
    max.uses = Math.max(max.uses, r.uses);
    max.tokens = Math.max(max.tokens, r.tokens);
    max.runs = Math.max(max.runs, r.runs);
  }
  return max;
});

function toggle(r: Row, e: MouseEvent) {
  // Selecting a description's text is not a click.
  const at = e.target as HTMLElement; // a click lands on an element
  if (at.closest(".sk-what") && getSelection()?.toString()) return;
  st.open = st.open === r.name ? "" : r.name;
}
/** Escape empties the search first; only an empty one lets the key go on. */
function onEscape(e: KeyboardEvent) {
  if (!st.q) return;
  e.stopPropagation();
  st.q = "";
}
function clearSearch() {
  st.q = "";
  search.value?.focus();
}
function showAll() {
  st.src = "all";
  st.use = "all";
}

const search = useTemplateRef<HTMLInputElement>("search");
const slash = (e: KeyboardEvent) => {
  const at = e.target as HTMLElement; // keydown fires on the focused element
  if (e.key !== "/" || /^(INPUT|TEXTAREA|SELECT)$/.test(at.tagName)) return;
  e.preventDefault();
  search.value?.focus();
};
useEventListener("keydown", slash);
</script>

<template>
  <main class="pg-body narrow sk">
    <StateBox v-if="!rows.length" title="No skills here">
      {{ harnessName(h.current.value) }} lists no skills on the machines loadsheet read.
    </StateBox>
    <template v-else>
      <div class="ph">
        <div>
          <h1 class="px">
            {{ plural(rows.length, "skill") }} in {{ harnessName(h.current.value)
            }}<template v-if="never">, {{ fmt(never) }} never used in {{ days }} days</template>
          </h1>
          <p v-if="mains.state === 'none'" class="sub">
            Run <code>npx loadsheet --ui</code> to read each skill’s files here.
          </p>
        </div>
      </div>
      <div class="sk-tools sk-tools-l">
        <input
          ref="search"
          v-model="st.q"
          class="inp search"
          type="search"
          placeholder="Search skills"
          aria-label="Search skills"
          autocomplete="off"
          spellcheck="false"
          @input="st.show = 40"
          @keydown.esc="onEscape"
        />
        <div v-if="sources.length > 1" class="fchips" role="group" aria-label="Source">
          <button
            class="fchip"
            type="button"
            :aria-pressed="st.src === 'all'"
            @click="st.src = 'all'"
          >
            All <b>{{ fmt(rows.length) }}</b>
          </button>
          <button
            v-for="s in sources"
            :key="s.id"
            class="fchip"
            type="button"
            :aria-pressed="st.src === s.id"
            @click="st.src = st.src === s.id ? 'all' : s.id"
          >
            {{ groupName(s.id) }} <b>{{ fmt(s.count) }}</b>
          </button>
        </div>
        <div v-if="counted" class="fchips" role="group" :aria-label="`Use in ${days} days`">
          <button
            v-if="used"
            class="fchip"
            type="button"
            :aria-pressed="st.use === 'used'"
            @click="st.use = st.use === 'used' ? 'all' : 'used'"
          >
            Used <b>{{ fmt(used) }}</b>
          </button>
          <button
            v-if="never"
            class="fchip"
            type="button"
            :aria-pressed="st.use === 'never'"
            @click="st.use = st.use === 'never' ? 'all' : 'never'"
          >
            Never used <b>{{ fmt(never) }}</b>
          </button>
        </div>
      </div>

      <StateBox v-if="!found.length" :title="`No skill mentions “${st.q.trim()}”`">
        Search looks through each skill’s name{{
          mains.state === "ok" ? ", description and SKILL.md" : " and description"
        }}.
        <template #actions>
          <button type="button" data-slot="button" data-size="sm" @click="clearSearch">
            Clear search
          </button>
        </template>
      </StateBox>
      <StateBox v-else-if="!visible.length" title="Your filters hide every skill">
        Turn a filter off, or show them all.
        <template #actions>
          <button type="button" data-slot="button" data-size="sm" @click="showAll">
            Show all skills
          </button>
        </template>
      </StateBox>
      <div v-else class="sk-table-wrap" role="region" aria-label="Sortable skills" tabindex="0">
        <table class="sk-t sk-mine">
          <thead>
            <tr>
              <th>Skill</th>
              <th class="sk-wide">Source</th>
              <template v-if="counted">
                <SortHeader col="uses" :sort="sort" right @sort="by('uses')">Uses</SortHeader>
                <SortHeader col="last" :sort="sort" right class="sk-wide" @sort="by('last')"
                  >Last used</SortHeader
                >
              </template>
              <SortHeader col="tokens" :sort="sort" right @sort="by('tokens')"
                >Tokens every session</SortHeader
              >
              <SortHeader col="runs" :sort="sort" right class="sk-wide" @sort="by('runs')"
                >Tokens when it runs</SortHeader
              >
            </tr>
          </thead>
          <tbody>
            <template v-for="{ r, before, match, after } in shown" :key="r.line.path ?? r.name">
              <tr :aria-expanded="st.open === r.name" @click="toggle(r, $event)">
                <td class="sk-nm">
                  <button
                    type="button"
                    class="mono"
                    :aria-expanded="st.open === r.name"
                    :aria-controls="`sk-open-${r.name}`"
                  >
                    {{ r.name }}
                  </button>
                  <span v-if="!r.tokens" class="chip">not loaded</span>
                  <span v-if="r.description" class="sk-what"
                    >{{ before }}<span v-if="match" class="sk-hit">{{ match }}</span
                    >{{ after }}</span
                  >
                </td>
                <td class="muted sk-wide">{{ groupName(r.group) }}</td>
                <template v-if="counted">
                  <td class="num r">
                    <TableBar
                      v-if="r.uses"
                      :value="r.uses"
                      :max="maxima.uses"
                      :label="fmt(r.uses)"
                    />
                    <span v-else-if="r.never" class="chip no">never</span>
                    <span v-else class="muted">–</span>
                  </td>
                  <td class="num r muted sk-wide">{{ r.last ? day(r.last) : "–" }}</td>
                </template>
                <td class="num r">
                  <TableBar :value="r.tokens" :max="maxima.tokens" :label="fmt(r.tokens)" />
                </td>
                <td class="num r sk-wide">
                  <TableBar :value="r.runs" :max="maxima.runs" :label="`≈${K(r.runs)}`" />
                </td>
              </tr>
              <tr v-if="st.open === r.name" :id="`sk-open-${r.name}`" class="sk-open">
                <td :colspan="counted ? 6 : 4">
                  <SkillFiles v-if="source" :source="source" />
                  <p v-else-if="mains.state === 'none'" class="sk-empty muted">
                    Run <code>npx loadsheet --ui</code> to read this skill’s files here.
                  </p>
                  <p v-else-if="folder?.state === 'gone'" class="sk-empty muted">
                    This skill’s folder isn’t on this machine.
                  </p>
                  <p v-else class="sk-empty muted">Reading the folder…</p>
                </td>
              </tr>
            </template>
            <tr v-if="visible.length > shown.length" class="sk-more">
              <td :colspan="counted ? 6 : 4">
                <button type="button" class="more-b" @click="st.show += 80">
                  Show {{ Math.min(80, visible.length - shown.length) }} more<template
                    v-if="visible.length - shown.length > 80"
                  >
                    of {{ visible.length - shown.length }}</template
                  >
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
  </main>
</template>
