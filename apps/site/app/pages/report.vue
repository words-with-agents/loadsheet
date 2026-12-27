<script setup lang="ts">
import { useLoadsheet } from "@loadsheet/ui/state";
import ReportShell from "@loadsheet/ui/views/ReportShell.vue";

// The report and its fixes render only in the browser: a shared report lives in the URL fragment, never on the server.
const loadsheet = useLoadsheet();
if (
  loadsheet.isExample.value &&
  !loadsheet.linkError.value &&
  !loadsheet.report.value.sheet.length
) {
  const getExampleReport = await import("@loadsheet/ui/examples").then((m) => m.getExampleReport);
  if (
    loadsheet.isExample.value &&
    !loadsheet.linkError.value &&
    !loadsheet.report.value.sheet.length
  ) {
    loadsheet.report.value = getExampleReport();
  }
}
</script>

<template>
  <ReportShell />
</template>
