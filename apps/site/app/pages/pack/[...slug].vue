<script setup lang="ts">
import type { Report } from "@loadsheet/schema/report";
import type { PackError } from "@loadsheet/ui/report";
import Pack from "@loadsheet/ui/views/Pack.vue";

definePageMeta({ name: "pack" });

const route = useRoute();
/** `owner/repo[/dir]`, one route segment per folder. */
const source = computed(() => [route.params.slug ?? []].flat().filter(Boolean).join("/"));
// The server reads the pack while it renders the page, so its skills and descriptions are in the HTML.
const {
  data: response,
  status,
  error,
  refresh,
} = await useFetch<Report>("/api/resolve", {
  query: { source },
  // On client navigation, show the next pack’s loading state while its report arrives.
  lazy: true,
});
const data = computed(() => (status.value === "success" ? response.value : undefined));
const pack = computed(() =>
  data.value ? { report: data.value, title: source.value.split("/").at(-1)! } : undefined,
);
const failure = computed<PackError | undefined>(() => {
  const e = error.value;
  if (!e) return undefined;
  const code = e.status === 429 ? "rate-limited" : (e.data?.data?.code ?? "unknown");
  return { code, message: e.data?.message ?? e.message };
});

const tokens = computed(() =>
  data.value?.sheet[0]?.lines.reduce((n, l) => n + l.tokens.value, 0).toLocaleString("en-US"),
);
const skills = computed(() => data.value?.sheet[0]?.lines.length ?? 0);
const description = computed(() =>
  data.value
    ? `${source.value} adds ${tokens.value} tokens to every agent session through ${skills.value} skills. See what each skill costs in context before you install it.`
    : undefined,
);
useSeoMeta({
  title: () => `${source.value}: what each skill costs in context · loadsheet`,
  description,
  ogTitle: () =>
    data.value ? `${source.value}: ${tokens.value} tokens in every session` : undefined,
  ogDescription: description,
  // A source GitHub couldn't serve isn't a page worth indexing.
  robots: () => (failure.value ? "noindex" : undefined),
});
if (import.meta.server) {
  if (failure.value) setResponseStatus(useRequestEvent()!, error.value!.status ?? 500);
  else if (data.value)
    useResponseHeader("cache-control").value = "public, max-age=300, stale-while-revalidate=600";
}
</script>

<template>
  <Pack :pack :pending="status === 'pending'" :error="failure" @retry="refresh()" />
</template>
