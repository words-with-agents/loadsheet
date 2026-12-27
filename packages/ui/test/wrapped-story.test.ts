// @vitest-environment happy-dom
import { type WrappedData, wrappedData } from "@loadsheet/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { exampleReport } from "../src/index";
import { COPY } from "../src/lib/wrapped/copy";
import { ICONS } from "../src/lib/wrapped/icons";
import { mountWrapped } from "../src/lib/wrapped/story";
import * as blocks from "../src/lib/wrapped/story/blocks";
import { cssEasing } from "../src/lib/wrapped/story/style";

// FNV-1a over the text: enough to tell two renders apart
const fnv = (s: string) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, "0");
};

const storyHash = (host: HTMLElement) => {
  const ids = new Map<string, number>();
  return fnv(
    host.innerHTML.replace(/wrapped-cells-\d+/gu, (id) => {
      const index = ids.get(id) ?? ids.size;
      ids.set(id, index);
      return `wrapped-cells-${index}`;
    }),
  );
};

const data = wrappedData(exampleReport, { icons: ICONS })!;
// the example prices only Haiku and has no times, limits or tone; this one has every slide
const days = data.perDay.map((d) => d.day);
const rich: WrappedData = {
  ...data,
  models: data.models.map((m, i) => ({
    ...m,
    priced: i !== 1,
    usd: i !== 1 ? 1200 / (i + 1) : undefined,
  })),
  dollars: {
    ...data.dollars,
    usd: 2100,
    pricedTokens: data.totals.tokens * 0.9,
    unpricedTokens: data.totals.tokens * 0.1,
  },
  rhythm: {
    requests: Array.from({ length: 7 }, (_, w) =>
      Array.from({ length: 24 }, (_, h) => (h > 8 && h < 23 ? ((w * 7 + h * 3) % 11) * 4 : 0)),
    ),
    activeHoursPerDay: Object.fromEntries(days.map((d, i) => [d, 6 + i])),
  },
  agentTime: { hours: 31.5, mainHours: 20, subHours: 11.5, days: 31.5 / 24 },
  together: {
    avgPeak: 2.4,
    peak: 4.2,
    peakAt: `${days[1]}T14:30`,
    peakDay: days[1]!,
    perDay: Object.fromEntries(days.map((d, i) => [d, 1.5 + i])),
  },
  turnLengths: {
    count: 412,
    medianSeconds: 48,
    p90Seconds: 610,
    buckets: ["10 s", "30 s", "1 min", "5 min", "15 min", "1 h"].map((label, i) => ({
      label,
      n: [40, 90, 120, 100, 50, 12][i]!,
    })),
  },
  limits: {
    harness: "codex",
    weeks: 4,
    maxedWeeks: 1,
    usdPer1Pct: 2.5,
    usdFullWeek: 250,
    claudeReached: 3,
    perWeek: [20, 55, 100, 70].map((peakPct, i) => ({
      resetsAt: 1_763_000_000 + i * 604_800,
      peakPct,
      usd: peakPct * 2.5,
    })),
  },
  tone: {
    prompts: 900,
    yelled: 27,
    sessions: 120,
    sessionsYelled: 14,
    shouted: 9,
    swore: 12,
    thanked: 80,
    perHarness: {
      "claude-code": { prompts: 700, yelled: 25, sessions: 90, sessionsYelled: 12 },
      codex: { prompts: 200, yelled: 2, sessions: 30, sessionsYelled: 2 },
    },
  },
};

// every animation the story starts, in order, with its element, keyframes and timing
interface RecordedMove {
  name: string;
  frames: Keyframe[] | PropertyIndexedKeyframes | null;
  options: number | KeyframeAnimationOptions | undefined;
}
let log: RecordedMove[] = [];
const lastMove = new WeakMap<Element, RecordedMove>();

