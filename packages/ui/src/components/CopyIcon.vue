<script setup lang="ts">
import { computed } from "vue";

/**
  The copy glyph, or a chain link with `link` for a button that copies a link; `done` cross-fades it to a check for as
  long as the copy is confirmed.
*/
const props = defineProps<{ done?: boolean; link?: boolean }>();
// Once rendered, keep the check mounted for the fade back to the copy glyph.
const showCheck = computed<boolean>((previous) => previous || !!props.done);
</script>

<template>
  <span class="ci" :class="{ done }" aria-hidden="true">
    <svg
      v-if="link"
      class="ci-a"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
    >
      <path d="M6.75 9.25a2.75 2.75 0 0 0 3.9 0l2.1-2.1a2.75 2.75 0 0 0-3.9-3.9l-.85.85" />
      <path d="M9.25 6.75a2.75 2.75 0 0 0-3.9 0l-2.1 2.1a2.75 2.75 0 0 0 3.9 3.9l.85-.85" />
    </svg>
    <svg
      v-else
      class="ci-a"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
    >
      <rect x="5" y="5" width="8.5" height="8.5" rx="1.5" />
      <path d="M10.5 5V3.5A1.5 1.5 0 0 0 9 2H3.5A1.5 1.5 0 0 0 2 3.5V9a1.5 1.5 0 0 0 1.5 1.5H5" />
    </svg>
    <svg
      v-if="showCheck"
      class="ci-b"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.75"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M3 8.5 6.5 12 13 4.5" />
    </svg>
  </span>
</template>
