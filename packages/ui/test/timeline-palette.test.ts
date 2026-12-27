// @vitest-environment happy-dom
import { expect, it, vi } from "vite-plus/test";
import { readPalette } from "../src/lib/timeline";

it("creates all 15 swatches before reading colours and reuses them across themes", () => {
  const probe = document.createElement("i");
  let theme = "light";
  const reads = vi.fn((el: HTMLElement) => {
    expect(probe.childElementCount).toBe(15);
    return { color: theme + el.style.color, getPropertyValue: () => "" };
  });
  vi.stubGlobal("getComputedStyle", reads);
  try {
    const light = readPalette(probe);
    expect(light.fg).toBe("lightvar(--foreground)");
    expect(light.group).toBe(light.onAcc);
    expect(light.line2).toBe(light.idle);
    expect(reads).toHaveBeenCalledTimes(16);
    const nodes = [...probe.children];
    theme = "dark";
    const dark = readPalette(probe);
    expect(dark.fg).toBe("darkvar(--foreground)");
    expect(dark.harness.codex).toBe("darkvar(--logo-codex)");
    expect(nodes.every((node, i) => node === probe.children[i])).toBe(true);
    expect(dark.sans).toBe("system-ui, sans-serif");
  } finally {
    vi.unstubAllGlobals();
  }
});