// Compare the slide geometry on the same 32 intervals regardless of how the browser interpolates it.
// Check the native instructions before serializing equivalent samples and the settled block shape.
function recordGeometry() {
  const move = blocks.moveBlock;
  return vi.spyOn(blocks, "moveBlock").mockImplementation((st, b, target, opts, start) => {
    move(st, b, target, opts, start);
    const { tr, el, L } = b;
    const entry = lastMove.get(el)!;
    if (!tr || !Array.isArray(entry.frames)) throw new Error("Missing block animation");
    const hero = !target.hidden && Math.min(L.w, L.h) > 80 && Math.max(tr.V0.r, tr.VT.r) > 4;
    if (hero || opts.arc || opts.lead) {
      expect(entry.frames).toHaveLength(33);
      expect(entry.frames.every((f) => f.clipPath)).toBe(true);
      return;
    }
    const samples = blocks.sampledFrames(tr, L);
    const endpoint = ({ transform, opacity }: Keyframe) => ({ transform, opacity });
    const expected: Keyframe[] = [endpoint(samples[0]!), endpoint(samples.at(-1)!)];
    if (tr.exit) expected.splice(1, 0, { offset: 0.7, opacity: 0 });
    expect(entry.frames).toEqual(expected);
    expect(entry.options).toMatchObject({ easing: cssEasing.get(tr.ez) });
    expect(el.style.clipPath).toBe("none");
    expect(el.style.overflow).toBe("hidden");
    expect(el.style.transform).toBe(expected.at(-1)!.transform);
    expect(Number(el.style.opacity)).toBeCloseTo(tr.VT.op);
    const radius = tr.exit ? tr.V0.r : tr.VT.r;
    expect(parseFloat(el.style.borderRadius) || 0).toBeCloseTo(radius, 5);
    entry.frames = samples;
    if (typeof entry.options === "object") entry.options = { ...entry.options, easing: "linear" };
    blocks.applyStatic(b);
  });
}

function motionHash() {
  const lines = log.map(({ name, frames, options }) => {
    if (Array.isArray(frames) && name.startsWith("div.fill[") && frames[0]?.transform) {
      expect(frames).toEqual([{ transform: "scaleX(0)" }, { transform: "scaleX(1)" }]);
      frames = frames.map(({ transform }) => ({
        clipPath: `inset(0px ${transform === "scaleX(0)" ? 100 : 0}% 0px 0px)`,
      }));
    }
    if (
      Array.isArray(frames) &&
      name.startsWith("div.pt[") &&
      typeof options === "object" &&
      options.fill === "both"
    ) {
      // The DOM stub reports empty computed values for an opaque dot at rest.
      expect(frames[0]).toEqual({ transform: "translate(0px,0px) scale(1)", opacity: 1 });
      frames = [{ transform: "", opacity: "" }, frames[1]!];
      options = { ...options, fill: "forwards" };
    }
    return `${name} ${JSON.stringify(frames)} ${JSON.stringify(options)}`;
  });
  return fnv(lines.join("\n"));
}
let reduced = false;
const describeEl = (el: Element) =>
  `${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""}.${el.getAttribute("class") ?? ""}[${(el as HTMLElement).dataset?.id ?? ""}]`;

function fakeAnimation(target: Element): Animation {
  const anim = {
    playState: "running",
    currentTime: 0,
    onfinish: null,
    finished: Promise.resolve(),
    cancel() {
      anim.playState = "idle";
    },
    pause() {
      anim.playState = "paused";
    },
    play() {
      anim.playState = "running";
    },
    finish() {
      anim.playState = "finished";
    },
    commitStyles() {},
    addEventListener() {},
    removeEventListener() {},
    effect: { target, getComputedTiming: () => ({ progress: 1 }) },
  };
  return anim as unknown as Animation;
}

