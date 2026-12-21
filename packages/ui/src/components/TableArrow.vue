<script setup lang="ts">
defineProps<{ down?: boolean }>();
</script>

<template>
  <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
    <path
      :d="down ? 'M2.5 4.5 6 8l3.5-3.5' : 'M4.5 2.5 8 6 4.5 9.5'"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
  </svg>
</template>
