<script setup lang="ts">
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/vue/dialog";
import { ref, useTemplateRef } from "vue";
import { copied, copy } from "../lib/ui";
import CopyIcon from "./CopyIcon.vue";

/**
  The header's Share button and the dialog it opens: what a shared link holds and leaves out, and the link to copy.
  `link` makes the link when the dialog opens, through `shareLink`, so the dialog says what that function does: the
  report is compressed into the fragment, which no server receives, and `shareableReport` decides what goes in.
*/
const props = defineProps<{ link: () => Promise<string> }>();

// A plain kit button opens it, not DialogTrigger, so it takes app.css's button sizes; the dialog still hands focus
// back to it on close.
const open = ref(false);
const url = ref("");
const copyButton = ref<HTMLButtonElement>();
// The link is made first, so the dialog opens on an enabled "Copy link" and focus can start there.
async function show() {
  url.value = await props.link();
  open.value = true;
}
const input = useTemplateRef<HTMLInputElement>("input");
const selectAll = () => input.value?.select();
function copySelection(event: ClipboardEvent) {
  const field = input.value;
  if (!field || field.selectionStart !== 0 || field.selectionEnd !== field.value.length) return;
  if (!event.clipboardData) return;
  event.clipboardData.setData("text/plain", url.value);
  event.preventDefault();
}
</script>

<template>
  <button
    type="button"
    data-slot="button"
    data-size="sm"
    class="share"
    aria-haspopup="dialog"
    @click="show"
  >
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M8 10V2.25M5 5.25l3-3 3 3" />
      <path
        d="M5.5 7.25H4.25a1 1 0 0 0-1 1v4.5a1 1 0 0 0 1 1h7.5a1 1 0 0 0 1-1v-4.5a1 1 0 0 0-1-1H10.5"
      />
    </svg>
    Share
  </button>
  <Dialog v-model:open="open">
    <DialogBackdrop />
    <DialogContent class="share-dialog" :initial-focus="() => copyButton ?? null">
      <div data-slot="stack">
        <DialogTitle>Share this report</DialogTitle>
        <DialogDescription
          >Nothing is uploaded. The report is compressed into the link, after the <code>#</code>,
          and browsers never send that part to a server.</DialogDescription
        >
      </div>
      <dl class="sh-what">
        <dt>In the link</dt>
        <dd>
          Setup item names and paths, token costs, use counts and last-used dates, suggested fixes
          (including paths and commands), machine names and harness versions. Names and paths can
          identify projects.
        </dd>
        <dt>Left out</dt>
        <dd>
          Item descriptions, project activity and chat history (including titles), and auto memory.
        </dd>
      </dl>
      <p class="sh-note">It’s compressed, not encrypted: anyone with the link can read it.</p>
      <div class="sh-link">
        <input
          ref="input"
          class="inp"
          readonly
          :value="url.length > 256 ? url.slice(0, 256) + '…' : url"
          @copy="copySelection"
          aria-label="Share link"
          spellcheck="false"
          @focus="selectAll"
        />
        <button
          ref="copyButton"
          type="button"
          data-slot="button"
          data-variant="solid"
          :disabled="!url"
          @click="copy(url, 'Link copied', 'share')"
        >
          <CopyIcon link :done="copied.key === 'share'" />{{
            copied.key === "share" ? "Copied" : "Copy link"
          }}
        </button>
      </div>
      <DialogClose data-variant="ghost" aria-label="Close">
        <svg
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          stroke-width="1.5"
          stroke-linecap="round"
          aria-hidden="true"
        >
          <path d="m4 4 8 8M12 4l-8 8" />
        </svg>
      </DialogClose>
    </DialogContent>
  </Dialog>
</template>
