<script setup lang="ts">
import "@loadsheet/ui/styles.css";
import Overlays from "@loadsheet/ui/components/Overlays.vue";
</script>

<template>
  <!-- loadsheet's scope root: its styles and the kit's apply only inside, so docs pages keep their own theme. -->
  <div class="ui-sdk loadsheet">
    <slot />
    <Overlays />
  </div>
</template>
