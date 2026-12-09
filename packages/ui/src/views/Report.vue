<script setup lang="ts">
import {
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
} from "@ui-sdk/vue/segmented-control";
import { computed, provide, reactive, useId, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import ContextBar from "../components/ContextBar.vue";
import ContextMap from "../components/ContextMap.vue";
import ContextTable from "../components/ContextTable.vue";
import NoSessions from "../components/NoSessions.vue";
import { TOKEN_ABOUT, VIEW, contextOf, freshView, short, takeaway } from "../lib/context";
import { useHarness } from "../lib/harness";
import { fmt, harnessName, plural } from "../lib/report";
import { useLoadsheet } from "../lib/state";
import { hideTip, showTip, tipBeside } from "../lib/ui";

/** What a session started now loads before you type, against the model's window: a map, or the same as a table. */
const h = useHarness();
const { report } = useLoadsheet();
const route = useRoute();
const router = useRouter();
const ctx = computed(() => (h.sheet.value ? contextOf(h.sheet.value) : undefined));
const table = computed(() => route.query.view === "table");
const show = (v: string) =>
  router.replace({
    query: { ...route.query, view: v === "table" ? "table" : undefined },
    hash: route.hash,
  });

const st = reactive(freshView());
watch(h.current, () => Object.assign(st, freshView()));
/** Skills from one place only open straight onto their list. */
watch(
  ctx,
  (c) => {
    const skills = c?.segments.find((s) => s.id === "skill");
    const groups = new Set(skills?.items.filter((i) => i.tokens > 0).map((i) => i.group));
    if (groups.size === 1) st.src.add(`skill:${[...groups][0]}`);
  },
  { immediate: true },
);
provide(VIEW, {
  st,
  ctx: () => ctx.value!,
  harness: () => h.current.value,
  reveal(seg, { group, item, more }) {
    Object.assign(st, { sel: seg, all: false, q: "" });
    st.open.add(seg);
    if (seg === "skill" && group) st.src.add(`skill:${group}`);
    if (more) st.more.add(seg);
    if (item) st.desc.add(`${seg}:${item}`);
    st.flash = item ? `item:${seg}:${item}` : seg === "skill" && group ? `skill:${group}` : null;
    st.revealPending = true;
    show("table");
  },
});
function expandAll() {
  st.all = !st.all;
  st.flash = null;
  if (!st.all) st.src.clear();
}
const exact = (e: MouseEvent, total: number) =>
  showTip(e, `<b>${fmt(total)} tokens</b> before you type`);
const take = computed(() => ctx.value && takeaway(ctx.value, harnessName(h.current.value)));
const tokenHelpId = useId();
const tokenFocus = (e: FocusEvent) => tipBeside(e, TOKEN_ABOUT);
</script>

<template>
  <NoSessions v-if="!ctx" />
  <main v-else class="ctx">
    <div class="lead">
      <h1 class="big">
        <span
          @mouseenter="exact($event, ctx.total)"
          @mousemove="exact($event, ctx.total)"
          @mouseleave="hideTip"
          >{{ short(ctx.total) }}</span
        ><span class="of"
          ><span class="unit">tokens</span>
          {{ ctx.measured ? "used before you type" : "from your setup" }}, out of a
          {{ short(ctx.window) }} chat limit<button
            type="button"
            class="dhelp"
            aria-label="What is a token?"
            :aria-describedby="tokenHelpId"
            @mouseenter="showTip($event, TOKEN_ABOUT)"
            @mousemove="showTip($event, TOKEN_ABOUT)"
            @mouseleave="hideTip"
            @focus="tokenFocus"
            @blur="hideTip"
            @keydown.esc="hideTip"
          >
            ?
          </button></span
        >
      </h1>
      <span :id="tokenHelpId" hidden>{{ TOKEN_ABOUT }}</span>
      <p class="take">
        <template v-for="(p, i) in take" :key="i"
          ><strong v-if="typeof p === 'object'">{{ p.b }}</strong
          ><template v-else>{{ p }}</template></template
        >
      </p>
    </div>
    <ContextBar />
    <div class="views">
      <RouterLink
        v-if="h.fixes.value.length || h.overrideNotes.value"
        class="fixl"
        :to="{
          name: 'fixes',
          query: { h: route.query.h, r: route.query.r, view: route.query.view },
          hash: route.hash,
        }"
        >{{
          h.fixes.value.length ? plural(h.fixes.value.length, "fix", "fixes") : "Review notes"
        }}</RouterLink
      >
      <div v-if="table" class="ctools">
        <input
          v-model="st.q"
          type="search"
          class="inp"
          placeholder="Find a skill or file"
          aria-label="Find a skill, file or tool"
          autocomplete="off"
          spellcheck="false"
          @input="st.flash = null"
        />
        <button type="button" data-slot="button" data-variant="ghost" @click="expandAll">
          {{ st.all ? "Collapse all" : "Expand all" }}
        </button>
      </div>
      <SegmentedControl
        class="vsw"
        aria-label="View"
        :value="table ? 'table' : 'map'"
        @update:value="(v) => v && show(v)"
      >
        <SegmentedControlIndicator />
        <SegmentedControlItem value="map">
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
            <rect x="1" y="1" width="7" height="12" rx="1.5" fill="currentColor" />
            <rect x="9" y="1" width="4" height="7" rx="1" fill="currentColor" />
            <rect x="9" y="9" width="4" height="4" rx="1" fill="currentColor" />
          </svg>
          Map
        </SegmentedControlItem>
        <SegmentedControlItem value="table">
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
            <path
              d="M1.5 3h11M1.5 7h11M1.5 11h11"
              stroke="currentColor"
              stroke-width="1.6"
              stroke-linecap="round"
            />
          </svg>
          Table
        </SegmentedControlItem>
      </SegmentedControl>
    </div>
    <ContextTable v-if="table" />
    <ContextMap v-else />
  </main>
</template>
