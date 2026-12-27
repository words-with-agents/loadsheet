import { useTimeoutFn } from "@vueuse/core";
import { reactive, ref } from "vue";

/** Flips on the first toast so Overlays can keep `@ui-sdk/vue/toast` off the initial bundle. */
export const toastsActive = ref(false);
let toastModule: Promise<typeof import("@ui-sdk/vue/toast")> | undefined;
export const loadToast = () => (toastModule ??= import("@ui-sdk/vue/toast"));

/** Copy confirmations are short, so their toast is too. */
export const say = (text: string) => {
  toastsActive.value = true;
  void loadToast().then(({ toast }) => toast(text, { duration: 1800 }));
};
/** The key of whatever was copied last, for 1.5s, so its button can show a check. */
export const copied = reactive({ key: "" });

/** On disk or when clipboard access is denied, send plain text without laying out a long prompt. */
function legacyCopy(text: string) {
  const result = { written: false };
  function transfer(event: ClipboardEvent) {
    if (!event.clipboardData) return;
    event.clipboardData.setData("text/plain", text);
    event.preventDefault();
    result.written = true;
  }
  document.addEventListener("copy", transfer);
  try {
    if (document.execCommand("copy") && result.written) return true;
  } finally {
    document.removeEventListener("copy", transfer);
  }

  const focus = document.activeElement;
  const field = document.createElement("textarea");
  field.style.cssText =
    "position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;white-space:pre;contain:strict;pointer-events:none";
  field.value = text;
  document.body.append(field);
  try {
    field.select();
    return document.execCommand("copy");
  } finally {
    field.remove();
    if (focus instanceof HTMLElement) focus.focus({ preventScroll: true });
  }
}

const forget = useTimeoutFn(() => (copied.key = ""), 1500, { immediate: false });
export async function copy(text: string, said = "Copied", key = text) {
  let written = false;
  if (location.protocol !== "file:" && "clipboard" in navigator) {
    try {
      await navigator.clipboard.writeText(text);
      written = true;
    } catch {
      // The browser can deny clipboard access even on a secure page.
    }
  }
  if (!written) {
    try {
      written = legacyCopy(text);
    } catch {
      // Some browsers also disable execCommand.
    }
    if (!written) return say("Couldn’t copy");
  }
  say(said);
  copied.key = key;
  forget.start();
}

export const tip = reactive({ html: "", x: 0, y: 0, on: false });
/** Shows the tip at a point: the pointer's, or one beside an element. */
export function showTip(e: { clientX: number; clientY: number }, html: string) {
  tip.html = html;
  tip.x = Math.min(e.clientX + 14, innerWidth - 250);
  tip.y = e.clientY + 16;
  tip.on = true;
}
export const hideTip = () => (tip.on = false);
/** Shows the tip at the bottom right of the element the event came from, for focus, which has no pointer. */
export function tipBeside(e: Event, html: string) {
  const at = (e.target as Element).getBoundingClientRect(); // the event comes from an element's listener
  showTip({ clientX: at.right, clientY: at.bottom }, html);
}

/**
  Enter or Space on a focusable element that isn't a button does what a click does. A key pressed on a link or button
  inside it stays that control's.
*/
export function onKey(e: KeyboardEvent, go: () => void) {
  if ((e.key !== "Enter" && e.key !== " ") || e.target !== e.currentTarget) return;
  e.preventDefault();
  go();
}

export const esc = (s: string) =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
