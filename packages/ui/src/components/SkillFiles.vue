<script setup lang="ts">
import { Tree } from "@ui-sdk/vue/tree";
import { computed, onMounted, reactive, ref, watch } from "vue";
import SkillTreeRows, { type FileNode } from "./SkillTreeRows.vue";
import { fmt } from "../lib/format";
import { FRONT_MATTER, type FileSource, type SourceFile } from "../lib/skills";

/**
  A file tree beside the file picked in it. `source` says where the files come from: a pack's repository on GitHub
  (`packSource`), whose texts load when a file opens, or one skill's folder that `loadsheet --ui` read from disk
  (`folderSource`), whose texts came with the list.
*/
const props = defineProps<{ source: FileSource }>();

/** Larger files are not fetched. */
const MAX_TEXT = 256 * 1024;

const byPath = computed(() => new Map(props.source.files.map((f) => [f.path, f])));
const skillAt = computed(() => new Map(props.source.skills.map((s) => [s.dir, s])));
const skillMd = (dir: string) => (dir ? `${dir}/SKILL.md` : "SKILL.md");

const tree = computed<FileNode[]>(() => {
  const root: FileNode[] = [];
  const dirs = new Map<string, FileNode & { children: FileNode[] }>();
  for (const { path } of props.source.files) {
    const parts = path.split("/");
    let level = root;
    for (const [i, label] of parts.entries()) {
      const value = parts.slice(0, i + 1).join("/");
      if (i === parts.length - 1) {
        level.push({ value, label });
        break;
      }
      let dir = dirs.get(value);
      if (!dir) {
        const s = skillAt.value.get(value);
        dir = {
          value,
          label,
          children: [],
          ...(s ? { skill: { tokens: s.tokens, long: s.long } } : {}),
        };
        dirs.set(value, dir);
        level.push(dir);
      }
      level = dir.children;
    }
  }
  // Folders first, then files, as an editor lists them.
  const order = (ns: FileNode[]) => {
    ns.sort(
      (a, b) => Number(!!b.children) - Number(!!a.children) || a.label.localeCompare(b.label),
    );
    for (const n of ns) if (n.children) order(n.children);
    return ns;
  };
  return order(root);
});

const value = ref<string | null>(null);
const expanded = ref<string[]>([]);
const shown = ref<string | null>(null);
function open(path: string) {
  const parts = path.split("/");
  const up = parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/"));
  expanded.value = [...new Set([...expanded.value, ...up])];
  value.value = path;
  shown.value = path;
}
watch(
  () => props.source.id,
  () => {
    expanded.value = [];
    if (props.source.first) open(props.source.first);
  },
  { immediate: true },
);
// Picking a skill's folder shows its SKILL.md.
watch(value, (v) => {
  if (!v) return;
  if (byPath.value.has(v)) shown.value = v;
  else if (byPath.value.has(skillMd(v))) shown.value = skillMd(v);
});

const file = computed(() => (shown.value ? byPath.value.get(shown.value) : undefined));
const skill = computed(() => props.source.skills.find((s) => s.main === shown.value));

type Text = { state: "loading" } | { state: "ok"; text: string } | { state: "failed" };
const texts = reactive(new Map<string, Text>());
const keyOf = (path: string) => `${props.source.id}\n${path}`;
async function load(path: string) {
  const key = keyOf(path);
  if (texts.has(key) || !props.source.load) return;
  texts.set(key, { state: "loading" });
  try {
    texts.set(key, { state: "ok", text: await props.source.load(path) });
  } catch {
    texts.set(key, { state: "failed" });
  }
}
const readable = (f: SourceFile) =>
  !f.binary && (f.text !== undefined || (!!props.source.load && f.size <= MAX_TEXT));
// Text loads only in the browser; the server renders the tree and the header.
const mounted = ref(false);
onMounted(() => (mounted.value = true));
watch(
  [file, mounted],
  ([f, on]) => {
    if (on && f && f.text === undefined && readable(f)) load(f.path);
  },
  { immediate: true },
);
const text = computed<Text | undefined>(() => {
  const f = file.value;
  if (!f) return undefined;
  return f.text !== undefined ? { state: "ok", text: f.text } : texts.get(keyOf(f.path));
});
const away = computed(() => (shown.value ? props.source.away?.(shown.value) : undefined));

/** SKILL.md's front matter is the part every session reads; the rest loads when the skill runs. */
const parts = computed(() => {
  const t = text.value?.state === "ok" ? text.value.text : "";
  const m = skill.value && t.match(FRONT_MATTER);
  return m ? { head: m[0], body: t.slice(m[0].length) } : { head: "", body: t };
});
/** Past the source's limit the folder holds more files than it lists, so the count is a floor. */
const count = computed(() => {
  const n = props.source.files.length;
  return props.source.more ? `${fmt(n)}+` : fmt(n);
});
const size = (n: number) => (n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`);
</script>

<template>
  <div class="sk-fb">
    <div class="sk-side">
      <div class="sk-side-h muted"><span>Files</span><span class="num">{{ count }}</span></div>
      <Tree
        v-model:value="value"
        v-model:expanded="expanded"
        :items="tree"
        :aria-label="source.label"
        class="sk-tree"
      >
        <SkillTreeRows :items="tree" />
      </Tree>
    </div>
    <div class="sk-view">
      <div class="sk-view-h">
        <span class="mono">{{ shown }}</span>
        <span class="grow" />
        <template v-if="skill">
          <span v-if="skill.long" class="chip sk-warn">long description</span>
          <span class="chip">{{
            skill.tokens || !source.slashOnly
              ? `${fmt(skill.tokens)} tokens every session`
              : "slash-only, 0 tokens"
          }}</span>
        </template>
        <span v-if="file" class="muted num sk-small">{{ size(file.size) }}</span>
      </div>
      <p v-if="file && !readable(file)" class="sk-empty muted">
        {{ file.binary ? "Not a text file." : "Too large to show here." }}
        <a v-if="away" class="sk-lnk" :href="away.href">{{ away.label }}</a>
      </p>
      <p v-else-if="text?.state === 'failed'" class="sk-empty muted">
        {{ source.failed }}
        <a v-if="away" class="sk-lnk" :href="away.href">{{ away.label }}</a>
      </p>
      <p v-else-if="text?.state !== 'ok'" class="sk-empty muted">{{ source.loading }}</p>
      <pre
        v-else
        class="sk-code"
      ><span v-if="parts.head" class="sk-fm">{{ parts.head }}</span>{{ parts.body }}</pre>
    </div>
  </div>
</template>
