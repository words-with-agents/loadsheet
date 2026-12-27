// @vitest-environment happy-dom
import { parseReport } from "@loadsheet/schema";
import { createApp, h, nextTick } from "vue";
import { describe, expect, it } from "vite-plus/test";
import example from "../../../examples/report.example.json";
import ShareDialog from "../src/components/ShareDialog.vue";
import { shareLink } from "../src/lib/report";
import { fromShareCode } from "../src/lib/share";

const settle = async () => {
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setTimeout(r, 0));
    await nextTick();
  }
};

describe("the share dialog", () => {
  it("opens on Share with the link it makes, the report in the fragment", async () => {
    const report = parseReport(example);
    const root = document.createElement("div");
    document.body.append(root);
    const app = createApp({
      render: () =>
        h(ShareDialog, { link: () => shareLink(report, "https://loadsheet.dev/", "/report") }),
    });
    app.mount(root);

    const button = root.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!;
    expect(button.textContent).toContain("Share");
    button.click();
    await settle();

    // happy-dom has no top layer, so the content moves to <body>; a browser renders it in place
    const input = document.querySelector<HTMLInputElement>(".sh-link input")!;
    input.setSelectionRange(0, "https://loadsheet.dev/".length);
    const partial = new ClipboardEvent("copy", {
      cancelable: true,
      clipboardData: new DataTransfer(),
    });
    input.dispatchEvent(partial);
    expect(partial.defaultPrevented).toBe(false);
    expect(partial.clipboardData!.getData("text/plain")).toBe("");

    input.select();
    const event = new ClipboardEvent("copy", {
      cancelable: true,
      clipboardData: new DataTransfer(),
    });
    input.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    const copied = event.clipboardData!.getData("text/plain");
    expect(copied).toBe(await shareLink(report, "https://loadsheet.dev/", "/report"));
    expect(input.value).toBe(copied.slice(0, 256) + "…");
    document.querySelector<HTMLButtonElement>(".sh-link button")!.click();
    await settle();
    expect(await navigator.clipboard.readText()).toBe(copied);
    const url = new URL(copied);
    expect(url.origin + url.pathname).toBe("https://loadsheet.dev/");
    const code = url.hash.split("r=")[1]!;
    const shared = await fromShareCode(code);
    expect(shared.sheet.length).toBe(report.sheet.length);
    expect(shared.usage).toBeUndefined();
    const lines = shared.sheet.flatMap((sheet) => sheet.lines);
    expect(lines).toContainEqual(
      expect.objectContaining({
        item: "instructions:monorepo/CLAUDE.md",
        path: "~/work/monorepo/CLAUDE.md",
      }),
    );
    expect(lines).toContainEqual(
      expect.objectContaining({
        item: "skill:commit-style",
        use: { byModel: 259, byUser: 14, lastUsed: "2026-11-23" },
      }),
    );
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Nothing is uploaded");
    expect(dialog.textContent).toContain("anyone with the link can read it");
    expect(dialog.textContent).toContain("can identify projects");
    expect(dialog.textContent).toContain("use counts and last-used dates");
    expect(dialog.textContent).toContain("project activity and chat history");
    app.unmount();
    root.remove();
  });
});
