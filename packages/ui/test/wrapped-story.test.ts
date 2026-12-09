// @vitest-environment happy-dom
import { type WrappedData, wrappedData } from "@loadsheet/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { exampleReport } from "../src/index";
import { COPY } from "../src/lib/wrapped/copy";
import { ICONS } from "../src/lib/wrapped/icons";
import { mountWrapped } from "../src/lib/wrapped/story";

// FNV-1a over the text: enough to tell two renders apart
const fnv = (s: string) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, "0");
};

const data = wrappedData(exampleReport, { icons: ICONS })!;
// the example has no prices, times, limits or tone; this one has every slide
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
let log: string[] = [];
let reduced = false;
const describeEl = (el: Element) =>
  `${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""}.${el.getAttribute("class") ?? ""}[${(el as HTMLElement).dataset?.id ?? ""}]`;

function fakeAnimation(): Animation {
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
    effect: null,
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
    log.push(`${describeEl(this)} ${JSON.stringify(frames)} ${JSON.stringify(options)}`);
    return fakeAnimation();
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
  const { host, story } = await start(d);
  const out: Record<string, string> = {};
  for (let n = 1; n <= story.api.count; n++) {
    log = [];
    story.api.go(n);
    await vi.advanceTimersByTimeAsync(4000);
    out[`${n} ${document.documentElement.dataset.slide}`] =
      `${fnv(host.innerHTML)} ${fnv(log.join("\n"))}`;
  }
  // and back again, so every slide's leaving runs from its next
  for (let n = story.api.count - 1; n >= 1; n--) {
    log = [];
    story.api.go(n);
    await vi.advanceTimersByTimeAsync(4000);
    out[`back ${n}`] = `${fnv(host.innerHTML)} ${fnv(log.join("\n"))}`;
  }
  story.destroy();
  return out;
}

