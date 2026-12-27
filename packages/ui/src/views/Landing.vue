<script setup lang="ts">
import { ref, useId, useTemplateRef } from "vue";
import { useRouter } from "vue-router";
import CopyButton from "../components/CopyButton.vue";
import Legend from "../components/Legend.vue";
import SiteTop from "../components/SiteTop.vue";
import Treemap, { type Block } from "../components/Treemap.vue";
import { packRoute, packSlug, type Kind } from "../lib/format";

const PROMPT =
  "Run `npx loadsheet --json` and show me what uses the most context and what goes unused. Wait for my approval before making changes.";
const TABS = [
  { value: "humans", label: "For humans" },
  { value: "agents", label: "For agents" },
] as const;
type StartTab = (typeof TABS)[number]["value"];

const at = ref<StartTab>("humans");
const tabIdBase = useId();
const tabButtons = useTemplateRef<HTMLButtonElement[]>("tabButton");
const tabId = (v: StartTab) => `${tabIdBase}-tab-${v}`;
const panelId = (v: StartTab) => `${tabIdBase}-panel-${v}`;

function onTabKey(e: KeyboardEvent, index: number) {
  let next = -1;
  if (e.key === "ArrowRight") next = (index + 1) % TABS.length;
  else if (e.key === "ArrowLeft") next = (index - 1 + TABS.length) % TABS.length;
  else if (e.key === "Home") next = 0;
  else if (e.key === "End") next = TABS.length - 1;
  if (next < 0) return;
  e.preventDefault();
  at.value = TABS[next]!.value;
  tabButtons.value?.[next]?.focus();
}

const router = useRouter();
const url = ref("");
function go() {
  router.push(packRoute(packSlug(url.value) ?? "mattpocock/skills"));
}

// Precomputed from `examples/report.example.json` (busiest sheet: Claude Code) and the two bundled
// packs so the landing page never pulls the 150 KB example JSONs or `@loadsheet/schema` on load.
const HARNESS = "Claude Code";
const sum: {
  kinds: { id: Kind; many: string; count: number; tokens: number }[];
  dead: { count: number; tokens: number };
  harness: number;
} = {
  kinds: [
    { id: "mcp", many: "MCP servers", count: 3, tokens: 3334.6620000000003 },
    { id: "instr", many: "Instruction files", count: 3, tokens: 2937.6452 },
    { id: "skill", many: "Skills", count: 15, tokens: 631.8193 },
    { id: "agent", many: "Subagents", count: 2, tokens: 86.383 },
  ],
  dead: { count: 8, tokens: 950.078 },
  harness: 10326.4905,
};

const blocks: Block[] = [
  {
    id: "harness",
    name: "Claude Code itself",
    label: "Claude Code itself",
    value: 10326.4905,
    group: "harness",
  },
  {
    id: "instructions:CLAUDE.md",
    name: "CLAUDE.md",
    label: "CLAUDE.md",
    value: 1355,
    group: "instr",
  },
  {
    id: "instructions:monorepo/CLAUDE.md",
    name: "monorepo/CLAUDE.md",
    label: "monorepo/CLAUDE.md",
    value: 1304.199,
    group: "instr",
  },
  {
    id: "instructions:infra/CLAUDE.md",
    name: "infra/CLAUDE.md",
    label: "infra/CLAUDE.md",
    value: 278.4462,
    group: "instr",
  },
  {
    id: "skill:commit-style",
    name: "commit-style",
    label: "commit-style",
    value: 36,
    group: "skill",
  },
  {
    id: "skill:changelog-writer",
    name: "changelog-writer",
    label: "changelog-writer",
    value: 42,
    group: "skill",
  },
  {
    id: "skill:sql-tuner",
    name: "sql-tuner",
    label: "sql-tuner",
    value: 53,
    group: "skill",
    dead: true,
  },
  {
    id: "skill:k8s-debug",
    name: "k8s-debug",
    label: "k8s-debug",
    value: 21.1161,
    group: "skill",
  },
  {
    id: "skill:release-checklist",
    name: "release-checklist",
    label: "release-checklist",
    value: 32.382999999999996,
    group: "skill",
  },
  {
    id: "skill:api-designer",
    name: "api-designer",
    label: "api-designer",
    value: 186,
    group: "skill",
  },
  {
    id: "skill:pdf-forms",
    name: "pdf-forms",
    label: "pdf-forms",
    value: 27.56,
    group: "skill",
  },
  {
    id: "skill:deploy-preview",
    name: "deploy-preview",
    label: "deploy-preview",
    value: 44,
    group: "skill",
  },
  {
    id: "skill:data-toolkit:csv-clean",
    name: "data-toolkit:csv-clean",
    label: "csv-clean",
    value: 31.694,
    group: "skill",
    dead: true,
  },
  {
    id: "skill:data-toolkit:chart-builder",
    name: "data-toolkit:chart-builder",
    label: "chart-builder",
    value: 35.138999999999996,
    group: "skill",
    dead: true,
  },
  {
    id: "skill:data-toolkit:sql-explain",
    name: "data-toolkit:sql-explain",
    label: "sql-explain",
    value: 33.760999999999996,
    group: "skill",
    dead: true,
  },
  {
    id: "skill:data-toolkit:schema-diff",
    name: "data-toolkit:schema-diff",
    label: "schema-diff",
    value: 30.316,
    group: "skill",
    dead: true,
  },
  {
    id: "skill:data-toolkit:notebook-tidy",
    name: "data-toolkit:notebook-tidy",
    label: "notebook-tidy",
    value: 28.938,
    group: "skill",
    dead: true,
  },
  {
    id: "skill:data-toolkit:parquet-peek",
    name: "data-toolkit:parquet-peek",
    label: "parquet-peek",
    value: 27.56,
    group: "skill",
    dead: true,
  },
  {
    id: "skill:regex-helper",
    name: "regex-helper",
    label: "regex-helper",
    value: 2.3522,
    group: "skill",
  },
  { id: "mcp:github", name: "github", label: "github", value: 1710, group: "mcp" },
  { id: "mcp:linear", name: "linear", label: "linear", value: 709.67, group: "mcp", dead: true },
  {
    id: "mcp:playwright",
    name: "playwright",
    label: "playwright",
    value: 914.992,
    group: "mcp",
  },
  {
    id: "subagent:code-reviewer",
    name: "code-reviewer",
    label: "code-reviewer",
    value: 54,
    group: "agent",
  },
  {
    id: "subagent:db-migrator",
    name: "db-migrator",
    label: "db-migrator",
    value: 32.382999999999996,
    group: "agent",
  },
];

