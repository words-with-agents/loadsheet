<script setup lang="ts">
import "#build/docs/docs.css";
import "#vitehub-ui-styles";
</script>

<template>
  <UApp>
    <DocsAppShell layout>
      <UMain>
        <slot />
      </UMain>
    </DocsAppShell>
  </UApp>
</template>
