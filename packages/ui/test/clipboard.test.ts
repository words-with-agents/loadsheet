// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vite-plus/test";
import { copied, copy } from "../src/lib/ui";

afterEach(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, "execCommand");
});

it("copies plain text directly through the copy event after a denied clipboard write", async () => {
  vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
  const clipboardData = new DataTransfer();
  const event = new ClipboardEvent("copy", { cancelable: true, clipboardData });
  const exec = vi.fn(() => !document.dispatchEvent(event));
  document.execCommand = exec;
  await copy("all fixes", "Copied", "prompt");
  expect(clipboardData.getData("text/plain")).toBe("all fixes");
  expect(copied.key).toBe("prompt");
  expect(exec).toHaveBeenCalledTimes(1);
  const later = new ClipboardEvent("copy", { cancelable: true, clipboardData });
  expect(document.dispatchEvent(later)).toBe(true);
});

it("isolates the selected text and restores focus when no copy event arrives", async () => {
  vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
  const button = document.body.appendChild(document.createElement("button"));
  button.focus();
  let selected: HTMLTextAreaElement | null = null;
  document.execCommand = () => {
    selected = document.querySelector("textarea");
    return !!selected;
  };
  try {
    await copy("some text");
    expect(selected).toMatchObject({ value: "some text", isConnected: false });
    expect(document.activeElement).toBe(button);
    expect(copied.key).toBe("some text");
  } finally {
    button.remove();
  }
});
