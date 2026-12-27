<script setup lang="ts">
import "#build/docs/docs.css";
import "#vitehub-ui-styles";
import "comark-code/style.css";
import DocsLayout from "#docs-base-layout";
</script>

<template>
  <UApp>
    <DocsLayout>
      <slot />
    </DocsLayout>
  </UApp>
</template>
