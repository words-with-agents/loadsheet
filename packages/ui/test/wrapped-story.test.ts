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

function mount(d: WrappedData, opt: { slide?: number } = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  return { host, story: mountWrapped(host, d, { copy: COPY, ...opt }) };
}

async function start(d: WrappedData, opt: { slide?: number } = {}) {
  const mounted = mount(d, opt);
  await vi.advanceTimersByTimeAsync(50);
  return mounted;
}

// A walk runs every animation of every slide, which takes seconds on a busy machine.
const WALK = { timeout: 60_000 };

// The page after a slide settles, with the animations it took to get there. A walk that outlives
// its test is destroyed at `signal`, with its listeners, before the next test starts, and stops
// there: the story is listening for it from before its first wait.
async function walk(d: WrappedData, signal: AbortSignal) {
  signal.throwIfAborted();
  const moves = recordGeometry();
  const { host, story } = mount(d);
  const stop = () => story.destroy();
  signal.addEventListener("abort", stop);
  const wait = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    signal.throwIfAborted();
  };
  try {
    await wait(50);
    const out: Record<string, string> = {};
    const settled = async (n: number) => {
      log = [];
      story.api.go(n);
      await wait(4000);
      return `${storyHash(host)} ${motionHash()}`;
    };
    for (let n = 1; n <= story.api.count; n++) {
      const hashes = await settled(n);
      out[`${n} ${document.documentElement.dataset.slide}`] = hashes;
    }
    // and back again, so every slide's leaving runs from its next
    for (let n = story.api.count - 1; n >= 1; n--) out[`back ${n}`] = await settled(n);
    return out;
  } finally {
    moves.mockRestore();
    signal.removeEventListener("abort", stop);
    if (!signal.aborted) stop();
  }
}

describe("a slide walk whose test timed out", () => {
  it("mounts nothing when the test is already over", async () => {
    await expect(walk(data, AbortSignal.abort())).rejects.toThrow();
    expect(document.body.childElementCount).toBe(0);
    expect(vi.isMockFunction(blocks.moveBlock)).toBe(false);
  });

  it("destroys the story and moves to no slide when the test ends while it starts", async () => {
    const over = new AbortController();
    setTimeout(() => over.abort(), 10);
    const walked = walk(data, over.signal);
    expect(document.title).not.toBe("");
    await expect(walked).rejects.toThrow();
    expect(document.title).toBe("");
    expect(document.documentElement.dataset.slide).toBeUndefined();
    expect(vi.isMockFunction(blocks.moveBlock)).toBe(false);
  });
});

