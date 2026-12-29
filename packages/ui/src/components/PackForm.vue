<script setup lang="ts">
import { ref, useTemplateRef } from "vue";
import { useRouter } from "vue-router";
import { packRoute, packSlug } from "../lib/format";

const props = defineProps<{ initialUrl?: string }>();
const router = useRouter();
const url = ref(props.initialUrl ?? "");
const field = useTemplateRef<HTMLInputElement>("field");
const invalid = ref(false);

function check() {
  const slug = packSlug(url.value);
  if (!slug) {
    invalid.value = true;
    field.value?.focus();
    return;
  }
  router.push(packRoute(slug));
}
</script>

<template>
  <form class="pack" @submit.prevent="check">
    <label for="pack-url">GitHub skill pack (default branch)</label>
    <div class="pack-row">
      <input
        id="pack-url"
        ref="field"
        v-model="url"
        class="inp"
        placeholder="owner/repo"
        spellcheck="false"
        autocomplete="off"
        autocapitalize="none"
        :aria-invalid="invalid || undefined"
        :aria-describedby="invalid ? 'pack-error' : undefined"
        @input="invalid = false"
      />
      <button type="submit" data-slot="button" data-variant="solid" data-size="lg">
        Check tokens
      </button>
    </div>
    <p v-if="invalid" id="pack-error" role="alert">
      Enter a GitHub repository URL or a name like <code>mattpocock/skills</code>.
    </p>
  </form>
</template>
