import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { COPY, fill } from "../src/lib/wrapped/copy";
import { type ShareInput, mountShareModal } from "../src/lib/wrapped/share-modal";
import { intents } from "../src/lib/wrapped/share-modal/session";

const noop = () => {};

const input: ShareInput = {
  days: 30,
  tokens: 12_345_678,
  usd: 1234.5,
  topModel: { name: "Opus 5.5", share: 0.62, logo: null },
  setup: {
    harness: "Claude Code",
    unusedSkills: 7,
    installedSkills: 40,
    backPerChat: 12_500,
    favoriteSkill: { name: "review", uses: 1234 },
  },
  heat: Array.from({ length: 7 }, (_, d) => Array.from({ length: 24 }, (_, h) => (d * h) % 9)),
  hoursPerDay: 6,
  agentTime: "212 days",
};

/** A canvas context that writes every call and assignment down, so a drawing can be compared op by op. */
function recorder() {
  const ops: string[] = [];
  const own: Record<string, unknown> = {};
  const context = new Proxy(own, {
    has: () => true,
    set(_, key, value) {
      ops.push(`${String(key)}=${String(value)}`);
      own[String(key)] = value;
      return true;
    },
    get(_, key) {
      const name = String(key);
      if (name in own) return own[name];
      if (name === "measureText") return (text: string) => ({ width: text.length * 7 });
      return (...args: unknown[]) => {
        ops.push(
          `${name}(${args.map((a) => (a instanceof FakePath ? `path:${a.d}` : String(a))).join(",")})`,
        );
      };
    },
  });
  return { context, ops };
}

class FakePath {
  constructor(readonly d: string) {}
}
class FakeElement {
  closest(_selector: string): unknown {
    return null;
  }
}
class FakeHtml extends FakeElement {
  focus = vi.fn();
}
class FakeSvg extends FakeElement {}
class FakeInput extends FakeElement {
  name = "";
  value = "";
  checked = false;
  dataset: Record<string, string> = {};
  type = "checkbox";
  offsetParent: unknown = {};
  focus = vi.fn();
}

function setup(data: ShareInput = input, copy: typeof COPY.share = COPY.share, thumbs = false) {
  const { context, ops } = recorder();
  const blobs: BlobCallback[] = [];
  const tabStops: FakeInput[] = [];
  const stubs = new Map<string, Record<string, unknown>>();
  const stub = (selector: string) => {
    let el = stubs.get(selector);
    if (!el) {
      el = {
        innerHTML: "",
        textContent: "",
        hidden: selector === ".lss-popover",
        dataset: {},
        classList: { add: noop, remove: noop, toggle: noop },
        setAttribute: noop,
        focus: noop,
      };
      stubs.set(selector, el);
    }
    return el;
  };
  const paints: string[] = [];
  const canvas = {
    getContext(this: { dataset?: { thumb: string } }) {
      paints.push(this.dataset?.thumb ?? "main");
      return context;
    },
    toBlob: (callback: BlobCallback) => blobs.push(callback),
  };
  const listeners: Record<string, (e: unknown) => void> = {};
  const events: string[] = [];
  const root = {
    innerHTML: "",
    hidden: true,
    tabIndex: 0,
    style: {} as Record<string, string>,
    classList: { add: noop },
    setAttribute: noop,
    focus: noop,
    querySelector: (selector: string) => (selector === ".lss-canvas" ? canvas : stub(selector)),
    querySelectorAll: (selector: string) =>
      selector.startsWith("button")
        ? tabStops
        : thumbs && selector === "[data-thumb]"
          ? ["overview", "setup", "rhythm"].map((thumb) => ({ ...canvas, dataset: { thumb } }))
          : [],
    addEventListener: (type: string, fn: (e: unknown) => void) => (listeners[type] = fn),
    dispatchEvent: (e: Event) => events.push(e.type),
    replaceChildren: noop,
  };
  const modal = mountShareModal(root as unknown as HTMLElement, data, copy);
  return { modal, root, ops, paints, blobs, stub, listeners, events, tabStops };
}

