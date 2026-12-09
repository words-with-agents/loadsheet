<script setup lang="ts">
import { computed } from "vue";
import Cmd from "../components/Cmd.vue";
import StateBox from "../components/StateBox.vue";
import { useHarness } from "../lib/harness";
import {
  agentPrompt,
  coverage,
  evidence,
  findingName,
  fixViews,
  fmt,
  plural,
  saved,
  type Finding,
} from "../lib/report";
import { useLoadsheet } from "../lib/state";
import { copy } from "../lib/ui";

const h = useHarness();
const { report } = useLoadsheet();
const exactFixes = computed(() => h.fixes.value.filter((finding) => finding.fixes.length));
const groups = computed(() =>
  [
    { name: "Cut", fixes: exactFixes.value.filter((finding) => finding.level === "cut") },
    { name: "Fix", fixes: exactFixes.value.filter((finding) => finding.level === "fix") },
    { name: "Manual review", fixes: h.fixes.value.filter((finding) => !finding.fixes.length) },
  ].filter((g) => g.fixes.length),
);
const KIND: Record<string, string> = {
  skill: "Skill",
  mcp: "MCP server",
  subagent: "Subagent",
  instructions: "Instruction file",
};
const SQ: Record<string, string> = {
  skill: "skill",
  mcp: "mcp",
  subagent: "agent",
  instructions: "instr",
};
const prefix = (f: Finding) => f.item?.split(":")[0] ?? "";
const kindOf = (f: Finding) =>
  f.rule === "dead-pack" ? `Plugin · ${plural(f.evidence.skills ?? 0, "skill")}` : KIND[prefix(f)];
const sq = (f: Finding) => `k-${f.level === "cut" ? "dead" : (SQ[prefix(f)] ?? "skill")}`;
const notes = computed(() => coverage(report.value));
</script>

<template>
  <main class="pg-body narrow">
    <template v-if="h.fixes.value.length">
      <RouterLink
        class="back"
        :to="{
          name: 'report',
          query: { h: $route.query.h, r: $route.query.r, view: $route.query.view },
          hash: $route.hash,
        }"
        >← Report</RouterLink
      >
      <div class="ph">
        <div>
          <h1 class="px">
            {{ plural(h.fixes.value.length, "fix", "fixes")
            }}<template v-if="h.saving.value"
              >, up to {{ fmt(h.saving.value) }} tokens back</template
            >
          </h1>
          <p class="sub">loadsheet never edits your files.</p>
        </div>
        <button
          v-if="exactFixes.length"
          type="button"
          data-slot="button"
          data-variant="solid"
          data-size="lg"
          @click="copy(agentPrompt(exactFixes, report), 'Copied. Paste it into your agent')"
        >
          Copy prompt for your agent
        </button>
      </div>
      <section v-for="g in groups" :key="g.name" class="fxg">
        <h2>{{ g.name }}</h2>
        <ul>
          <li v-for="f in g.fixes" :key="f.id" class="fx">
            <i class="sq" :class="sq(f)" />
            <div class="fx-m">
              <div>
                <b class="mono">{{ findingName(f) }}</b><span class="muted">{{ kindOf(f) }}</span>
              </div>
              <p>{{ evidence(f, report, h.current.value) }}</p>
            </div>
            <div class="fx-cmds">
              <Cmd v-for="(view, index) in fixViews(f, report)" :key="index" :fix="view" />
            </div>
            <b class="save num">{{ saved(f) ? `−${fmt(saved(f))}` : "" }}</b>
          </li>
        </ul>
      </section>
    </template>
    <StateBox v-else title="Nothing to fix">
      Everything your setup loads was used, and nothing is heavier than it needs to be.
      <template #actions>
        <RouterLink
          data-slot="button"
          :to="{
            name: 'report',
            query: { h: $route.query.h, r: $route.query.r },
            hash: $route.hash,
          }"
          >Back to the map</RouterLink
        >
      </template>
    </StateBox>
    <details v-if="notes.length" class="cov" :open="h.overrideNotes.value && !h.fixes.value.length">
      <summary>What loadsheet checked</summary>
      <ul>
        <li v-for="n in notes" :key="n">{{ n }}</li>
      </ul>
    </details>
  </main>
</template>
