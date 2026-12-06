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
        "1 1": "2db7def6 811c9dc5",
        "2 2": "400b7f0c 407c9561",
        "3 3": "d23a185d 0267f735",
        "4 4": "b5225c39 f2b1c908",
        "5 5": "0e746c89 efa1d801",
        "6 6": "c7833337 cefd3930",
        "7 7": "80ef60fb bf1c4f60",
        "8 8": "709915f6 eeccf1ff",
        "9 9": "a025a95f af271428",
        "back 1": "14bd8880 39585146",
        "back 2": "26c97357 593533c7",
        "back 3": "9a5e1bd0 91cab7fc",
        "back 4": "59ff035b f4bbd857",
        "back 5": "ec7411ee 50f9f96f",
        "back 6": "9a715c48 9af4b234",
        "back 7": "3d077a47 9c1dd971",
        "back 8": "18edcec0 48aa9e67",
      }
    `);
  });

  it("renders every slide the same with reduced motion", async () => {
    reduced = true;
    expect(await walk(data)).toMatchInlineSnapshot(`
      {
        "1 1": "bd372efc 811c9dc5",
        "2 2": "14926a04 18cd6bc2",
        "3 3": "0742c925 18cd6bc2",
        "4 4": "2a87faa9 18cd6bc2",
        "5 5": "dad966e8 18cd6bc2",
        "6 6": "cb09bdf5 18cd6bc2",
        "7 7": "4c90599b 18cd6bc2",
        "8 8": "dff3b93b 18cd6bc2",
        "9 9": "a1c5746b 18cd6bc2",
        "back 1": "8affda16 18cd6bc2",
        "back 2": "c92f95ce 18cd6bc2",
        "back 3": "74fd242e 18cd6bc2",
        "back 4": "727c6ba3 18cd6bc2",
        "back 5": "42153522 18cd6bc2",
        "back 6": "ae46222d 18cd6bc2",
        "back 7": "69cc5382 18cd6bc2",
        "back 8": "905a0c36 18cd6bc2",
      }
    `);
  });

  it("renders and moves every slide of a full year the same", async () => {
    const { story } = await start(rich);
    expect(story.api.count).toMatchInlineSnapshot(`15`);
    story.destroy();
    expect(await walk(rich)).toMatchInlineSnapshot(`
      {
        "1 1": "fb4c9739 811c9dc5",
        "10 10": "62a399ca 8b01a1bc",
        "11 11": "b2543232 2a6e4b61",
        "12 12": "1577d7f2 9d6f0c0f",
        "13 13": "2f5b9c2d 9841d61e",
        "14 14": "16c16cb7 fd570d52",
        "15 15": "783a689f bf70568f",
        "2 2": "0b689093 407c9561",
        "3 3": "7bc5e5dc 0267f735",
        "4 4": "4a31127c 6822e4e7",
        "5 5": "a105cccc 93a9615f",
        "6 6": "03823a17 f6bc75f1",
        "7 7": "b1f885b8 5c27a2ed",
        "8 8": "c5c880ea 2efc2c55",
        "9 9": "5e4eed78 fc755156",
        "back 1": "31fe56dd 34698e42",
        "back 10": "a69ef606 cc59f04b",
        "back 11": "8dad1a3d cb2577e6",
        "back 12": "80fc0a1a 3df8d03d",
        "back 13": "85171b52 94f00410",
        "back 14": "7ee524aa 9d584a9f",
        "back 2": "3cdf9359 2b84c3f1",
        "back 3": "0dfac738 3df0fff0",
        "back 4": "02c06650 7c4bba29",
        "back 5": "5062b67d 374d4c50",
        "back 6": "ae1d904a d3232d55",
        "back 7": "fea4e1f0 5e9ab918",
        "back 8": "76ae074d 0466ae8a",
        "back 9": "53752215 e7402680",
      }
    `);
  });

  it("renders every slide of a full year the same with reduced motion", async () => {
    reduced = true;
    expect(await walk(rich)).toMatchInlineSnapshot(`
      {
        "1 1": "68dd8393 811c9dc5",
        "10 10": "143d4422 18cd6bc2",
        "11 11": "38042009 18cd6bc2",
        "12 12": "699a54a4 18cd6bc2",
        "13 13": "a020faac 18cd6bc2",
        "14 14": "22ecc672 18cd6bc2",
        "15 15": "6d055322 18cd6bc2",
        "2 2": "c613ba0b 18cd6bc2",
        "3 3": "c2efa684 18cd6bc2",
        "4 4": "f0e37887 18cd6bc2",
        "5 5": "f9b8a6f5 18cd6bc2",
        "6 6": "c705240f 18cd6bc2",
        "7 7": "12bd59f7 18cd6bc2",
        "8 8": "a1f6a810 18cd6bc2",
        "9 9": "1b1ce1a0 18cd6bc2",
        "back 1": "c46ba393 18cd6bc2",
        "back 10": "29b7e30c 18cd6bc2",
        "back 11": "7279ec8b 18cd6bc2",
        "back 12": "59ebe03e 18cd6bc2",
        "back 13": "ace473c7 18cd6bc2",
        "back 14": "420902af 18cd6bc2",
        "back 2": "ea384448 18cd6bc2",
        "back 3": "a7d568c7 18cd6bc2",
        "back 4": "493f206b 18cd6bc2",
        "back 5": "93ca41a1 18cd6bc2",
        "back 6": "32fedd9c 18cd6bc2",
        "back 7": "d5f06ce6 18cd6bc2",
        "back 8": "0ee8527c 18cd6bc2",
        "back 9": "1d9c37ef 18cd6bc2",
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
        "1 1": "8d256fda 811c9dc5",
        "2 2": "277b1ac8 407c9561",
        "3 3": "56455369 0267f735",
        "4 4": "e3b1f200 20372c55",
        "5 5": "7dfaf4f9 cefd3930",
        "6 6": "52f8ad37 db97f83b",
        "7 7": "10bfc3f6 44fbe5f0",
        "8 8": "107b9dfb 4bbd9dee",
        "back 1": "de010b4a 39585146",
        "back 2": "e4249705 593533c7",
        "back 3": "43488a38 38cdd6c7",
        "back 4": "e73d27fa 50f9f96f",
        "back 5": "ae6e9701 de59c4a9",
        "back 6": "ca7c8272 83331b82",
        "back 7": "f939a03c 82af229f",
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
        9,
        1,
        2,
      ]
    `);
    story.openShare(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(fnv(host.innerHTML)).toMatchInlineSnapshot(`"671db4fb"`);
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
