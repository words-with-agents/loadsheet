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
    expect(story.api.count).toMatchInlineSnapshot(`10`);
    expect(document.title).toMatchInlineSnapshot(`"loadsheet Wrapped — your last 3 days"`);
    story.destroy();
    expect(document.title).toBe("");
  });

  it("renders and moves every slide the same, forwards and back", async () => {
    expect(await walk(data)).toMatchInlineSnapshot(`
      {
        "1 1": "8398140c 811c9dc5",
        "10 10": "d7163494 a167abae",
        "2 2": "84d472fc e57963ba",
        "3 3": "c5f37bf3 b0fbcd67",
        "4 4": "0c839f84 b95b29fb",
        "5 5": "d96bbebd fc818da9",
        "6 6": "da1a93d3 18cb0e0c",
        "7 7": "97d77593 cefd3930",
        "8 8": "dc7c8327 80181cf7",
        "9 9": "86803372 9af7dcba",
        "back 1": "510ab00d 225994ea",
        "back 2": "83d0d3bb f21c4cfa",
        "back 3": "4666f178 81a99325",
        "back 4": "6b81db24 d4528bc5",
        "back 5": "446720f1 d5036f80",
        "back 6": "11234a70 50f9f96f",
        "back 7": "e54dcba0 98c2f473",
        "back 8": "d2641fbd 94f00410",
        "back 9": "8159ff70 9d584a9f",
      }
    `);
  });

  it("renders every slide the same with reduced motion", async () => {
    reduced = true;
    expect(await walk(data)).toMatchInlineSnapshot(`
      {
        "1 1": "f91e9fce 811c9dc5",
        "10 10": "bca85d2e 18cd6bc2",
        "2 2": "d5c70cf3 18cd6bc2",
        "3 3": "8e0b633f 18cd6bc2",
        "4 4": "4d798314 18cd6bc2",
        "5 5": "f0c97ec7 18cd6bc2",
        "6 6": "875f6209 18cd6bc2",
        "7 7": "04bd47ff 18cd6bc2",
        "8 8": "3d296584 18cd6bc2",
        "9 9": "ec1c6109 18cd6bc2",
        "back 1": "29ce7d34 18cd6bc2",
        "back 2": "7e404bf2 18cd6bc2",
        "back 3": "01d275e0 18cd6bc2",
        "back 4": "78c22dc9 18cd6bc2",
        "back 5": "d4092391 18cd6bc2",
        "back 6": "ceb48761 18cd6bc2",
        "back 7": "f2704a89 18cd6bc2",
        "back 8": "0430d4f9 18cd6bc2",
        "back 9": "66074f5e 18cd6bc2",
      }
    `);
  });

  it("renders and moves every slide of a full year the same", async () => {
    const { story } = await start(rich);
    expect(story.api.count).toMatchInlineSnapshot(`15`);
    story.destroy();
    expect(await walk(rich)).toMatchInlineSnapshot(`
      {
        "1 1": "398dc64f 811c9dc5",
        "10 10": "58e97e80 8b01a1bc",
        "11 11": "7c3a8c9a 2a6e4b61",
        "12 12": "e90cb6d4 9d6f0c0f",
        "13 13": "2f75820f 9841d61e",
        "14 14": "48677acd fd570d52",
        "15 15": "fd338d9b bf70568f",
        "2 2": "d0d41f17 e57963ba",
        "3 3": "0a888a8a b0fbcd67",
        "4 4": "f4e7f502 6822e4e7",
        "5 5": "af451864 93a9615f",
        "6 6": "33b0ccb7 f6bc75f1",
        "7 7": "fd12ba20 5c27a2ed",
        "8 8": "768466dc 2efc2c55",
        "9 9": "4e3768f2 fc755156",
        "back 1": "f0bf3b1e 225994ea",
        "back 10": "4a43eca8 cc59f04b",
        "back 11": "3b0b9dc5 cb2577e6",
        "back 12": "4972c014 3df8d03d",
        "back 13": "3f7a72a0 94f00410",
        "back 14": "e3a34dd8 9d584a9f",
        "back 2": "8c9121c4 f21c4cfa",
        "back 3": "919c9b36 3df0fff0",
        "back 4": "776b3460 7c4bba29",
        "back 5": "6fa0d603 374d4c50",
        "back 6": "ece6ce9a d3232d55",
        "back 7": "e05ccdae 5e9ab918",
        "back 8": "e877048d 0466ae8a",
        "back 9": "bff51d8d e7402680",
      }
    `);
  });

  it("renders every slide of a full year the same with reduced motion", async () => {
    reduced = true;
    expect(await walk(rich)).toMatchInlineSnapshot(`
      {
        "1 1": "1a3e153d 811c9dc5",
        "10 10": "9ab42d85 18cd6bc2",
        "11 11": "e4769ff7 18cd6bc2",
        "12 12": "de81bbf1 18cd6bc2",
        "13 13": "53d8e202 18cd6bc2",
        "14 14": "0d3cd7a1 18cd6bc2",
        "15 15": "b5321032 18cd6bc2",
        "2 2": "e105e58a 18cd6bc2",
        "3 3": "67755886 18cd6bc2",
        "4 4": "8068d6c0 18cd6bc2",
        "5 5": "5cd7a925 18cd6bc2",
        "6 6": "aee03e48 18cd6bc2",
        "7 7": "1aabfcdf 18cd6bc2",
        "8 8": "ec07bd43 18cd6bc2",
        "9 9": "53ef812a 18cd6bc2",
        "back 1": "3abc4339 18cd6bc2",
        "back 10": "ad8fdeb9 18cd6bc2",
        "back 11": "0fd31691 18cd6bc2",
        "back 12": "b1d90def 18cd6bc2",
        "back 13": "10f9ac67 18cd6bc2",
        "back 14": "1ad44174 18cd6bc2",
        "back 2": "7f3fec07 18cd6bc2",
        "back 3": "24d13b83 18cd6bc2",
        "back 4": "49506dae 18cd6bc2",
        "back 5": "9af95247 18cd6bc2",
        "back 6": "8e67618b 18cd6bc2",
        "back 7": "c54c5ac6 18cd6bc2",
        "back 8": "4486620b 18cd6bc2",
        "back 9": "ba02e56b 18cd6bc2",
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
        "1 1": "4c6baf20 811c9dc5",
        "2 2": "1f2b0e98 e57963ba",
        "3 3": "a1078bc7 b0fbcd67",
        "4 4": "a5925be0 b95b29fb",
        "5 5": "7f23449e 88046aef",
        "6 6": "8dfeb82f cefd3930",
        "7 7": "e8a32307 bf1c4f60",
        "8 8": "78eee712 eeccf1ff",
        "9 9": "6a449c68 af271428",
        "back 1": "c34bb6a6 225994ea",
        "back 2": "c46741de f21c4cfa",
        "back 3": "5245412d 8b0d5f68",
        "back 4": "635b4cd1 d44442a1",
        "back 5": "c1e97042 50f9f96f",
        "back 6": "c0fdb805 9af4b234",
        "back 7": "c1ae87dc 9c1dd971",
        "back 8": "fbf16794 48aa9e67",
      }
    `);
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
        10,
        1,
        2,
      ]
    `);
    story.openShare(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(fnv(host.innerHTML)).toMatchInlineSnapshot(`"3390a813"`);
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
