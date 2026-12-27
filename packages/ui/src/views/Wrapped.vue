<script setup lang="ts">
import type { WrappedData } from "@loadsheet/core";
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { type RouteLocationRaw, useRoute, useRouter } from "vue-router";
import CopyButton from "../components/CopyButton.vue";
import StateBox from "../components/StateBox.vue";
import { useLoadsheet } from "../lib/state";
import type { mountWrapped } from "../lib/wrapped/story";

/**
  loadsheet Wrapped: the user's last days with their agents as a story, from the report's usage. `?slide=` holds the
  slide on screen, and the story follows it on Back and Forward; `#share` holds the open share card. A shared report
  carries no usage, and the example is not the user's, so both get the command to run instead.
*/
const { report, shared, isExample } = useLoadsheet();
const route = useRoute();
const router = useRouter();
const elsewhere = computed(() => shared.value || isExample.value);
const hasUsage = computed(() => !elsewhere.value && !!report.value.usage?.tokens?.length);

const host = ref<HTMLElement>();
const empty = ref(false);
let story: ReturnType<typeof mountWrapped> | undefined;

/** Serializes history writes: a new router push would otherwise cancel a push still in flight. */
const pending: (() => Promise<void>)[] = [];
let started = false,
  following = false,
  draining = false,
  target: string | undefined;
function enqueue(work: () => Promise<void>) {
  pending.push(work);
  if (draining) return;
  draining = true;
  setTimeout(drain, 0);
}
async function drain() {
  try {
    for (let work = pending.shift(); work; work = pending.shift()) await work();
  } finally {
    pending.length = 0;
    draining = false;
  }
}
async function write(to: RouteLocationRaw, push: boolean) {
  target = router.resolve(to).fullPath;
  try {
    if (target === route.fullPath) return;
    if (await (push ? router.push(to) : router.replace(to))) pending.length = 0;
  } finally {
    target = undefined;
  }
}
function onSlide(slide: number) {
  const step = started && route.query.auto !== "1";
  started = true;
  if (following) return;
  enqueue(() => write({ query: { ...route.query, slide: String(slide) }, hash: route.hash }, step));
}

/** A history-state marker survives Forward, unlike a flag tied to the open dialog. */
function onShare() {
  enqueue(() =>
    write(
      { query: route.query, hash: "#share", state: { wrappedShareFrom: route.fullPath } },
      true,
    ),
  );
}
function onShareClose() {
  if (following) return;
  enqueue(async () => {
    if (route.hash !== "#share") return;
    const from = router.options.history.state.wrappedShareFrom;
    if (typeof from !== "string") {
      await write({ query: route.query, hash: "" }, false);
      return;
    }
    target = from;
    try {
      await new Promise<void>((resolve) => {
        const off = router.afterEach(() => {
          off();
          resolve();
        });
        router.back();
      });
    } finally {
      target = undefined;
    }
  });
}

let destroyed = false;
onMounted(async () => {
  if (!hasUsage.value || !host.value) return;
  const [{ wrappedData }, { mergeCopy }, { ICONS }, { mountWrapped: mountStory }] =
    await Promise.all([
      import("../lib/wrapped/story/nav"),
      import("../lib/wrapped/copy"),
      import("../lib/wrapped/icons"),
      import("../lib/wrapped/story"),
    ]);
  if (destroyed || !hasUsage.value || !host.value) return;
  const w = window as { __DATA_OVERRIDE?: WrappedData; __COPY_OVERRIDE?: object }; // the checks feed fixed data and copy through these two globals
  const data = w.__DATA_OVERRIDE ?? wrappedData(report.value, { icons: ICONS });
  if (!data) {
    empty.value = true;
    return;
  }
  story = mountStory(host.value, data, {
    copy: mergeCopy(w.__COPY_OVERRIDE),
    slide: typeof route.query.slide === "string" ? Number(route.query.slide) : 1,
    auto: route.query.auto === "1",
    share: route.hash === "#share",
    onSlide,
    onShare,
    onShareClose,
  });
});
watch(
  router.currentRoute,
  (to, from) => {
    const ownWrite = to.fullPath === target;
    if (!ownWrite) pending.length = 0;
    if (!story || to.matched.at(-1) !== from.matched.at(-1)) return;
    following = true;
    try {
      const slide = Number(to.query.slide ?? 1);
      if ((!ownWrite || !pending.length) && Number.isInteger(slide) && slide !== story.api.slide) {
        story.api.go(slide);
      }
      if (to.hash !== from.hash) story.openShare(to.hash === "#share");
    } finally {
      following = false;
    }
  },
  { flush: "sync" },
);
onBeforeUnmount(() => {
  destroyed = true;
  pending.length = 0;
  story?.destroy();
});
</script>

<template>
  <div v-if="hasUsage && !empty" ref="host" class="wrapped" />
  <main v-else class="pg-body narrow">
    <RouterLink class="back" :to="{ name: 'usage' }">← Usage</RouterLink>
    <StateBox v-if="elsewhere" title="Wrapped stays on your machines">
      Wrapped is drawn from your own sessions and tokens, which never leave your machines. Run this
      where your agents run to see it.
      <template #actions>
        <div class="cmd">
          <code><span class="pr" aria-hidden="true">$</span>npx loadsheet wrapped</code>
          <CopyButton text="npx loadsheet wrapped" label="Copy command" />
        </div>
      </template>
    </StateBox>
    <StateBox v-else title="Nothing to wrap yet">
      No session said its tokens, so there is no story to tell.
    </StateBox>
  </main>
</template>
