<script setup lang="ts">
import { packTotals } from "@loadsheet/ui/skills";
import SkillPack from "@loadsheet/ui/views/SkillPack.vue";
import { catalog, filesOf, plain } from "~/skills/catalog";

definePageMeta({ name: "skill-pack" });

const route = useRoute();
const slug = [route.params.slug ?? []].flat().filter(Boolean).join("/");
const pack = catalog.packs.find((p) => p.slug === slug);
const copy = catalog.copy.packs[slug];
const { data: files } = await useAsyncData(`skill-files:${slug}`, async () =>
  pack ? ((await filesOf(slug)) ?? null) : null,
);

if (pack && copy) {
  const tokens = packTotals(pack).tokens.toLocaleString("en-US");
  const description = plain(copy.what);
  useSeoMeta({
    title: `${pack.title} (${slug}): ~${tokens} listing tokens · loadsheet`,
    description,
    ogTitle: `${slug}: ~${tokens} listing tokens`,
    ogDescription: description,
  });
} else {
  useSeoMeta({ title: "No review of this pack yet · loadsheet", robots: "noindex" });
  if (import.meta.server) setResponseStatus(useRequestEvent()!, 404);
}
</script>

<template>
  <SkillPack :catalog="catalog" :files="files ?? undefined" />
</template>