beforeEach(() => {
  log = [];
  reduced = false;
  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "performance",
    ],
  });
  vi.stubGlobal("innerWidth", 1440);
  vi.stubGlobal("innerHeight", 900);
  vi.stubGlobal("matchMedia", () => ({
    matches: reduced,
    addEventListener() {},
    removeEventListener() {},
  }));
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: { load: () => Promise.resolve([]), ready: Promise.resolve() },
  });
  Element.prototype.animate = function (this: Element, frames, options) {
    const entry = { name: describeEl(this), frames, options };
    lastMove.set(this, entry);
    log.push(entry);
    return fakeAnimation(this);
  };
  Element.prototype.getAnimations = () => [];
  // the share dialog draws its card on a canvas happy-dom doesn't have; a context that draws nothing will do
  const context = new Proxy(
    {},
    {
      get: (_, k) =>
        k === "measureText"
          ? (t: string) => ({
              width: t.length * 8,
              actualBoundingBoxAscent: 10,
              actualBoundingBoxDescent: 3,
            })
          : k === "createLinearGradient" || k === "createPattern"
            ? () => ({ addColorStop() {} })
            : () => undefined,
      set: () => true,
    },
  );
  HTMLCanvasElement.prototype.getContext = (() => context) as never;
  HTMLCanvasElement.prototype.toBlob = () => undefined;
  vi.stubGlobal("Path2D", class {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

async function start(d: WrappedData, opt: { slide?: number } = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  const story = mountWrapped(host, d, { copy: COPY, ...opt });
  await vi.advanceTimersByTimeAsync(50);
  return { host, story };
}

// the page after a slide settles, with the animations it took to get there
async function walk(d: WrappedData) {
  const moves = recordGeometry();
  const { host, story } = await start(d);
  const out: Record<string, string> = {};
  for (let n = 1; n <= story.api.count; n++) {
    log = [];
    story.api.go(n);
    await vi.advanceTimersByTimeAsync(4000);
    out[`${n} ${document.documentElement.dataset.slide}`] = `${storyHash(host)} ${motionHash()}`;
  }
  // and back again, so every slide's leaving runs from its next
  for (let n = story.api.count - 1; n >= 1; n--) {
    log = [];
    story.api.go(n);
    await vi.advanceTimersByTimeAsync(4000);
    out[`back ${n}`] = `${storyHash(host)} ${motionHash()}`;
  }
  moves.mockRestore();
  story.destroy();
  return out;
}

describe("the Wrapped story", () => {
  it("has a slide for everything the example holds", async () => {
    const { story } = await start(data);
    expect(story.api.count).toMatchInlineSnapshot(`10`);
    expect(document.title).toMatchInlineSnapshot(`"loadsheet Wrapped — your last 3 days"`);
    story.destroy();
    expect(document.title).toBe("");
  });

  it("renders and moves every slide the same, forwards and back", async () => {
    expect(await walk(data)).toMatchInlineSnapshot(`
      {
        "1 1": "d3b556e7 811c9dc5",
        "10 10": "2c339819 a167abae",
        "2 2": "3fcf0aad e57963ba",
        "3 3": "d5c70f7e b0fbcd67",
        "4 4": "a64e1223 732198a7",
        "5 5": "84ca7438 65cdb44b",
        "6 6": "0ec221f4 18cb0e0c",
        "7 7": "a61a295f cefd3930",
        "8 8": "bba37f72 80181cf7",
        "9 9": "bbf14b81 9af7dcba",
        "back 1": "e8783350 225994ea",
        "back 2": "54d4f7f5 f21c4cfa",
        "back 3": "3f15bd6d eddcda69",
        "back 4": "ac722765 b477e935",
        "back 5": "90dd48cd d5036f80",
        "back 6": "081b7712 50f9f96f",
        "back 7": "14db0044 98c2f473",
        "back 8": "67233456 94f00410",
        "back 9": "7f9baa85 9d584a9f",
      }
    `);
  });

  it("renders every slide the same with reduced motion", async () => {
    reduced = true;
    expect(await walk(data)).toMatchInlineSnapshot(`
      {
        "1 1": "3fd6aacd 811c9dc5",
        "10 10": "3a2081c3 18cd6bc2",
        "2 2": "2ca76b43 18cd6bc2",
        "3 3": "66153df0 18cd6bc2",
        "4 4": "d9b84b1d 18cd6bc2",
        "5 5": "b12a5758 18cd6bc2",
        "6 6": "d4103feb 18cd6bc2",
        "7 7": "092fc609 18cd6bc2",
        "8 8": "95853559 18cd6bc2",
        "9 9": "3748cfa0 18cd6bc2",
        "back 1": "9f67eeca 18cd6bc2",
        "back 2": "cbdafdf7 18cd6bc2",
        "back 3": "5c9034cd 18cd6bc2",
        "back 4": "c3a452fd 18cd6bc2",
        "back 5": "320aa992 18cd6bc2",
        "back 6": "adebb830 18cd6bc2",
        "back 7": "92e4556c 18cd6bc2",
        "back 8": "ad77cde4 18cd6bc2",
        "back 9": "b96d1158 18cd6bc2",
      }
    `);
  });

  it("renders and moves every slide of a full year the same", async () => {
    const { story } = await start(rich);
    expect(story.api.count).toMatchInlineSnapshot(`15`);
    story.destroy();
    expect(await walk(rich)).toMatchInlineSnapshot(`
      {
        "1 1": "e05191f6 811c9dc5",
        "10 10": "7a61ab89 fd3f5222",
        "11 11": "060d5e67 2a6e4b61",
        "12 12": "f90e82a1 9d6f0c0f",
        "13 13": "a56dd84f 9841d61e",
        "14 14": "2acbcb61 fd570d52",
        "15 15": "3c434aa6 bf70568f",
        "2 2": "4d5b9230 e57963ba",
        "3 3": "0886a335 b0fbcd67",
        "4 4": "b1134c77 cf523285",
        "5 5": "558b2c22 5519e465",
        "6 6": "897d0574 69af0a85",
        "7 7": "a1a31e38 1b7f73ca",
        "8 8": "5109eed9 37306cf3",
        "9 9": "7be0e833 3d0e2df5",
        "back 1": "8bf5df2a 225994ea",
        "back 10": "085d7ccd cc59f04b",
        "back 11": "fa64a486 cb2577e6",
        "back 12": "4ea4aa95 3df8d03d",
        "back 13": "54233304 94f00410",
        "back 14": "4a7bd19c 9d584a9f",
        "back 2": "e8e0d333 f21c4cfa",
        "back 3": "c70e669c 602f2667",
        "back 4": "944ffa73 a34a1d7f",
        "back 5": "c0b1bf21 374d4c50",
        "back 6": "564afa85 d3232d55",
        "back 7": "a041f65c 5e9ab918",
        "back 8": "deb4f290 0466ae8a",
        "back 9": "78db0939 e7402680",
      }
    `);
  });

  it("renders every slide of a full year the same with reduced motion", async () => {
    reduced = true;
    expect(await walk(rich)).toMatchInlineSnapshot(`
      {
        "1 1": "9eb0d5b0 811c9dc5",
        "10 10": "53d34353 18cd6bc2",
        "11 11": "4392e290 18cd6bc2",
        "12 12": "1ff13616 18cd6bc2",
        "13 13": "7fa71410 18cd6bc2",
        "14 14": "525286a1 18cd6bc2",
        "15 15": "0d7971e3 18cd6bc2",
        "2 2": "402c9eda 18cd6bc2",
        "3 3": "67d1fcdb 18cd6bc2",
        "4 4": "97991e4d 18cd6bc2",
        "5 5": "5fe82ab6 18cd6bc2",
        "6 6": "8db52ec8 18cd6bc2",
        "7 7": "03b3d2b3 18cd6bc2",
        "8 8": "37f26336 18cd6bc2",
        "9 9": "9fc74619 18cd6bc2",
        "back 1": "c5eb10bd 18cd6bc2",
        "back 10": "fb2afb1f 18cd6bc2",
        "back 11": "145098e6 18cd6bc2",
        "back 12": "b1644927 18cd6bc2",
        "back 13": "1220de72 18cd6bc2",
        "back 14": "8e012180 18cd6bc2",
        "back 2": "be8480e6 18cd6bc2",
        "back 3": "9f2552d3 18cd6bc2",
        "back 4": "f51c3992 18cd6bc2",
        "back 5": "daaf688c 18cd6bc2",
        "back 6": "4c338318 18cd6bc2",
        "back 7": "5d94080f 18cd6bc2",
        "back 8": "5908f5a5 18cd6bc2",
        "back 9": "c0e3a82a 18cd6bc2",
      }
    `);
  });

  it("renders the slides a sparse window leaves", async () => {
    const sparse: WrappedData = {
      ...data,
      rhythm: undefined,
      together: undefined,
      turnLengths: undefined,
      tone: undefined,
      limits: undefined,
      perDay: data.perDay.slice(-1),
    };
    expect(await walk(sparse)).toMatchInlineSnapshot(`
      {
        "1 1": "6f09327b 811c9dc5",
        "2 2": "beaa8959 e57963ba",
        "3 3": "bd7c163a b0fbcd67",
        "4 4": "19427f17 732198a7",
        "5 5": "27b37c3e 245701e9",
        "6 6": "da5ea716 cefd3930",
        "7 7": "4d3d73fb bf1c4f60",
        "8 8": "b07b9e99 eeccf1ff",
        "9 9": "39d2998f af271428",
        "back 1": "71c26cf3 225994ea",
        "back 2": "31f815e2 f21c4cfa",
        "back 3": "05325eac 178264e4",
        "back 4": "4d9cbed5 2f32ce01",
        "back 5": "e2bbb97f 50f9f96f",
        "back 6": "68dea4c9 9af4b234",
        "back 7": "f7434fb3 9c1dd971",
        "back 8": "6e4509b9 48aa9e67",
      }
    `);
  });

  it("names the models after the podium on its plinth, one under each column", async () => {
    const base = rich.models[0]!;
    const ids = [
      "claude-opus-4-5",
      "claude-sonnet-4-5",
      "claude-haiku-4-5",
      "qwen3-coder-480b-a35b-instruct",
      "claude-opus-4-1",
      "kimi-k2",
      "glm-4-6",
    ];
    const usd = [1000, 500, 300, 200, 50, 30, 20];
    const { host, story } = await start({
      ...rich,
      models: ids.map((model, i) => ({ ...base, model, priced: true, usd: usd[i] })),
      dollars: { ...rich.dollars, usd: usd.reduce((a, b) => a + b, 0) },
    });
    story.api.go(4);
    await vi.advanceTimersByTimeAsync(4000);
    expect([...host.querySelectorAll(".t.ctr")].map((el) => el.textContent)).toMatchInlineSnapshot(`
      [
        "4 Qwen3 Coder 480b A35b Instruct$200",
        "5 Opus 4.1$50",
        "2 more$50",
      ]
    `);
    story.destroy();
  });

  it("raises the busiest day's bars from the floor after the podium, not out of it", async () => {
    const base = rich.models[0]!;
    const { host, story } = await start({
      ...rich,
      limits: undefined,
      models: [900, 500, 300, 200].map((usd, i) => ({
        ...base,
        model: `claude-opus-4-${i}`,
        priced: true,
        usd,
      })),
      dollars: { ...rich.dollars, usd: 1900 },
    });
    story.api.go(4);
    await vi.advanceTimersByTimeAsync(4000);
    const animate = vi.spyOn(Element.prototype, "animate");
    story.api.go(5);
    await vi.advanceTimersByTimeAsync(4000);
    const bar = host.querySelector('.blk[data-id="f"]')!;
    const frames = animate.mock.calls.find((_, i) => animate.mock.contexts[i] === bar)?.[0];
    expect(frames).toHaveLength(2);
    expect(Array.isArray(frames) && frames[0]).toMatchInlineSnapshot(`
      {
        "opacity": 1,
        "transform": "translate(0.00px,55.96px) scale(1.00000,0.00100)",
      }
    `);
    story.destroy();
  });

  it("parks a rhythm block only after its current exit finishes", async () => {
    const { host, story } = await start(rich, { slide: 3 });
    const block = host.querySelector<HTMLElement>('.blk[data-id="x0"]')!;
    expect(block.style.display).toBe("none");
    story.api.go(8);
    expect(block.style.display).toBe("");
    const moves = vi.spyOn(block, "animate");
    story.api.go(3);
    expect(block.style.display).toBe("");
    const exit = moves.mock.results[0]!.value;
    exit.onfinish();
    expect(block.style.display).toBe("none");
    story.api.go(8);
    exit.onfinish();
    expect(block.style.display).toBe("");
    story.api.go(3);
    window.dispatchEvent(new Event("resize"));
    await vi.advanceTimersByTimeAsync(100);
    expect(block.style.display).toBe("none");
    story.destroy();
  });

  it("cancels the stage animations directly on resize and keeps progress running", async () => {
    const animate = vi.spyOn(Element.prototype, "animate");
    const { host, story } = await start(rich, { slide: 3 });
    story.api.go(4);
    const scan = vi.spyOn(host.querySelector("#story")!, "getAnimations");
    const moves = animate.mock.contexts.flatMap((el, i) => {
      const result = animate.mock.results[i]!;
      if (!(el instanceof Element) || !el.isConnected || result.type !== "return") return [];
      return result.value.playState === "running" ? [{ el, animation: result.value }] : [];
    });
    expect(moves.some(({ el }) => el.matches(".acc"))).toBe(true);
    expect(moves.some(({ el }) => el.matches(".shape"))).toBe(true);
    window.dispatchEvent(new Event("resize"));
    await vi.advanceTimersByTimeAsync(100);
    expect(scan).not.toHaveBeenCalled();
    for (const { el, animation } of moves)
      expect(animation.playState, describeEl(el)).toBe(el.closest("#prog") ? "running" : "idle");
    story.destroy();
  });

  it("removes the previous crossfade when navigating twice in quick succession", async () => {
    reduced = true;
    const { host, story } = await start(rich, { slide: 3 });
    const animate = vi.spyOn(Element.prototype, "animate");
    story.api.go(4);
    const ghost = host.querySelector("#ghost")!;
    const fade = animate.mock.results[animate.mock.contexts.indexOf(ghost)]!.value;
    story.api.go(5);
    expect(fade.playState).toBe("idle");
    expect(ghost.isConnected).toBe(false);
    expect(host.querySelectorAll("#ghost")).toHaveLength(1);
    story.destroy();
  });

  it("measures both fitted rows before sizing the counter and positioning its heading", async () => {
    reduced = true;
    const computed = window.getComputedStyle;
    vi.spyOn(window, "getComputedStyle").mockImplementation((el) => {
      if (el.matches(".num, .h"))
        return Object.assign(document.createElement("div").style, { fontSize: "100px" });
      return computed.call(window, el);
    });
    let measuredBeforeSizing: boolean | undefined;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.matches(".h")) {
        measuredBeforeSizing ??= !document.querySelector<HTMLElement>(".num")!.style.width;
        return new DOMRect(0, 0, 900, 50);
      }
      return new DOMRect(0, 0, 1596, parseFloat(this.style.fontSize));
    });
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(1500);
    const { host, story } = await start(rich, { slide: 3 });
    expect(measuredBeforeSizing).toBe(true);
    const number = host.querySelector<HTMLElement>(".num")!;
    const heading = host.querySelector<HTMLElement>(".h")!;
    expect(number.style.width).toBe("16em");
    expect(number.style.fontSize).toBe("78px");
    expect(heading.style.fontSize).toBe("83.2px");
    expect(heading.style.top).toBe("80px");
    story.destroy();
  });

  it("reverses a moving dot from its eased position without querying its styles", async () => {
    const { host, story } = await start(rich, { slide: 13 });
    const animated = vi.spyOn(Element.prototype, "animate");
    story.api.go(14);
    const dot = host.querySelector(".pt")!;
    const index = animated.mock.contexts.indexOf(dot);
    const arrival = animated.mock.results[index]!.value;
    Object.defineProperty(arrival, "effect", {
      value: { getComputedTiming: () => ({ progress: 0.1 }) },
    });
    const styles = vi.spyOn(window, "getComputedStyle");
    const animations = vi.spyOn(dot, "getAnimations");
    story.api.go(15);
    expect(animations).not.toHaveBeenCalled();
    expect(styles.mock.calls.some(([el]) => el === dot)).toBe(false);
    expect(arrival.playState).toBe("idle");
    const exit = lastMove.get(dot)!.frames;
    expect(Array.isArray(exit) && exit[0]).toMatchObject({
      opacity: 0.5,
      transform: expect.stringContaining("scale(0.55)"),
    });
    story.destroy();
  });

  it("opens day details on movement, focus or tap and keeps them after a finger lifts", async () => {
    const { host, story } = await start(rich, { slide: 6 });
    await vi.advanceTimersByTimeAsync(4000);
    const hits = host.querySelectorAll<HTMLElement>("#hits .hit");
    const first = hits[0]!;
    const second = hits[1]!;
    const pop = host.querySelector("#pop")!;
    const pointer = (type: string, clientX: number, pointerType = "mouse") =>
      first.dispatchEvent(
        new PointerEvent(type, { bubbles: type !== "pointerleave", clientX, pointerType }),
      );
    pointer("pointermove", 20);
    expect(pop.getAttribute("aria-hidden")).toBe("true");
    pointer("pointermove", 21);
    expect(first.classList.contains("on")).toBe(true);
    expect(pop.getAttribute("aria-hidden")).toBe("false");
    pointer("pointerleave", 21);
    expect(pop.getAttribute("aria-hidden")).toBe("true");
    second.focus();
    expect(second.classList.contains("on")).toBe(true);
    pointer("pointerleave", 21);
    expect(pop.getAttribute("aria-hidden")).toBe("false");
    second.blur();
    expect(pop.getAttribute("aria-hidden")).toBe("true");
    pointer("pointerdown", 20, "touch");
    pointer("pointerup", 20, "touch");
    pointer("pointerleave", 20, "touch");
    expect(first.classList.contains("on")).toBe(true);
    story.destroy();
  });

  it("keeps literal markup and entities in project labels", async () => {
    const project = 'A & "B" <test> &lt;';
    const projects = [
      { ...rich.projects[0]!, share: 0.9 },
      { project, share: 0.1, tokens: 10, sessions: 1, compactions: 0 },
    ];
    const { host, story } = await start({ ...rich, projects, projectCount: 2 }, { slide: 10 });
    const hit = host.querySelector<HTMLElement>('#hits [data-cell="1"]')!;
    expect(hit.getAttribute("aria-label")).toBe(
      `${project}, tokens 10 · 10%, chats 1, compactions 0`,
    );
    story.destroy();
  });

  it("advances and goes back when tapping the story", async () => {
    const { host, story } = await start(data);
    const storyEl = host.querySelector("#story")!;
    const tap = async (clientX: number) => {
      const init = { bubbles: true, clientX, pointerType: "touch" };
      storyEl.dispatchEvent(new PointerEvent("pointerdown", init));
      storyEl.dispatchEvent(new PointerEvent("pointerup", init));
      await vi.advanceTimersByTimeAsync(2000);
    };
    await tap(1200);
    expect(story.api.slide).toBe(2);
    await tap(120);
    expect(story.api.slide).toBe(1);
    story.destroy();
  });

  it.each([4, 9])(
    "leaves the dollars background to the wipe after %i weeks of limits",
    async (weeks) => {
      const animate = vi.spyOn(Element.prototype, "animate");
      const limits = rich.limits!;
      const perWeek = [...limits.perWeek];
      while (perWeek.length < weeks) {
        perWeek.push({ ...perWeek[0]!, resetsAt: perWeek.at(-1)!.resetsAt + 604_800 });
      }
      const { host, story } = await start({ ...rich, limits: { ...limits, weeks, perWeek } });
      for (const n of [3, 4, 5]) {
        story.api.go(n);
        await vi.advanceTimersByTimeAsync(4000);
        // fake animations never finish on their own; let the stage settle between slides, as a browser does
        animate.mock.results.forEach((r) => r.type === "return" && r.value.finish());
      }
      const block = host.querySelector<HTMLElement>('.blk[data-id="d"]')!;
      expect(block.style.display).toBe(weeks === 4 ? "none" : "");
      if (weeks === 9) expect(block.style.opacity).toBe("1");
      animate.mockClear();
      story.api.go(4);
      await vi.advanceTimersByTimeAsync(4000);
      const moves = animate.mock.calls.filter((_, i) => animate.mock.contexts[i] === block);
      expect(moves).toHaveLength(weeks === 4 ? 0 : 1);
      if (weeks === 9) {
        const frames = moves[0]?.[0];
        expect(frames).toHaveLength(3);
        expect(Array.isArray(frames) && frames[1]).toEqual({ offset: 0.7, opacity: 0 });
        expect(Array.isArray(frames) && frames.at(-1)).toMatchObject({ opacity: 0 });
        expect(block.style.opacity).toBe("0");
      } else expect(block.style.display).toBe("none");
      const endOf = (el: Element) => {
        const i = animate.mock.contexts.findIndex((c) => c === el),
          o = animate.mock.calls[i]?.[1];
        if (typeof o !== "object") throw new Error("Expected a timed animation");
        return Number(o.delay ?? 0) + Number(o.duration);
      };
      const wipe = host.querySelector("#bg > :last-child")!;
      // the limits slide's orange bar becomes the paper column; its orange is gone by the time the wipe lands
      const fill = host.querySelector('.blk[data-id="e"] .fill:last-child')!;
      expect(lastMove.get(fill)?.frames).toEqual([
        { transform: "scaleX(0)" },
        { transform: "scaleX(1)" },
      ]);
      expect(endOf(fill)).toBeLessThanOrEqual(endOf(wipe));
      story.destroy();
    },
  );

  it("starts on the slide asked for, and answers keys and wheel", async () => {
    recordGeometry();
    const { host, story } = await start(data, { slide: 3 });
    expect(story.api.slide).toBe(3);
    const key = (k: string) => window.dispatchEvent(new KeyboardEvent("keydown", { key: k }));
    key("ArrowRight");
    await vi.advanceTimersByTimeAsync(2000);
    key("End");
    await vi.advanceTimersByTimeAsync(2000);
    const atEnd = story.api.slide;
    key("Home");
    await vi.advanceTimersByTimeAsync(2000);
    const atHome = story.api.slide;
    window.dispatchEvent(new WheelEvent("wheel", { deltaY: 40 }));
    await vi.advanceTimersByTimeAsync(2000);
    const afterWheel = story.api.slide;
    expect([atEnd, atHome, afterWheel]).toMatchInlineSnapshot(`
      [
        10,
        1,
        2,
      ]
    `);
    story.openShare(true);
    await vi.advanceTimersByTimeAsync(500);
    void story.api.share.png();
    expect(fnv(host.innerHTML)).toMatchInlineSnapshot(`"4a62a328"`);
    expect(story.api.fixPrompt()).toMatchInlineSnapshot(`
      "Apply these loadsheet fixes to my Claude Code setup. Run \`npx loadsheet --json\` to get the exact edits.
      - Shorten 1 long descriptions (saves 110 tokens per chat)
      - Hide 1 skills listed for weeks and never used (saves 53 tokens per chat)
      - Hide 1 manual-only skills from the model (saves 47 tokens per chat)"
    `);
    story.destroy();
    expect(host.innerHTML).toBe("");
    expect(window.wrapped).toBeUndefined();
  });
});
