<script setup lang="ts">
import type { SkillFiles } from "@loadsheet/ui";
import { packTotals } from "@loadsheet/ui/skills";
import SkillPack from "@loadsheet/ui/views/SkillPack.vue";
import { catalog, filesOf, plain } from "~/skills/catalog";

definePageMeta({ name: "skill-pack" });

const route = useRoute();
const slug = computed(() => [route.params.slug ?? []].flat().filter(Boolean).join("/"));
const pack = computed(() => catalog.packs.find((p) => p.slug === slug.value));
const copy = computed(() => catalog.copy.packs[slug.value]);

useSeoMeta({
  title: () => {
    if (!pack.value || !copy.value) return "No review of this pack yet · loadsheet";
    const tokens = packTotals(pack.value).tokens.toLocaleString("en-US");
    return `${pack.value.title} (${slug.value}): ~${tokens} listing tokens · loadsheet`;
  },
  description: () => (pack.value && copy.value ? plain(copy.value.what) : undefined),
  ogTitle: () => {
    if (!pack.value || !copy.value) return undefined;
    const tokens = packTotals(pack.value).tokens.toLocaleString("en-US");
    return `${slug.value}: ~${tokens} listing tokens`;
  },
  ogDescription: () => (pack.value && copy.value ? plain(copy.value.what) : undefined),
  robots: () => (pack.value && copy.value ? undefined : "noindex"),
});
if (import.meta.server && (!pack.value || !copy.value)) setResponseStatus(useRequestEvent()!, 404);

const files = shallowRef<SkillFiles | undefined>(
  pack.value ? await filesOf(slug.value) : undefined,
);
watch(slug, async (nextSlug) => {
  const nextPack = catalog.packs.find((p) => p.slug === nextSlug);
  const loaded = nextPack ? await filesOf(nextSlug) : undefined;
  if (slug.value === nextSlug) files.value = loaded;
});
</script>

<template>
  <SkillPack :catalog="catalog" :files />
</template>