// FNV-1a over the text: enough to tell two renders apart, and runs where node:crypto doesn't
const fnv = (s: string) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, "0");
};
const digest = (ops: string[]) => fnv(ops.join("\n"));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", { setTimeout, open: vi.fn() });
  vi.stubGlobal("Path2D", FakePath);
  vi.stubGlobal("Element", FakeElement);
  vi.stubGlobal("HTMLInputElement", FakeInput);
  vi.stubGlobal("HTMLElement", FakeHtml);
  vi.stubGlobal("SVGElement", FakeSvg);
  const keydown: { fn?: (e: unknown) => void } = {};
  vi.stubGlobal("document", {
    activeElement: null,
    addEventListener: (_: string, fn: (e: unknown) => void) => (keydown.fn = fn),
    removeEventListener: (_: string, fn: unknown) => {
      if (keydown.fn === fn) keydown.fn = undefined;
    },
    keydown,
    fonts: { load: () => Promise.resolve(), ready: Promise.resolve() },
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the share dialog's drawing", () => {
  it("defers canvas drawing and PNG encoding until open, ready, draw, or png", async () => {
    const first = setup(input, COPY.share, true);
    await vi.advanceTimersByTimeAsync(500);
    expect(first.ops).toEqual([]);
    expect(first.blobs).toEqual([]);

    first.modal.open();
    await first.modal.ready;
    await vi.advanceTimersByTimeAsync(500);
    expect(first.paints).toEqual(["overview", "setup", "rhythm"]);
    expect(first.blobs).toHaveLength(0);
    const opsAfterOpen = first.ops.length;
    first.modal.close();
    first.modal.open();
    expect(first.ops.length).toBe(opsAfterOpen);
    first.modal.destroy();

    const viaPng = setup(input, COPY.share, true);
    expect(viaPng.ops).toEqual([]);
    viaPng.modal.select("missing");
    const pending = viaPng.modal.png();
    expect(viaPng.ops.length).toBeGreaterThan(0);
    expect(viaPng.blobs).toHaveLength(1);
    const blob = new Blob(["png"]);
    viaPng.blobs[0]!(blob);
    await expect(pending).resolves.toBe(blob);
    viaPng.modal.destroy();

    const viaDraw = setup(input, COPY.share, true);
    expect(viaDraw.ops).toEqual([]);
    viaDraw.modal.draw();
    expect(viaDraw.ops.length).toBeGreaterThan(0);
    viaDraw.modal.destroy();
  });

  it("paints every card, with its items on and off, the same way", async () => {
    const hashes: Record<string, string> = {};
    const { modal, ops } = setup();
    await modal.ready;
    for (const tpl of ["overview", "setup", "rhythm"] as const) {
      ops.length = 0;
      modal.select(tpl);
      void modal.png();
      hashes[tpl] = digest(ops);
    }
    modal.state.show.days = false;
    modal.state.show.hours = false;
    modal.state.show.favorite = false;
    modal.select("rhythm");
    ops.length = 0;
    modal.draw();
    void modal.png();
    hashes["rhythm, hours off"] = digest(ops);
    modal.select("setup");
    ops.length = 0;
    modal.draw();
    void modal.png();
    hashes["setup, favorite off"] = digest(ops);
    modal.destroy();
    expect(hashes).toMatchInlineSnapshot(`
      {
        "overview": "450572ed",
        "rhythm": "ef7df120",
        "rhythm, hours off": "929b3d8c",
        "setup": "3c754275",
        "setup, favorite off": "3c637dff",
      }
    `);
  });

  it("paints every thumbnail on the first selection before opening", () => {
    const { modal, ops } = setup(input, COPY.share, true);
    modal.select("setup");
    void modal.png();
    expect(ops.filter((o) => o.startsWith("setTransform("))).toEqual([
      "setTransform(0.6,0,0,0.6,0,0)",
      "setTransform(0.6,0,0,0.6,0,0)",
      "setTransform(0.6,0,0,0.6,0,0)",
      "setTransform(2,0,0,2,0,0)",
    ]);
    expect(digest(ops)).toMatchInlineSnapshot(`"3f79c6e8"`);
    modal.destroy();
  });

  it("only repaints the selected thumbnail when its items change", async () => {
    const { modal, paints, listeners } = setup(input, COPY.share, true);
    await modal.ready;
    expect(paints).toEqual(["overview", "setup", "rhythm"]);
    paints.length = 0;
    const radio = Object.assign(new FakeInput(), { name: "lss-tpl", value: "setup" });
    listeners.change!({ target: radio });
    expect(paints).toEqual([]);
    const first = modal.png();
    expect(modal.png()).toBe(first);
    expect(paints).toEqual(["main"]);
    paints.length = 0;
    const toggle = Object.assign(new FakeInput(), { dataset: { item: "back" }, checked: false });
    listeners.change!({ target: toggle });
    expect(paints).toEqual(["setup"]);
    expect(modal.png()).not.toBe(first);
    expect(paints).toEqual(["setup", "main"]);
    modal.destroy();
  });

  it("paints a hatched block when no tile is on", async () => {
    const { modal, ops } = setup({ ...input, usd: null, topModel: null, setup: null, heat: null });
    await modal.ready;
    expect(modal.templates).toEqual(["overview"]);
    void modal.png();
    expect(ops.filter((o) => o.startsWith("fillText(")).join("|")).toMatchInlineSnapshot(
      `"fillText(loadsheet,90,70)|fillText(wrapped,160,70)|fillText($,68,609)|fillText(npx loadsheet wrapped,82,609)|fillText(loadsheet.dev,269,608)|fillText(12.3M,42,262)|fillText(tokens,48,324)|fillText(in 30 days,97,324)"`,
    );
    ops.length = 0;
    modal.draw();
    void modal.png();
    expect(digest(ops)).toMatchInlineSnapshot(`"21ff16d2"`);
    modal.destroy();
  });

  it("writes the card's text in the order it draws it", async () => {
    const { modal, ops } = setup();
    await modal.ready;
    const texts: Record<string, string[]> = {};
    for (const tpl of ["overview", "setup", "rhythm"] as const) {
      ops.length = 0;
      modal.select(tpl);
      void modal.png();
      texts[tpl] = ops
        .filter((o) => o.startsWith("fillText("))
        .map((o) => o.replace(/,[-\d.]+,[-\d.]+\)$/, ")"));
    }
    modal.destroy();
    expect(texts).toMatchInlineSnapshot(`
      {
        "overview": [
          "fillText(loadsheet)",
          "fillText(wrapped)",
          "fillText($)",
          "fillText(npx loadsheet wrapped)",
          "fillText(loadsheet.dev)",
          "fillText(12.3M)",
          "fillText(tokens)",
          "fillText(in 30 days)",
          "fillText($1,235)",
          "fillText(at API prices)",
          "fillText(Opus 5.5)",
          "fillText(62% of tokens)",
        ],
        "rhythm": [
          "fillText(loadsheet)",
          "fillText(wrapped)",
          "fillText($)",
          "fillText(npx loadsheet wrapped)",
          "fillText(loadsheet.dev)",
          "fillText(6)",
          "fillText(hours of the day)",
          "fillText(your agents ran)",
          "fillText(212 days)",
          "fillText(of agent work, added up)",
          "fillText(Mon)",
          "fillText(Tue)",
          "fillText(Wed)",
          "fillText(Thu)",
          "fillText(Fri)",
          "fillText(Sat)",
          "fillText(Sun)",
          "fillText(00)",
          "fillText(06)",
          "fillText(12)",
          "fillText(18)",
        ],
        "setup": [
          "fillText(loadsheet)",
          "fillText(wrapped)",
          "fillText($)",
          "fillText(npx loadsheet wrapped)",
          "fillText(loadsheet.dev)",
          "fillText(7)",
          "fillText(skills you don’t use)",
          "fillText(in Claude Code)",
          "fillText(+12.5k)",
          "fillText(tokens back in every)",
          "fillText(Claude Code chat)",
          "fillText(Favorite skill)",
          "fillText(review)",
          "fillText(1,234 uses)",
        ],
      }
    `);
  });
});

