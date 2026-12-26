<script setup lang="ts">
import "#build/docs/docs.css";
import "#vitehub-ui-styles";
import DocsLayout from "#docs-base-layout";
</script>

<template>
  <UApp>
    <DocsLayout>
      <slot />
    </DocsLayout>
  </UApp>
</template>