const examples = [
  {
    to: { name: "report" },
    label: `${HARNESS} report`,
    title: `A month of ${HARNESS}, an example report`,
  },
  {
    to: packRoute("mattpocock/skills"),
    label: "mattpocock/skills",
    title: "Matt Pocock's skills by Matt Pocock, 566 tokens a session",
  },
  {
    to: packRoute("cursor/plugins/pstack"),
    label: "cursor/plugins/pstack",
    title: "pstack by Lauren Tan, 209 tokens a session",
  },
];
</script>

<template>
  <div class="land">
    <SiteTop />
    <main class="w mp">
      <div class="mp-l">
        <h1 class="px">See what your coding agent reads before you type.</h1>
        <div class="start" data-slot="tabs" data-orientation="horizontal">
          <div
            role="tablist"
            aria-label="How to run it"
            aria-orientation="horizontal"
            data-slot="tabs-list"
            data-orientation="horizontal"
          >
            <button
              v-for="(t, i) in TABS"
              :key="t.value"
              ref="tabButton"
              type="button"
              role="tab"
              :id="tabId(t.value)"
              :aria-selected="at === t.value"
              :aria-controls="panelId(t.value)"
              :tabindex="at === t.value ? 0 : -1"
              data-slot="tabs-tab"
              data-orientation="horizontal"
              :data-selected="at === t.value ? '' : undefined"
              @click="at = t.value"
              @keydown="onTabKey($event, i)"
            >
              {{ t.label }}
            </button>
          </div>
          <div
            role="tabpanel"
            :id="panelId('humans')"
            :aria-labelledby="tabId('humans')"
            :hidden="at !== 'humans'"
            data-slot="tabs-panel"
            data-orientation="horizontal"
            class="start-body"
          >
            <div class="start-line">
              <code><span class="pr" aria-hidden="true">$</span>npx loadsheet --ui</code>
              <CopyButton text="npx loadsheet --ui" label="Copy command" said="Command copied" />
            </div>
            <p>Run it in a terminal. The report opens in your browser.</p>
          </div>
          <div
            role="tabpanel"
            :id="panelId('agents')"
            :aria-labelledby="tabId('agents')"
            :hidden="at !== 'agents'"
            data-slot="tabs-panel"
            data-orientation="horizontal"
            class="start-body"
          >
            <div class="start-line">
              <code class="wrap">{{ PROMPT }}</code>
              <CopyButton
                :text="PROMPT"
                label="Copy prompt"
                said="Prompt copied, paste it into your agent"
              />
            </div>
            <p>Paste it into Claude Code, Codex or OpenCode.</p>
          </div>
        </div>
        <form class="pack" @submit.prevent="go">
          <label for="pack-url">Check a skill pack before you install it</label>
          <span class="pack-row">
            <input
              id="pack-url"
              v-model="url"
              class="inp"
              placeholder="github.com/owner/repo"
              spellcheck="false"
              autocomplete="off"
            />
            <button type="submit" data-slot="button" data-variant="solid" data-size="lg">
              Inspect
            </button>
          </span>
        </form>
        <nav class="ex" aria-label="Examples">
          <span>Examples</span>
          <RouterLink v-for="e in examples" :key="e.label" :to="e.to" :title="e.title">{{
            e.label
          }}</RouterLink>
        </nav>
      </div>
      <div class="mp-r">
        <Treemap
          class="tm-land"
          :width="556"
          :height="452"
          :blocks
          @select="(id) => router.push({ name: 'report', query: { item: id } })"
        />
        <Legend
          :kinds="sum.kinds"
          :dead="sum.dead"
          :harness="{ name: `${HARNESS} itself`, tokens: sum.harness }"
        />
      </div>
    </main>
  </div>
</template>