describe("the share dialog's markup", () => {
  it("escapes the copy it writes into the page and lists a card per template", () => {
    const { modal, root } = setup(input, { ...COPY.share, title: `A <b> & "q"` });
    expect(root.innerHTML).toContain(`<h2 id="lss-title">A &lt;b&gt; &amp; &quot;q&quot;</h2>`);
    for (const tpl of ["overview", "setup", "rhythm"]) {
      expect(root.innerHTML).toContain(`data-thumb="${tpl}"`);
      expect(root.innerHTML).toContain(`name="lss-tpl" value="${tpl}"`);
    }
    expect(root.innerHTML).toContain(`value="overview" checked`);
    expect(modal.templates).toEqual(["overview", "setup", "rhythm"]);
  });

  it("leaves out the cards that have no data", () => {
    expect(setup({ ...input, setup: null }).modal.templates).toEqual(["overview", "rhythm"]);
    expect(setup({ ...input, heat: null }).modal.templates).toEqual(["overview", "setup"]);
  });

  it("switches an item on only for what the input has", () => {
    const bare = { ...input, usd: null, topModel: null, hoursPerDay: null, agentTime: null };
    expect(setup(bare).modal.state.show).toEqual({
      days: true,
      usd: false,
      model: false,
      back: true,
      favorite: true,
      hours: false,
      agentTime: false,
    });
    const noFavorite = { ...input, setup: { ...input.setup!, favoriteSkill: null } };
    expect(setup(noFavorite).modal.state.show.favorite).toBe(false);
    expect(setup({ ...input, setup: null }).modal.state.show.back).toBe(false);
  });

  it("lists the items of the picked card, the missing ones disabled", () => {
    const { modal, stub } = setup({ ...input, usd: null });
    expect(stub("[data-items]").innerHTML).toContain(`data-item="days" checked`);
    expect(stub("[data-items]").innerHTML).toContain(`lss-row off`);
    expect(stub("[data-items]").innerHTML).toContain(`data-item="usd" disabled`);
    modal.select("setup");
    expect(stub("[data-items]").innerHTML).toContain(`data-item="favorite" checked`);
    expect(stub("[data-items]").innerHTML).not.toContain(`data-item="days"`);
  });
});