describe("the Wrapped story", () => {
  it("has a slide for everything the example holds", async () => {
    const { story } = await start(data);
    expect(story.api.count).toMatchInlineSnapshot(`9`);
    expect(document.title).toMatchInlineSnapshot(`"loadsheet Wrapped — your last 3 days"`);
    story.destroy();
    expect(document.title).toBe("");
  });

  it("renders and moves every slide the same, forwards and back", async () => {
    expect(await walk(data)).toMatchInlineSnapshot(`
      {
        "1 1": "1242d983 811c9dc5",
        "2 2": "2b2e87db e57963ba",
        "3 3": "00ecaa9a b0fbcd67",
        "4 4": "0ccaa474 f2b1c908",
        "5 5": "2765cc74 efa1d801",
        "6 6": "4eddf430 cefd3930",
        "7 7": "8d775822 bf1c4f60",
        "8 8": "39f2e5f1 eeccf1ff",
        "9 9": "98b30a6e af271428",
        "back 1": "3540baae 9ad17eee",
        "back 2": "11c84733 0cb4453c",
        "back 3": "87f58785 91cab7fc",
        "back 4": "3934aa38 f4bbd857",
        "back 5": "16484c89 50f9f96f",
        "back 6": "b6454223 9af4b234",
        "back 7": "0f08705c 9c1dd971",
        "back 8": "cecd0c7b 48aa9e67",
      }
    `);
  });

  it("renders every slide the same with reduced motion", async () => {
    reduced = true;
    expect(await walk(data)).toMatchInlineSnapshot(`
      {
        "1 1": "fa7bceb1 811c9dc5",
        "2 2": "e398d31b 18cd6bc2",
        "3 3": "06b568f6 18cd6bc2",
        "4 4": "fb323b88 18cd6bc2",
        "5 5": "c1cea25b 18cd6bc2",
        "6 6": "a3591f5a 18cd6bc2",
        "7 7": "f03bddb8 18cd6bc2",
        "8 8": "6e6b502c 18cd6bc2",
        "9 9": "98f8b032 18cd6bc2",
        "back 1": "c4f62477 18cd6bc2",
        "back 2": "0810b185 18cd6bc2",
        "back 3": "28419967 18cd6bc2",
        "back 4": "52622bb2 18cd6bc2",
        "back 5": "6b378c1d 18cd6bc2",
        "back 6": "4a0239cc 18cd6bc2",
        "back 7": "f3311987 18cd6bc2",
        "back 8": "356bbabf 18cd6bc2",
      }
    `);
  });

  it("renders and moves every slide of a full year the same", async () => {
    const { story } = await start(rich);
    expect(story.api.count).toMatchInlineSnapshot(`15`);
    story.destroy();
    expect(await walk(rich)).toMatchInlineSnapshot(`
      {
        "1 1": "1839c1be 811c9dc5",
        "10 10": "fa755a0f fd3f5222",
        "11 11": "c2d258b5 2a6e4b61",
        "12 12": "62e2780f 9d6f0c0f",
        "13 13": "9261088b 9841d61e",
        "14 14": "ce45ec7d fd570d52",
        "15 15": "934d692e bf70568f",
        "2 2": "07a9bdc6 e57963ba",
        "3 3": "8c228a55 b0fbcd67",
        "4 4": "cf1068f8 e7df12ad",
        "5 5": "edb75132 c70a2739",
        "6 6": "abc554c7 69af0a85",
        "7 7": "e0f2e711 1b7f73ca",
        "8 8": "dbc9e948 37306cf3",
        "9 9": "5f954c27 3d0e2df5",
        "back 1": "cd4029d0 225994ea",
        "back 10": "02e793c6 cc59f04b",
        "back 11": "7e7a2cfd cb2577e6",
        "back 12": "e1280e56 3df8d03d",
        "back 13": "b56a3dca 94f00410",
        "back 14": "e50fc11a 9d584a9f",
        "back 2": "e38d5b86 f21c4cfa",
        "back 3": "28ea9fd8 aeb46037",
        "back 4": "7465aa1c 4e51edcf",
        "back 5": "bb6db21f 374d4c50",
        "back 6": "7210deaa d3232d55",
        "back 7": "b96184f9 5e9ab918",
        "back 8": "fe31c657 0466ae8a",
        "back 9": "fe621f06 e7402680",
      }
    `);
  });

  it("renders every slide of a full year the same with reduced motion", async () => {
    reduced = true;
    expect(await walk(rich)).toMatchInlineSnapshot(`
      {
        "1 1": "50b64198 811c9dc5",
        "10 10": "b917c1ec 18cd6bc2",
        "11 11": "9005dfc3 18cd6bc2",
        "12 12": "242ab26e 18cd6bc2",
        "13 13": "59aa21ec 18cd6bc2",
        "14 14": "e8f5be70 18cd6bc2",
        "15 15": "f3e60912 18cd6bc2",
        "2 2": "fe96bf86 18cd6bc2",
        "3 3": "3eaaab69 18cd6bc2",
        "4 4": "95581b0d 18cd6bc2",
        "5 5": "b54c0afb 18cd6bc2",
        "6 6": "c79d8947 18cd6bc2",
        "7 7": "4f1d6f61 18cd6bc2",
        "8 8": "b4910a1a 18cd6bc2",
        "9 9": "cdd2be0c 18cd6bc2",
        "back 1": "078c7fda 18cd6bc2",
        "back 10": "c7c047e6 18cd6bc2",
        "back 11": "7ebad5b9 18cd6bc2",
        "back 12": "f7a34eb0 18cd6bc2",
        "back 13": "110bb29d 18cd6bc2",
        "back 14": "3f80a18b 18cd6bc2",
        "back 2": "3dcd2d73 18cd6bc2",
        "back 3": "04fb84a4 18cd6bc2",
        "back 4": "55e5f528 18cd6bc2",
        "back 5": "4adf7eb3 18cd6bc2",
        "back 6": "ebd3984a 18cd6bc2",
        "back 7": "2f787cba 18cd6bc2",
        "back 8": "acbe6cba 18cd6bc2",
        "back 9": "85f97c19 18cd6bc2",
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
        "1 1": "d16b572f 811c9dc5",
        "2 2": "a351abaf e57963ba",
        "3 3": "8ef57c5e b0fbcd67",
        "4 4": "75655f7d 20372c55",
        "5 5": "bf843298 cefd3930",
        "6 6": "6ace9244 db97f83b",
        "7 7": "a270bc77 44fbe5f0",
        "8 8": "aac0547c 4bbd9dee",
        "back 1": "c03a3534 9ad17eee",
        "back 2": "a62fa3c1 0cb4453c",
        "back 3": "592d30dd 38cdd6c7",
        "back 4": "df4e5f07 50f9f96f",
        "back 5": "53adfd1e de59c4a9",
        "back 6": "d07b7259 83331b82",
        "back 7": "878f72d1 82af229f",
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
    expect(Array.isArray(frames) && frames[0]).toMatchInlineSnapshot(`
      {
        "clipPath": "inset(0px round 3.00px / 3000.00px)",
        "offset": 0,
        "opacity": 1,
        "transform": "translate(0.00px,55.96px) scale(1.00000,0.00100)",
      }
    `);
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
      expect(block.style.opacity).toBe(weeks === 4 ? "0" : "1");
      animate.mockClear();
      story.api.go(4);
      await vi.advanceTimersByTimeAsync(4000);
      const moves = animate.mock.calls.filter((_, i) => animate.mock.contexts[i] === block);
      expect(moves).toHaveLength(weeks === 4 ? 0 : 1);
      if (weeks === 9) {
        const frames = moves[0]?.[0];
        expect(Array.isArray(frames) && frames.at(-1)).toMatchObject({ opacity: 0 });
      }
      expect(block.style.opacity).toBe("0");
      const endOf = (el: Element) => {
        const i = animate.mock.contexts.findIndex((c) => c === el),
          o = animate.mock.calls[i]?.[1];
        if (typeof o !== "object") throw new Error("Expected a timed animation");
        return Number(o.delay ?? 0) + Number(o.duration);
      };
      const wipe = host.querySelector("#bg > :last-child")!;
      // the limits slide's orange bar becomes the paper column; its orange is gone by the time the wipe lands
      const fill = host.querySelector('.blk[data-id="e"] .fill:last-child')!;
      expect(endOf(fill)).toBeLessThanOrEqual(endOf(wipe));
      story.destroy();
    },
  );

  it("starts on the slide asked for, and answers keys and wheel", async () => {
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
        9,
        1,
        2,
      ]
    `);
    story.openShare(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(fnv(host.innerHTML)).toMatchInlineSnapshot(`"c231ca3d"`);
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
