<script setup lang="ts">
import { defineAsyncComponent } from "vue";
import { loadToast, tip, toastsActive } from "../lib/ui";

/** The tooltip and the toasts every view uses; the host renders this once, after its page. */
const ToastRegion = defineAsyncComponent(() => loadToast().then((mod) => mod.ToastRegion));
</script>

<template>
  <div
    class="tip"
    :data-on="tip.on || undefined"
    :style="{ left: `${tip.x}px`, top: `${tip.y}px` }"
    v-html="tip.html"
  />
  <ToastRegion v-if="toastsActive" side="bottom" align="center" />
</template>