describe("the share dialog's post text", () => {
  it("never carries a number from the card", () => {
    const text = fill(COPY.share.post, { cmd: "npx loadsheet wrapped" });
    expect(intents(COPY.share).x).toContain(encodeURIComponent(text));
    expect(text).not.toMatch(/\d/);
  });

  it("builds each network's compose link", () => {
    const text = fill(COPY.share.post, { cmd: "npx loadsheet wrapped" });
    const site = "https://loadsheet.dev/wrapped";
    expect(intents(COPY.share)).toEqual({
      x: `https://x.com/intent/tweet?text=${encodeURIComponent(text)}&url=${encodeURIComponent(site)}`,
      bluesky: `https://bsky.app/intent/compose?text=${encodeURIComponent(`${text} ${site}`)}`,
      linkedin: `https://www.linkedin.com/feed/?shareActive=true&text=${encodeURIComponent(`${text} ${site}`)}`,
    });
  });
});

describe("the share dialog's events", () => {
  const press = (key: string, extra: Record<string, unknown> = {}) => ({
    key,
    shiftKey: false,
    preventDefault: noop,
    ...extra,
  });

  it("closes on the scrim and on Escape, and hands the focus back", () => {
    const { modal, root, listeners, events } = setup();
    const keydown = (document as unknown as { keydown: { fn: (e: unknown) => void } }).keydown;
    const focus = vi.fn();
    Object.assign(document, { activeElement: Object.assign(new FakeHtml(), { focus }) });
    expect(root.hidden).toBe(true);
    keydown.fn(press("Escape"));
    expect(events).toEqual([]);
    modal.open();
    expect(root.hidden).toBe(false);
    listeners.click!({ target: root });
    expect(root.hidden).toBe(true);
    expect(events).toEqual(["share:close"]);
    expect(focus).toHaveBeenCalledTimes(1);
    modal.open();
    keydown.fn(press("Escape"));
    expect(root.hidden).toBe(true);
    expect(events).toEqual(["share:close", "share:close"]);
  });

  it("closes the items popover before it closes the dialog", () => {
    const { modal, root, stub, listeners } = setup();
    modal.open();
    const items = new FakeElement();
    items.closest = (selector) =>
      selector === "[data-act]" ? { dataset: { act: "items" } } : null;
    listeners.click!({ target: items });
    expect(stub(".lss-popover").hidden).toBe(false);
    const keydown = (document as unknown as { keydown: { fn: (e: unknown) => void } }).keydown;
    keydown.fn(press("Escape"));
    expect(stub(".lss-popover").hidden).toBe(true);
    expect(root.hidden).toBe(false);
  });

  it("keeps Tab inside the dialog, skipping hidden controls and unchecked radios", () => {
    const { modal, root, tabStops } = setup();
    const keydown = (document as unknown as { keydown: { fn: (e: unknown) => void } }).keydown;
    const [first, hiddenButton, unchecked, last] = [0, 1, 2, 3].map(() => new FakeInput());
    Object.assign(hiddenButton!, { offsetParent: null });
    Object.assign(unchecked!, { type: "radio", checked: false });
    tabStops.push(first!, hiddenButton!, unchecked!, last!);
    modal.open();
    const tab = (shiftKey: boolean) => {
      const preventDefault = vi.fn();
      keydown.fn({ key: "Tab", shiftKey, preventDefault });
      return preventDefault;
    };
    Object.assign(document, { activeElement: last });
    expect(tab(false)).toHaveBeenCalledTimes(1);
    expect(first!.focus).toHaveBeenCalledTimes(1);
    Object.assign(document, { activeElement: first });
    expect(tab(true)).toHaveBeenCalledTimes(1);
    expect(last!.focus).toHaveBeenCalledTimes(1);
    Object.assign(document, { activeElement: root });
    expect(tab(true)).toHaveBeenCalledTimes(1);
    expect(last!.focus).toHaveBeenCalledTimes(2);
    Object.assign(document, { activeElement: first });
    expect(tab(false)).not.toHaveBeenCalled();
    modal.destroy();
  });

  it("picks a card from its radio and redraws when an item is toggled", () => {
    const { modal, ops, listeners } = setup();
    const radio = Object.assign(new FakeInput(), { name: "lss-tpl", value: "setup" });
    ops.length = 0;
    listeners.change!({ target: radio });
    void modal.png();
    const setupOps = digest(ops);
    modal.select("setup");
    void modal.png();
    expect(digest(ops.slice(ops.length / 2))).toBe(setupOps);
    const toggle = Object.assign(new FakeInput(), { dataset: { item: "back" }, checked: false });
    listeners.change!({ target: toggle });
    expect(modal.state.show.back).toBe(false);
    const stray = Object.assign(new FakeInput(), { name: "lss-tpl", value: "nope" });
    ops.length = 0;
    listeners.change!({ target: stray });
    expect(ops).toEqual([]);
  });

  it("disables exports until the ready redraw so it cannot cancel a post", async () => {
    const fonts = Promise.withResolvers<FontFaceSet>();
    Object.defineProperty(document.fonts, "ready", { value: fonts.promise });
    const { modal, stub } = setup();
    modal.open();
    await vi.advanceTimersByTimeAsync(0);
    const buttons = ["copy", "download", "x", "linkedin", "bluesky"].map((act) =>
      stub(`[data-act=${act}]`),
    );
    for (const button of buttons) expect(button.disabled).toBe(true);
    fonts.resolve(document.fonts);
    await modal.ready;
    for (const button of buttons) expect(button.disabled).toBe(false);
    modal.destroy();
  });

  it("copies the image, then opens the network with a fresh copy", async () => {
    const write = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { clipboard: { write } });
    vi.stubGlobal(
      "ClipboardItem",
      class {
        constructor(readonly items: Record<string, Promise<Blob>>) {}
      },
    );
    const { modal, blobs, listeners } = setup();
    await modal.ready;
    const act = (name: string) => {
      const el = new FakeElement();
      el.closest = (selector) => (selector === "[data-act]" ? { dataset: { act: name } } : null);
      return { target: el };
    };
    listeners.click!(act("copy"));
    expect(write).toHaveBeenCalledTimes(1);
    expect(blobs).toHaveLength(1);
    const image = new Blob(["png"]);
    blobs[0]!(image);
    await vi.advanceTimersByTimeAsync(0);
    expect(modal.state.copied).toBe(true);
    await expect(modal.png()).resolves.toBe(image);
    listeners.click!(act("bluesky"));
    await vi.advanceTimersByTimeAsync(0);
    expect(write).toHaveBeenCalledTimes(2);
    expect(window.open).toHaveBeenCalledWith(intents(COPY.share).bluesky, "_blank", "noopener");
    modal.draw();
    expect(modal.state.copied).toBe(false);
    modal.destroy();
  });

  it("downloads the image when the clipboard refuses, and still opens the network", async () => {
    vi.stubGlobal("navigator", { clipboard: { write: () => Promise.reject(new Error("no")) } });
    vi.stubGlobal("ClipboardItem", class {});
    const anchor = { click: vi.fn(), remove: vi.fn() } as Record<string, unknown>;
    const doc = document as unknown as Record<string, unknown>;
    doc.createElement = () => anchor;
    doc.body = { appendChild: noop };
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:image");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(noop);
    const { modal, blobs, listeners } = setup();
    await modal.ready;
    const el = new FakeElement();
    el.closest = (selector) => (selector === "[data-act]" ? { dataset: { act: "x" } } : null);
    listeners.click!({ target: el });
    await vi.advanceTimersByTimeAsync(0);
    blobs[0]!(new Blob(["png"]));
    await vi.advanceTimersByTimeAsync(0);
    expect(anchor.download).toBe("loadsheet-wrapped-overview.png");
    expect(anchor.click).toHaveBeenCalledTimes(1);
    expect(modal.state.copied).toBe(false);
    expect(window.open).toHaveBeenCalledTimes(1);
    modal.destroy();
  });

  it("batches skillGrid into at most two fills, caches mark paths, and ellipsizes identically via binary search", async () => {
    const { ellipsize } = await import("../src/lib/wrapped/share-modal/canvas");
    const { modal, ops } = setup();
    await modal.ready;
    ops.length = 0;
    modal.select("setup");
    void modal.png();
    const roundRects = ops.filter((o) => o.startsWith("roundRect("));
    // 1 cmd pill + 40 skill squares + 2 right tiles = 43 roundRect calls
    expect(roundRects).toHaveLength(43);
    // skillGrid uses 2 fill() calls (used + unused) instead of 40 separate fills
    const fills = ops.filter((o) => o === "fill()");
    expect(fills).toHaveLength(5);
    // Re-painting reuses cached Path2D instances instead of constructing new ones each paint
    let pathCount = 0;
    class CountingPath extends FakePath {
      constructor(d: string) {
        super(d);
        pathCount++;
      }
    }
    vi.stubGlobal("Path2D", CountingPath);
    modal.draw();
    void modal.png();
    expect(pathCount).toBe(4);
    modal.draw();
    void modal.png();
    expect(pathCount).toBe(4);
    modal.destroy();

    let measureCalls = 0;
    const ctx = {
      measureText(s: string) {
        measureCalls++;
        return { width: s.length * 10 };
      },
    } as unknown as CanvasRenderingContext2D;
    const linear = (text: string, width: number) => {
      if (text.length * 10 <= width) return text;
      while (text.length > 1 && (text.length + 1) * 10 > width) text = text.slice(0, -1);
      return text + "…";
    };
    const long = "a".repeat(80);
    for (const width of [0, 10, 20, 50, 250, 790, 800, 900]) {
      expect(ellipsize(ctx, long, width)).toBe(linear(long, width));
    }
    expect(ellipsize(ctx, "x", 5)).toBe("x…");
    expect(ellipsize(ctx, "", 0)).toBe("");
    measureCalls = 0;
    ellipsize(ctx, long, 250);
    expect(measureCalls).toBeLessThanOrEqual(10);
  });
});
