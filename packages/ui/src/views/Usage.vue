<script setup lang="ts">
import {
  NO_REPOSITORY,
  REPORT_THREADS,
  pullRange,
  pullTotals,
  threadName,
  threadTotals,
  unreadUsageStores,
  usageRange,
  usageTokens,
  usageTotals,
  type PullRow,
  type UsageRow,
} from "@loadsheet/core";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/vue/tabs";
import { computed, reactive, ref, useId, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import CopyButton from "../components/CopyButton.vue";
import PullScatter from "../components/PullScatter.vue";
import SkillCoverage from "../components/SkillCoverage.vue";
import SkillSunburst from "../components/SkillSunburst.vue";
import SortHeader from "../components/SortHeader.vue";
import StateBox from "../components/StateBox.vue";
import TableArrow from "../components/TableArrow.vue";
import TableBar from "../components/TableBar.vue";
import TableHeat from "../components/TableHeat.vue";
import TableSpark from "../components/TableSpark.vue";
import TableSplit from "../components/TableSplit.vue";
import { partialBy } from "../lib/coverage";
import { fmt, harnessName, plural } from "../lib/report";
import { useLoadsheet } from "../lib/state";
import { LOW_SAMPLE, compareBy, useSort } from "../lib/table";
import { esc, hideTip, onKey, showTip, tipBeside } from "../lib/ui";
import { SPARK_DAYS, usageDaily, usageRows } from "../lib/usage";

/**
  Usage over the days the report holds, as `loadsheet usage` counts it, one question per tab: Projects (sessions,
  compactions and tokens by org, opening onto each project, every harness summed last), Threads (the heaviest
  threads by title), Skill calls (the sunburst, the skills it holds, and which projects call each skill) and Pull
  requests (what each model's pull requests became). `?tab=` holds the tab; a tab shows only when it has rows, so a
  report holding only pull requests (opened inside `--days` from threads whose usage fell before it) shows only
  theirs. A shared report carries no usage.
*/
const { report, shared } = useLoadsheet();
const route = useRoute();
const router = useRouter();
const totals = computed(() => usageTotals(report.value.usage));
const unread = computed(() => unreadUsageStores(report.value));
const counted = computed(
  () => !!(totals.value.all.sessions || totals.value.all.tokens || totals.value.subagentSessions),
);
const threads = computed(() => threadTotals(report.value.usage));
const skillCalls = computed(
  () => report.value.usage?.skills?.reduce((n, cell) => n + cell.calls, 0) ?? 0,
);
const pulls = computed(() => pullTotals(report.value.usage));

const tabs = computed(() =>
  [
    { id: "projects", label: "Projects", has: counted.value },
    {
      id: "threads",
      label: "Threads",
      has: counted.value && (report.value.usage?.threads?.length ?? 0) > 0,
    },
    {
      id: "skills",
      label: "Skill calls",
      has: counted.value && (report.value.usage?.skills?.some((cell) => cell.calls > 0) ?? false),
    },
    {
      id: "pulls",
      label: "Pull requests",
      has: report.value.usage?.pulls?.some((cell) => cell.pulls > 0) ?? false,
    },
  ].filter((t) => t.has),
);
/** One tab is no tab list: Projects renders on its own, with no tabpanel naming a tab that isn't there. */
const multi = computed(() => tabs.value.length > 1);
const tab = computed({
  get: () => tabs.value.find((t) => t.id === route.query.tab)?.id ?? tabs.value[0]?.id,
  set: (id: string) =>
    void router.replace({
      query: { ...route.query, tab: id === tabs.value[0]?.id ? undefined : id },
      hash: route.hash,
    }),
});
// Clear the outgoing panel before Tabs marks it inert and checks its descendants for animations.
const selectedTab = ref(tab.value);
watch(
  tab,
  (id) => {
    selectedTab.value = id;
  },
  { flush: "post" },
);
const tabsRoot = computed(() =>
  multi.value
    ? { value: selectedTab.value, "onUpdate:value": (id: string) => (tab.value = id) }
    : {},
);
/** A tab's panel: a tabpanel among several, else a plain block for the one tab there is. */
const panel = computed(() => (multi.value ? TabsPanel : "div"));
const panelOf = (id: string) => (multi.value ? { value: id } : {});
const has = (id: string) => tabs.value.some((t) => t.id === id);

const where = computed(() => {
  const r = report.value;
  const read = r.machines.filter((m) => m.reachable).length;
  const machines =
    read === r.machines.length
      ? plural(read, "machine")
      : `${fmt(read)} of ${plural(r.machines.length, "machine")}`;
  return r.machines.length > 1 ? `on ${machines}` : "on this machine";
});
const threadTokens = computed(() => threads.value.reduce((n, t) => n + t.tokens, 0));
const head = computed(() => {
  const range = `${usageRange(report.value.usage)}, ${where.value}`;
  if (tab.value === "threads")
    return {
      title: `${threads.value.length >= REPORT_THREADS ? `${fmt(threads.value.length)} heaviest threads` : plural(threads.value.length, "thread")}, ${usageTokens(threadTokens.value)} tokens`,
      sub: `By thread, ${range}.`,
    };
  if (tab.value === "skills")
    return {
      title: plural(skillCalls.value, "skill call"),
      sub: `By harness, project and skill, ${range}.`,
    };
  if (tab.value === "pulls" && pulls.value) {
    const all = pulls.value.all;
    // The days they were opened on, which needn't be the days the sessions ran.
    return {
      title: `${plural(all.pulls, "pull request")}, ${percentOf(all.merged, all.pulls)}% merged`,
      sub: `By the model of the agent that opened them, ${pullRange(report.value.usage)}, ${where.value}.`,
    };
  }
  return {
    title: `${plural(totals.value.all.sessions, "session")}, ${usageTokens(totals.value.all.tokens)} tokens`,
    sub: `By org and project, ${range}.`,
  };
});

/** The Skill calls tab's harness, set by the sunburst's chips and followed by the grid under it. */
const harness = ref<string | null>(null);
/** The usage's days as a phrase for the move prompts: "in the last 30 days", or "from … to …". */
const span = computed(() => {
  const days = report.value.config.usageWindow;
  if (days !== undefined) return `in the last ${plural(days, "day")}`;
  const range = usageRange(report.value.usage);
  return range?.startsWith("on ") ? range : range ? `from ${range}` : "";
});

/** The days `loadsheet usage --days` bounded the usage to; empty when it holds every day. */
const bound = computed(() => {
  const days = report.value.config.usageWindow;
  return days === undefined ? "" : ` in the last ${plural(days, "day")}`;
});

// Projects.
/** Percent of a row's sessions that compacted, whole, as the table writes it. */
const rate = (row: UsageRow) =>
  row.sessions ? Math.round((row.compacted / row.sessions) * 100) : 0;
type ProjectCol = "sessions" | "compacted" | "tokens";
const { sort, by } = useSort<ProjectCol>("tokens");
const value = (row: UsageRow) => (sort.key === "compacted" ? rate(row) : row[sort.key]);
const open = reactive(new Set<string>());
const more = reactive(new Set<string>());
const rows = computed(() =>
  usageRows(totals.value, open, more, (a, b) => compareBy(value, sort.dir)(a, b)),
);
const daily = computed(() => usageDaily(report.value.usage));

function toggle(key: string) {
  if (open.has(key)) open.delete(key);
  else open.add(key);
}

// Threads.
/** Threads the table lists before "Show more", and how many more each press shows until "Show less". */
const THREADS_TOP = 5;
const THREADS_STEP = 25;
const threadsShown = ref(THREADS_TOP);
const threadRows = computed(() => threads.value.slice(0, threadsShown.value));
const threadsRest = computed(() => {
  const rest = threads.value.slice(threadsShown.value);
  return {
    n: Math.min(rest.length, THREADS_STEP),
    tokens: rest.reduce((n, each) => n + each.tokens, 0),
  };
});

// Pull requests.
/** `part` as a whole percent of `whole`. */
function percentOf(part: number, whole: number) {
  return whole ? Math.round((part / whole) * 100) : 0;
}
/**
  A model's rates; undefined where it has nothing to read one from: no merged pull request for the time to merge,
  none GitHub answered for (`loadsheet usage --github`) for follow-ups and one-shot.
*/
const pullRates = (row: PullRow) => ({
  inDay: row.merged ? percentOf(row.mergedIn1d, row.merged) : undefined,
  toMerge: row.merged ? row.mergeSeconds / row.merged / 3600 : undefined,
  followUps: row.checked ? row.commitsAfterOpen / row.checked : undefined,
  oneShot: row.checkedMerged ? percentOf(row.oneShot, row.checkedMerged) : undefined,
});
type Rate = keyof ReturnType<typeof pullRates>;
type PullCol = "pulls" | "merged" | Rate;
/** What each rate is read from: merged pull requests for speed, the ones GitHub was asked about for rework. */
const RATE_OF: Record<Rate, (row: PullRow) => number> = {
  inDay: (row) => row.merged,
  toMerge: (row) => row.merged,
  followUps: (row) => row.checked,
  oneShot: (row) => row.checkedMerged,
};
/** Whether a row's rate rests on too few pull requests to read; its counts stay as they are. */
const rateLow = (row: PullRow, key: Rate) => RATE_OF[key](row) < LOW_SAMPLE;
/** The mean time from opening to merging, in minutes, hours or days. */
const hoursLabel = (hours: number | undefined) => {
  if (hours === undefined) return "–";
  if (hours < 1.5) return `${Math.round(hours * 60)} min`;
  return hours < 36 ? `${hours.toFixed(1)} h` : `${(hours / 24).toFixed(1)} d`;
};
const RATES: Record<Rate, { better: "higher" | "lower"; digits: number; unit: string }> = {
  inDay: { better: "higher", digits: 0, unit: "pt" },
  toMerge: { better: "lower", digits: 1, unit: "h" },
  followUps: { better: "lower", digits: 1, unit: "" },
  oneShot: { better: "higher", digits: 0, unit: "pt" },
};
const rateLabel = (key: Rate, value: number | undefined) =>
  value === undefined
    ? "–"
    : key === "toMerge"
      ? hoursLabel(value)
      : key === "followUps"
        ? value.toFixed(1)
        : `${value}%`;
const PULLS_TOP = 20;
const PULLS_STEP = 40;
const pullsShown = ref(PULLS_TOP);
const pullSort = useSort<PullCol>("pulls");
const pullEntries = computed(() =>
  (pulls.value?.models ?? []).map((row) => ({ row, rates: pullRates(row) })),
);
const pullValue = ({ row, rates }: (typeof pullEntries.value)[number]) => {
  const key = pullSort.sort.key;
  if (key === "pulls" || key === "merged") return row[key];
  // A model with nothing to read the rate from sorts last whichever way.
  return rates[key] ?? (pullSort.sort.dir === "desc" ? -Infinity : Infinity);
};
const models = computed(() => [...pullEntries.value].sort(compareBy(pullValue, pullSort.sort.dir)));
const pullsNext = computed(() =>
  Math.min(PULLS_STEP, Math.max(0, models.value.length - pullsShown.value)),
);
const pullMax = computed(() =>
  pullEntries.value.reduce((max, { row }) => Math.max(max, row.pulls), 0),
);
const pullAll = computed(() => (pulls.value ? pullRates(pulls.value.all) : undefined));
// SAFETY: RATES is a local object literal with exactly the keys of Rate.
const rateKeys = Object.keys(RATES) as Rate[];
const pullSpread = computed(() => {
  const spread = { inDay: 0, toMerge: 0, followUps: 0, oneShot: 0 };
  const all = pullAll.value;
  if (!all) return spread;
  for (const { row, rates } of pullEntries.value) {
    for (const key of rateKeys) {
      const rate = rates[key],
        mean = all[key];
      if (rate !== undefined && mean !== undefined && !rateLow(row, key))
        spread[key] = Math.max(spread[key], Math.abs(rate - mean));
    }
  }
  return spread;
});
/** Models with enough pull requests behind both of their plotted rates, when at least two have. */
const scatter = computed(() => {
  const points = pullEntries.value.flatMap(({ row, rates: r }) => {
    return !rateLow(row, "followUps") &&
      !rateLow(row, "oneShot") &&
      r.followUps !== undefined &&
      r.oneShot !== undefined
      ? [{ name: row.name, followUps: r.followUps, oneShot: r.oneShot, pulls: row.pulls }]
      : [];
  });
  return points.length > 1 ? points : [];
});
const pullNote = computed(() => {
  const all = pulls.value?.all;
  if (!all) return "";
  const terms =
    "In a day: merged within 24 hours of opening. Follow-ups: commits written after a pull request opened, per pull request. One-shot: merged with none.";
  if (!all.checked)
    return `${terms} Run loadsheet usage --github to ask GitHub for the commits these need.`;
  if (all.stale)
    return `${terms} ${plural(all.stale, "open pull request")} not seen in a week; loadsheet usage --github checks them.`;
  return terms;
});
const pullHelpId = useId();
const compactNote =
  "The share of sessions that filled the context window, so the harness replaced the chat's history with a summary (auto-compact or /compact).";
const compactHelpId = useId();
</script>

<template>
  <main class="pg-body narrow">
    <p v-if="!shared && unread.length" role="status">
      Usage is incomplete. Could not read: {{ unread.join(", ") }}.
    </p>
    <template v-if="report.usage && tab">
      <div class="ph">
        <div>
          <h1 class="px">{{ head.title }}</h1>
          <p class="sub">
            {{ head.sub
            }}<template v-if="tab === 'pulls'"
              ><button
                type="button"
                class="dhelp"
                aria-label="What do the columns count?"
                :aria-describedby="pullHelpId"
                @mouseenter="showTip($event, esc(pullNote))"
                @mousemove="showTip($event, esc(pullNote))"
                @mouseleave="hideTip"
                @focus="tipBeside($event, esc(pullNote))"
                @blur="hideTip"
                @keydown.esc="hideTip"
              >
                ?</button
              ><span :id="pullHelpId" hidden>{{ pullNote }}</span></template
            >
          </p>
        </div>
      </div>
      <component :is="multi ? Tabs : 'div'" v-bind="tabsRoot" class="utabs">
        <TabsList v-if="multi" aria-label="Usage">
          <TabsTab v-for="t in tabs" :key="t.id" :value="t.id">{{ t.label }}</TabsTab>
        </TabsList>
        <component :is="panel" v-if="has('projects')" v-bind="panelOf('projects')">
          <div v-if="tab === 'projects'" class="ccard">
            <table class="ctable ut">
              <thead>
                <tr>
                  <th>Org</th>
                  <SortHeader col="sessions" :sort="sort" right @sort="by('sessions')"
                    >Sessions</SortHeader
                  >
                  <SortHeader col="compacted" :sort="sort" right @sort="by('compacted')"
                    >Compacted<template #help
                      ><button
                        type="button"
                        class="dhelp"
                        aria-label="What does compacted mean?"
                        :aria-describedby="compactHelpId"
                        @mouseenter="showTip($event, esc(compactNote))"
                        @mousemove="showTip($event, esc(compactNote))"
                        @mouseleave="hideTip"
                        @focus="tipBeside($event, esc(compactNote))"
                        @blur="hideTip"
                        @keydown.esc="hideTip"
                      >
                        ?</button
                      ><span :id="compactHelpId" hidden>{{ compactNote }}</span></template
                    ></SortHeader
                  >
                  <SortHeader col="tokens" :sort="sort" right @sort="by('tokens')"
                    >Tokens</SortHeader
                  >
                  <th v-if="daily.size" class="sp">{{ SPARK_DAYS }} days</th>
                </tr>
              </thead>
              <tbody>
                <template v-for="r in rows" :key="r.key">
                  <tr v-if="r.t === 'more'" class="more-row" :class="{ l1: r.level }">
                    <td :colspan="daily.size ? 5 : 4">
                      <button
                        type="button"
                        class="more-b"
                        :aria-expanded="r.open"
                        @click="r.open ? more.delete(r.list) : more.add(r.list)"
                      >
                        <span class="mi" :class="{ up: r.open }"><TableArrow down /></span>
                        <template v-if="r.open">Show less</template>
                        <template v-else
                          >Show {{ r.n }} more<span class="mv num"
                            >{{ usageTokens(r.tokens) }} tokens</span
                          ></template
                        >
                      </button>
                    </td>
                  </tr>
                  <tr
                    v-else
                    :class="[
                      r.t === 'grp' ? 'grp' : 'it l1',
                      {
                        open: r.t === 'grp' && r.open,
                        all: r.key === 'all',
                        h: r.key.startsWith('all:'),
                        nr: r.row.name === NO_REPOSITORY,
                      },
                    ]"
                    :tabindex="r.t === 'grp' && r.canOpen ? 0 : undefined"
                    :aria-expanded="r.t === 'grp' && r.canOpen ? r.open : undefined"
                    @click="r.t === 'grp' && r.canOpen && toggle(r.key)"
                    @keydown="r.t === 'grp' && r.canOpen && onKey($event, () => toggle(r.key))"
                  >
                    <td>
                      <span v-if="r.t === 'grp'" class="car"><TableArrow v-if="r.canOpen" /></span
                      ><span class="nm">{{ r.label }}</span>
                    </td>
                    <td class="r num">{{ fmt(r.row.sessions) }}</td>
                    <!-- No tint: a session read only from Codex's state shows no compactions, observed or not. -->
                    <td class="r num">{{ rate(r.row) }}%</td>
                    <td class="r num">{{ usageTokens(r.row.tokens) }}</td>
                    <td v-if="daily.size" class="sp">
                      <TableSpark v-if="daily.get(r.key)" :values="daily.get(r.key)!" />
                    </td>
                  </tr>
                </template>
              </tbody>
            </table>
          </div>
        </component>
        <component :is="panel" v-if="has('threads')" v-bind="panelOf('threads')">
          <div v-if="tab === 'threads'" class="ccard">
            <table class="ctable tt">
              <thead>
                <tr>
                  <th>Thread</th>
                  <th>Harness</th>
                  <th class="r">Tokens</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="t in threadRows" :key="`${t.harness}:${t.id}`" :class="{ nt: !t.title }">
                  <td>
                    <span class="nm">{{ threadName(t) }}</span>
                  </td>
                  <td class="hn">{{ harnessName(t.harness) }}</td>
                  <td class="r">
                    <TableBar
                      :value="t.tokens"
                      :max="threads[0]!.tokens"
                      :label="usageTokens(t.tokens)"
                    />
                  </td>
                </tr>
                <tr v-if="threadsRest.n || threadsShown > THREADS_TOP" class="more-row">
                  <td colspan="3">
                    <button
                      type="button"
                      class="more-b"
                      @click="
                        threadsRest.n
                          ? (threadsShown += THREADS_STEP)
                          : (threadsShown = THREADS_TOP)
                      "
                    >
                      <span class="mi" :class="{ up: !threadsRest.n }"><TableArrow down /></span>
                      <template v-if="threadsRest.n"
                        >Show {{ threadsRest.n }} more<span class="mv num"
                          >{{ usageTokens(threadsRest.tokens) }} tokens in the rest</span
                        ></template
                      >
                      <template v-else>Show less</template>
                    </button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </component>
        <component :is="panel" v-if="has('skills')" v-bind="panelOf('skills')">
          <template v-if="tab === 'skills'">
            <SkillSunburst v-model:harness="harness" :usage="report.usage" :sheets="report.sheet" />
            <SkillCoverage
              :usage="report.usage"
              :sheets="report.sheet"
              :harness="harness"
              :readings="report.coverage"
              :partial="partialBy(report.config).length > 0"
              :span="span"
            />
          </template>
        </component>
        <component :is="panel" v-if="has('pulls')" v-bind="panelOf('pulls')">
          <template v-if="tab === 'pulls' && pulls">
            <PullScatter v-if="scatter.length" :points="scatter" />
            <div class="ccard">
              <table class="ctable pt">
                <thead>
                  <tr>
                    <th>Model</th>
                    <SortHeader col="pulls" :sort="pullSort.sort" right @sort="pullSort.by('pulls')"
                      >Opened</SortHeader
                    >
                    <SortHeader
                      col="merged"
                      :sort="pullSort.sort"
                      right
                      @sort="pullSort.by('merged')"
                      >Merged</SortHeader
                    >
                    <SortHeader col="inDay" :sort="pullSort.sort" right @sort="pullSort.by('inDay')"
                      >In a day</SortHeader
                    >
                    <SortHeader
                      col="toMerge"
                      :sort="pullSort.sort"
                      right
                      @sort="pullSort.by('toMerge')"
                      >To merge</SortHeader
                    >
                    <SortHeader
                      col="followUps"
                      :sort="pullSort.sort"
                      right
                      @sort="pullSort.by('followUps')"
                      >Follow-ups</SortHeader
                    >
                    <SortHeader
                      col="oneShot"
                      :sort="pullSort.sort"
                      right
                      @sort="pullSort.by('oneShot')"
                      >One-shot</SortHeader
                    >
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="{ row, rates } in models.slice(0, pullsShown)" :key="row.name">
                    <td>
                      <span class="nm">{{ row.name }}</span>
                    </td>
                    <td class="r">
                      <TableBar :value="row.pulls" :max="pullMax" :label="fmt(row.pulls)" />
                    </td>
                    <td class="r">
                      <TableSplit
                        :parts="[row.merged, row.closed, row.open]"
                        :label="fmt(row.merged)"
                      />
                    </td>
                    <TableHeat
                      v-for="(spec, key) in RATES"
                      :key="key"
                      :label="rateLabel(key, rates[key])"
                      :value="rates[key] ?? 0"
                      :all="pullAll?.[key] ?? 0"
                      :spread="pullSpread[key]"
                      :better="spec.better"
                      :digits="spec.digits"
                      :unit="spec.unit"
                      :low="
                        rateLow(row, key) ||
                        rates[key] === undefined ||
                        pullAll?.[key] === undefined
                      "
                    />
                  </tr>
                  <tr v-if="pulls.models.length > 1" class="all">
                    <td><span class="nm">All models</span></td>
                    <td class="r num">{{ fmt(pulls.all.pulls) }}</td>
                    <td class="r num">{{ fmt(pulls.all.merged) }}</td>
                    <td v-for="(_, key) in RATES" :key="key" class="r num">
                      {{ rateLabel(key, pullAll?.[key]) }}
                    </td>
                  </tr>
                  <tr v-if="models.length > PULLS_TOP" class="more-row">
                    <td colspan="7">
                      <button
                        type="button"
                        class="more-b"
                        @click="pullsShown = pullsNext ? pullsShown + PULLS_STEP : PULLS_TOP"
                      >
                        <span class="mi" :class="{ up: !pullsNext }"><TableArrow down /></span>
                        {{ pullsNext ? `Show ${pullsNext} more` : "Show less" }}
                      </button>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </template>
        </component>
      </component>
    </template>
    <StateBox v-else-if="shared" title="Usage stays on your machines">
      A shared link leaves out your projects and their sessions and tokens. Run this where your
      agents run to see them.
      <template #actions>
        <div class="cmd">
          <code><span class="pr" aria-hidden="true">$</span>npx loadsheet usage</code>
          <CopyButton text="npx loadsheet usage" label="Copy command" />
        </div>
      </template>
    </StateBox>
    <StateBox v-else-if="!unread.length" title="Nothing to count yet">
      No session{{ bound }} said its project or tokens.
    </StateBox>
  </main>
</template>