describe("the Wrapped story", () => {
  it("has a slide for everything the example holds", async () => {
    const { story } = await start(data);
    expect(story.api.count).toMatchInlineSnapshot(`10`);
    expect(document.title).toMatchInlineSnapshot(`"loadsheet Wrapped — your last 3 days"`);
    story.destroy();
    expect(document.title).toBe("");
  });

  it("renders and moves every slide the same, forwards and back", WALK, async ({ signal }) => {
    expect(await walk(data, signal)).toMatchInlineSnapshot(`
      {
        "1 1": "f4ade3e1 811c9dc5",
        "10 10": "b9e806cf a167abae",
        "2 2": "2fc4d147 e57963ba",
        "3 3": "ef94abfc b0fbcd67",
        "4 4": "e06dd443 732198a7",
        "5 5": "4f151aa3 65cdb44b",
        "6 6": "6c0a903b 18cb0e0c",
        "7 7": "844d660e cefd3930",
        "8 8": "0a94b3a7 80181cf7",
        "9 9": "b56cd5df 9af7dcba",
        "back 1": "95a9ae83 225994ea",
        "back 2": "0b5ee44a f21c4cfa",
        "back 3": "967f933a eddcda69",
        "back 4": "f52213be b477e935",
        "back 5": "4c5d4a3e d5036f80",
        "back 6": "8ca81aed 50f9f96f",
        "back 7": "a9c556f1 98c2f473",
        "back 8": "4e6efa2b 94f00410",
        "back 9": "54bb075d 9d584a9f",
      }
    `);
  });

  it("renders every slide the same with reduced motion", WALK, async ({ signal }) => {
    reduced = true;
    expect(await walk(data, signal)).toMatchInlineSnapshot(`
      {
        "1 1": "1165acc1 811c9dc5",
        "10 10": "34d50b00 18cd6bc2",
        "2 2": "3f7c5d13 18cd6bc2",
        "3 3": "5c6219de 18cd6bc2",
        "4 4": "cfd12bf5 18cd6bc2",
        "5 5": "178a03c1 18cd6bc2",
        "6 6": "90539a57 18cd6bc2",
        "7 7": "9f0e8d47 18cd6bc2",
        "8 8": "49ee5137 18cd6bc2",
        "9 9": "f92eff89 18cd6bc2",
        "back 1": "86e1abaa 18cd6bc2",
        "back 2": "2ef0b385 18cd6bc2",
        "back 3": "94d0f0b1 18cd6bc2",
        "back 4": "cd86f09f 18cd6bc2",
        "back 5": "dd7cfc20 18cd6bc2",
        "back 6": "5b48fd0c 18cd6bc2",
        "back 7": "94f917fd 18cd6bc2",
        "back 8": "59f0f2d6 18cd6bc2",
        "back 9": "f3ac740b 18cd6bc2",
      }
    `);
  });

  it("renders and moves every slide of a full year the same", WALK, async ({ signal }) => {
    const { story } = await start(rich);
    expect(story.api.count).toMatchInlineSnapshot(`15`);
    story.destroy();
    expect(await walk(rich, signal)).toMatchInlineSnapshot(`
      {
        "1 1": "7ea02ed4 811c9dc5",
        "10 10": "2cc07d1b fd3f5222",
        "11 11": "45b6b9ca 2a6e4b61",
        "12 12": "bf8728c9 9d6f0c0f",
        "13 13": "64bdb697 9841d61e",
        "14 14": "e7937b45 fd570d52",
        "15 15": "cafaacfa bf70568f",
        "2 2": "df3ac7ee e57963ba",
        "3 3": "a1007217 b0fbcd67",
        "4 4": "f1378558 cf523285",
        "5 5": "8e34c7c3 5519e465",
        "6 6": "4a7d8e77 69af0a85",
        "7 7": "e34373a3 1b7f73ca",
        "8 8": "21eb8d00 37306cf3",
        "9 9": "f2f7581c 3d0e2df5",
        "back 1": "29378768 225994ea",
        "back 10": "0bd082c6 cc59f04b",
        "back 11": "1f48b60f cb2577e6",
        "back 12": "f4d74864 3df8d03d",
        "back 13": "c0f4256e 94f00410",
        "back 14": "02f4a82f 9d584a9f",
        "back 2": "8baa19e3 f21c4cfa",
        "back 3": "c5ac2df5 602f2667",
        "back 4": "9812ece8 a34a1d7f",
        "back 5": "94e2aef6 374d4c50",
        "back 6": "2fdf9279 d3232d55",
        "back 7": "fe45113a 5e9ab918",
        "back 8": "871b743c 0466ae8a",
        "back 9": "901ecbab e7402680",
      }
    `);
  });

  it(
    "renders every slide of a full year the same with reduced motion",
    WALK,
    async ({ signal }) => {
      reduced = true;
      expect(await walk(rich, signal)).toMatchInlineSnapshot(`
      {
        "1 1": "f3aaa834 811c9dc5",
        "10 10": "ca867e55 18cd6bc2",
        "11 11": "069352a6 18cd6bc2",
        "12 12": "e6ce2ba5 18cd6bc2",
        "13 13": "f6419f90 18cd6bc2",
        "14 14": "ad398f1b 18cd6bc2",
        "15 15": "baba7686 18cd6bc2",
        "2 2": "17240aaa 18cd6bc2",
        "3 3": "499be615 18cd6bc2",
        "4 4": "9b2178de 18cd6bc2",
        "5 5": "1ab586ac 18cd6bc2",
        "6 6": "e7e7509f 18cd6bc2",
        "7 7": "8f9651a1 18cd6bc2",
        "8 8": "d5d0daf6 18cd6bc2",
        "9 9": "7b22697b 18cd6bc2",
        "back 1": "0fbaa881 18cd6bc2",
        "back 10": "858b148b 18cd6bc2",
        "back 11": "b40e225d 18cd6bc2",
        "back 12": "599ad445 18cd6bc2",
        "back 13": "47f8e6fc 18cd6bc2",
        "back 14": "4d93ad1f 18cd6bc2",
        "back 2": "5959f352 18cd6bc2",
        "back 3": "82ee79bb 18cd6bc2",
        "back 4": "5eb37f5d 18cd6bc2",
        "back 5": "61a42221 18cd6bc2",
        "back 6": "e02d0522 18cd6bc2",
        "back 7": "fa3b9717 18cd6bc2",
        "back 8": "aab7dcc1 18cd6bc2",
        "back 9": "1684a0ea 18cd6bc2",
      }
    `);
    },
  );

  it("renders the slides a sparse window leaves", WALK, async ({ signal }) => {
    const sparse: WrappedData = {
      ...data,
      rhythm: undefined,
      together: undefined,
      turnLengths: undefined,
      tone: undefined,
      limits: undefined,
      perDay: data.perDay.slice(-1),
    };
    expect(await walk(sparse, signal)).toMatchInlineSnapshot(`
      {
        "1 1": "926eed85 811c9dc5",
        "2 2": "97f3cd03 e57963ba",
        "3 3": "e4a80798 b0fbcd67",
        "4 4": "a1b51777 732198a7",
        "5 5": "5f117486 245701e9",
        "6 6": "ad66e9e6 cefd3930",
        "7 7": "da144802 bf1c4f60",
        "8 8": "8ab11017 eeccf1ff",
        "9 9": "59b8dcef af271428",
        "back 1": "1d9c1458 225994ea",
        "back 2": "f799a9f1 f21c4cfa",
        "back 3": "00db4fd5 178264e4",
        "back 4": "85ad9dba 2f32ce01",
        "back 5": "4e537dc8 50f9f96f",
        "back 6": "9eac32d2 9af4b234",
        "back 7": "0acef84e 9c1dd971",
        "back 8": "9985eafd 48aa9e67",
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

  it("bounds fill layers when a colour wipe is interrupted", async () => {
    const { host, story } = await start(rich);
    for (const slide of [2, 3, 4, 6, 8, 10, 11, 12, 1, 2, 3]) story.api.go(slide);
    expect(host.querySelector(".fills > .fill:nth-child(2)")).not.toBeNull();
    expect(host.querySelector(".fills > .fill:nth-child(3)")).toBeNull();
    story.destroy();
  });

  it("parks a rhythm block only after its current exit finishes", async () => {
    const { host, story } = await start(rich, { slide: 3 });
    expect(host.querySelector('.blk[data-id="x0"]')).toBeNull();
    story.api.go(8);
    const block = host.querySelector<HTMLElement>('.blk[data-id="x0"]')!;
    expect(block.style.display).toBe("");
    const moves = vi.spyOn(block, "animate");
    story.api.go(3);
    expect(block.style.display).toBe("");
    const exit = moves.mock.results[0]!.value;
    exit.onfinish();
    expect(block.style.display).toBe("none");
    expect(block.querySelector(".fill")).toBeNull();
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
    expect(fnv(host.innerHTML)).toMatchInlineSnapshot(`"08bef54d"`);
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
