<script setup lang="ts">
import {
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
} from "@ui-sdk/vue/segmented-control";
import { useMediaQuery, useResizeObserver } from "@vueuse/core";
import { computed, onMounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import HarnessMark, { hasMark } from "../components/HarnessMark.vue";
import Logo from "../components/Logo.vue";
import ShareDialog from "../components/ShareDialog.vue";
import StateBox from "../components/StateBox.vue";
import ThemeToggle from "../components/ThemeToggle.vue";
import CopyButton from "../components/CopyButton.vue";
import { useHarness } from "../lib/harness";
import { usePickReport } from "../lib/open";
import { harnessName, shareLink, sharePath } from "../lib/report";
import { useLoadsheet } from "../lib/state";
// Nuxt loads report routes before the layout. Put shared rules before each child's styles.
import "../styles/index.css";

const h = useHarness();
const route = useRoute();
const router = useRouter();
// The switch changes Setup, its fixes and Skills; Usage and Activity count every harness at once.
const shown = computed(() => {
  if (route.name !== "report" && route.name !== "fixes" && route.name !== "my-skills") return [];
  return h.all.value.filter((entry) => entry.id === h.current.value || entry.hasReport);
});
const pickReport = usePickReport();

const { report, shared, isExample, linkError, shareBase, shareForm } = useLoadsheet();
// The usage and activity pages count every harness at once, so an empty harness shows them anyway.
const everyHarness = computed(() => route.name === "usage" || route.name === "activity");
/** Whether any harness lists an installed skill, which the Skills page needs. */
const hasSkills = computed(() =>
  report.value.sheet.some((sheet) => sheet.lines.some((l) => l.ref.kind === "skill" && l.scope)),
);
/**
  The report's pages. Setup is the report and its fixes; Usage needs usage, Activity needs recent activity,
  and Skills needs installed skills.
*/
const pages = computed(() => {
  const keep = { query: { h: route.query.h, r: route.query.r }, hash: route.hash };
  return [
    {
      label: "Setup",
      to: { name: "report", ...keep },
      on: !everyHarness.value && route.name !== "my-skills",
    },
    ...(report.value.usage
      ? [{ label: "Usage", to: { name: "usage", ...keep }, on: route.name === "usage" }]
      : []),
    ...(report.value.usage?.activity?.length
      ? [{ label: "Activity", to: { name: "activity", ...keep }, on: route.name === "activity" }]
      : []),
    ...(hasSkills.value
      ? [{ label: "Skills", to: { name: "my-skills", ...keep }, on: route.name === "my-skills" }]
      : []),
  ];
});
/** Wrapped is your own: a shared link or the bundled example only shows the command, as Wrapped.vue does. */
const wrapped = computed(
  () => !shared.value && !isExample.value && !!report.value.usage?.tokens?.length,
);

/**
  How the bar fits its width, measured, since how wide the harness switch is depends on which harnesses there are:
  one row while the pages, the switch (centred) and the buttons fit side by side; else two rows, the pages and the
  switch under the logo and the buttons; else the switch shows only its marks, where a harness with no mark of its
  own keeps its name; else the switch takes a row of its own. Until it has measured, as on a server, a narrow
  screen stacks (app.css).
*/
const bar = ref<HTMLElement>();
// Inside one layout, a mode that fits still fits at any larger width.
const fits = ["row", "stack", "marks"].map((mode) => ({ mode, fails: -1, fits: Infinity }));
// The wordmark, Wrapped label and grid change together in app.css.
const narrow = useMediaQuery("(max-width: 760px)");
/** Space kept between two of the bar's parts on one row. */
const GAP = 8;
/** Whether the bar's parts sit inside its width, each at least `GAP` clear of the next on its row. */
function clear(el: HTMLElement) {
  if (el.scrollWidth > el.clientWidth + 0.5) return false;
  // The links, not the nav: they spill out of its grid area rather than shrink.
  const groups = [".home-link", ".pages a", ".harness", ".right"].map((sel) =>
    [...el.querySelectorAll(sel)].map((part) => part.getBoundingClientRect()),
  );
  const apart = (a: DOMRect, b: DOMRect) =>
    a.bottom <= b.top || b.bottom <= a.top || a.right + GAP <= b.left || b.right + GAP <= a.left;
  return groups.every((one, i) =>
    groups.slice(i + 1).every((other) => one.every((a) => other.every((b) => apart(a, b)))),
  );
}
function fit(width?: number) {
  const el = bar.value;
  if (!el) return;
  // A shared report has no pages, but its harness switch can still crowd the buttons.
  if (!el.querySelector(".pages, .harness")) {
    el.dataset.fit = "row";
    return;
  }
  const compact = el.dataset.fit === "marks" || el.dataset.fit === "wrap";
  for (const limit of fits) {
    // The switch indicator still has its full width on the first frame without labels.
    const measured = limit.mode === "marks" && !compact ? undefined : width;
    if (measured !== undefined && measured <= limit.fails) continue;
    if (el.dataset.fit !== limit.mode) el.dataset.fit = limit.mode;
    if (measured !== undefined && measured >= limit.fits) return;
    if (clear(el)) {
      if (measured !== undefined) limit.fits = measured;
      return;
    }
    if (measured !== undefined) limit.fails = measured;
  }
  if (el.dataset.fit !== "wrap") el.dataset.fit = "wrap";
}
let width: number | undefined;
function invalidateFit() {
  for (const limit of fits) {
    limit.fails = -1;
    limit.fits = Infinity;
  }
}
function resetFit() {
  invalidateFit();
  fit();
}
onMounted(() => {
  if (typeof ResizeObserver === "undefined") fit();
  if (document.fonts && document.fonts.status !== "loaded") {
    void document.fonts.ready.then(resetFit);
  }
});
useResizeObserver(bar, ([entry]) => {
  if (entry && entry.contentRect.width !== width) {
    width = entry.contentRect.width;
    fit(width);
  }
});
watch(narrow, invalidateFit);
const barKey = computed(
  () =>
    `${shown.value.map((e) => e.id).join(",")}|${pages.value.map((p) => p.label).join(",")}|${wrapped.value}`,
);
watch(barKey, resetFit, { flush: "post" });
/** The link to the page on screen, the report compressed into its fragment. */
const link = () =>
  shareLink(
    report.value,
    shareBase(),
    sharePath(route, router.resolve({ name: "report" }).path),
    typeof route.query.h === "string" ? route.query.h : undefined,
    shareForm,
  );
</script>

<template>
  <header ref="bar" class="bar">
    <div class="left">
      <RouterLink :to="{ name: 'home' }" class="home-link" aria-label="loadsheet home"
        ><Logo :size="19" word
      /></RouterLink>
      <nav v-if="pages.length > 1" class="pages" aria-label="Report pages">
        <RouterLink
          v-for="p in pages"
          :key="p.label"
          :to="p.to"
          :aria-current="p.on ? 'page' : undefined"
          >{{ p.label }}</RouterLink
        >
      </nav>
    </div>
    <SegmentedControl
      v-if="shown.length > 1"
      class="harness"
      aria-label="Harness"
      :value="h.current.value"
      @update:value="(v) => v && h.set(v)"
    >
      <SegmentedControlIndicator />
      <SegmentedControlItem v-for="x in shown" :key="x.id" :value="x.id"
        ><HarnessMark :id="x.id" /><span class="hl" :class="{ keep: !hasMark(x.id) }">{{
          harnessName(x.id)
        }}</span></SegmentedControlItem
      >
    </SegmentedControl>
    <div class="right">
      <RouterLink v-if="wrapped" data-slot="button" data-size="sm" :to="{ name: 'wrapped' }"
        ><span><span class="wl">See your </span>Wrapped</span></RouterLink
      >
      <ShareDialog :link="link" />
      <ThemeToggle />
    </div>
  </header>
  <main v-if="linkError" class="pg-body">
    <StateBox title="This link doesn’t hold a report">
      The address is cut short or was made by a newer loadsheet. Ask for the link again, or open the
      JSON file.
      <template #actions>
        <button type="button" data-slot="button" data-variant="solid" @click="pickReport">
          Open a report file
        </button>
        <RouterLink data-slot="button" :to="{ name: 'home' }">Go home</RouterLink>
      </template>
    </StateBox>
  </main>
  <main
    v-else-if="
      h.empty.value &&
      !everyHarness &&
      !(route.name === 'fixes' && (h.fixes.value.length || h.overrideNotes.value))
    "
    class="pg-body"
  >
    <StateBox
      :title="
        report.usage || h.fixes.value.length || h.overrideNotes.value
          ? 'No setup data'
          : 'No sessions found'
      "
    >
      <template v-if="report.usage || h.fixes.value.length || h.overrideNotes.value">
        No startup-context data was recorded for this report.
      </template>
      <template v-else
        >loadsheet found no agent sessions to read. Run your agent once, then run this
        again.</template
      >
      <template #actions>
        <RouterLink
          v-if="h.fixes.value.length || h.overrideNotes.value"
          data-slot="button"
          :to="{ name: 'fixes', query: route.query, hash: route.hash }"
          >{{ h.fixes.value.length ? "View fixes" : "Review notes" }}</RouterLink
        >
        <RouterLink
          v-if="report.usage || report.coverage.some((row) => row.unread?.length)"
          data-slot="button"
          :to="{ name: 'usage', query: route.query, hash: route.hash }"
          >Usage by project</RouterLink
        >
        <div class="cmd">
          <code><span class="pr" aria-hidden="true">$</span>npx loadsheet --ui</code>
          <CopyButton text="npx loadsheet --ui" label="Copy command" />
        </div>
      </template>
    </StateBox>
  </main>
  <RouterView v-else />
</template>
