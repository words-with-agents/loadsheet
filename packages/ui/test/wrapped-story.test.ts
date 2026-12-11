// @vitest-environment happy-dom
import { type WrappedData, wrappedData } from "@loadsheet/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { exampleReport } from "../src/index";
import { COPY } from "../src/lib/wrapped/copy";
import { ICONS } from "../src/lib/wrapped/icons";
import { shareInputFromWrapped } from "../src/lib/wrapped/share-input";
import { mountWrapped } from "../src/lib/wrapped/story";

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
    swears: { joder: 2, fuck: 7, "you're useless": 1, wtf: 4 },
    polite: { please: 9, thanks: 6, gracias: 2 },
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
      `${storyHash(host)} ${fnv(log.join("\n"))}`;
  }
  // and back again, so every slide's leaving runs from its next
  for (let n = story.api.count - 1; n >= 1; n--) {
    log = [];
    story.api.go(n);
    await vi.advanceTimersByTimeAsync(4000);
    out[`back ${n}`] = `${storyHash(host)} ${fnv(log.join("\n"))}`;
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
        "1 1": "86ae812f 811c9dc5",
        "10 10": "afb2b98f a167abae",
        "2 2": "0fae07ff e57963ba",
        "3 3": "652e399e b0fbcd67",
        "4 4": "05f65b41 732198a7",
        "5 5": "7bcd56c4 65cdb44b",
        "6 6": "cd266f71 18cb0e0c",
        "7 7": "acf23a80 cefd3930",
        "8 8": "e4665432 80181cf7",
        "9 9": "6f61e535 9af7dcba",
        "back 1": "b8a5ccc4 225994ea",
        "back 2": "0996b6c4 f21c4cfa",
        "back 3": "93b21867 eddcda69",
        "back 4": "c63ec98f b477e935",
        "back 5": "06516b56 d5036f80",
        "back 6": "0ed76331 50f9f96f",
        "back 7": "62773807 98c2f473",
        "back 8": "676863f2 94f00410",
        "back 9": "29e6679f 9d584a9f",
      }
    `);
  });

  it("renders every slide the same with reduced motion", async () => {
    reduced = true;
    expect(await walk(data)).toMatchInlineSnapshot(`
      {
        "1 1": "e07ce135 811c9dc5",
        "10 10": "37ab0b01 18cd6bc2",
        "2 2": "8a43983f 18cd6bc2",
        "3 3": "e0094892 18cd6bc2",
        "4 4": "4e1d3324 18cd6bc2",
        "5 5": "cd40a520 18cd6bc2",
        "6 6": "239e2daa 18cd6bc2",
        "7 7": "53d723ad 18cd6bc2",
        "8 8": "347b5967 18cd6bc2",
        "9 9": "c1cae89f 18cd6bc2",
        "back 1": "e671ab89 18cd6bc2",
        "back 2": "0300901a 18cd6bc2",
        "back 3": "e6336281 18cd6bc2",
        "back 4": "c0b4523b 18cd6bc2",
        "back 5": "965b21fc 18cd6bc2",
        "back 6": "182a5f27 18cd6bc2",
        "back 7": "36d047af 18cd6bc2",
        "back 8": "25e6cf5c 18cd6bc2",
        "back 9": "aec8fd80 18cd6bc2",
      }
    `);
  });

  it("renders and moves every slide of a full year the same", async () => {
    const { story } = await start(rich);
    expect(story.api.count).toMatchInlineSnapshot(`16`);
    story.destroy();
    expect(await walk(rich)).toMatchInlineSnapshot(`
      {
        "1 1": "24bb5462 811c9dc5",
        "10 10": "6bbb88d6 fd3f5222",
        "11 11": "9309267d 2a6e4b61",
        "12 12": "f2cd36e6 9d6f0c0f",
        "13 13": "5ea44b2e f0af2964",
        "14 14": "b84a1e96 a2be6b49",
        "15 15": "6dfae450 99960d6a",
        "16 16": "ca220f12 76fb1208",
        "2 2": "a9f38d22 e57963ba",
        "3 3": "1581e9d1 b0fbcd67",
        "4 4": "dd190fd5 cf523285",
        "5 5": "2c4e12f9 5519e465",
        "6 6": "3636ba48 69af0a85",
        "7 7": "1cf692c8 1b7f73ca",
        "8 8": "453a0415 37306cf3",
        "9 9": "f569ffe5 3d0e2df5",
        "back 1": "e6abca88 225994ea",
        "back 10": "97dc4e69 33dc82c3",
        "back 11": "c0b253c9 dd5973eb",
        "back 12": "dc710478 b3c6079c",
        "back 13": "c2cc6d64 fc139441",
        "back 14": "81a559c9 76035557",
        "back 15": "efcb0295 85911ee2",
        "back 2": "45438616 f21c4cfa",
        "back 3": "bc419e48 602f2667",
        "back 4": "aed76aa6 a34a1d7f",
        "back 5": "09b3c1a6 374d4c50",
        "back 6": "56c3bedf d3232d55",
        "back 7": "a2873678 88611497",
        "back 8": "00fe858e b08b3cf1",
        "back 9": "5a4610e7 2eed4be6",
      }
    `);
  });

  it("renders every slide of a full year the same with reduced motion", async () => {
    reduced = true;
    expect(await walk(rich)).toMatchInlineSnapshot(`
      {
        "1 1": "66b16de4 811c9dc5",
        "10 10": "f1b3ae99 18cd6bc2",
        "11 11": "71f1c1fc 18cd6bc2",
        "12 12": "b0ffeb5a 18cd6bc2",
        "13 13": "95618aef 18cd6bc2",
        "14 14": "3626081b 18cd6bc2",
        "15 15": "d6d28fe3 18cd6bc2",
        "16 16": "f4a85e37 18cd6bc2",
        "2 2": "dc5c32e2 18cd6bc2",
        "3 3": "3d2f82cd 18cd6bc2",
        "4 4": "af79c8ec 18cd6bc2",
        "5 5": "ee9e9f02 18cd6bc2",
        "6 6": "de47989a 18cd6bc2",
        "7 7": "789822bc 18cd6bc2",
        "8 8": "25aa5c4b 18cd6bc2",
        "9 9": "fd0563ce 18cd6bc2",
        "back 1": "a7f0ce7b 18cd6bc2",
        "back 10": "150e7906 18cd6bc2",
        "back 11": "f88bd4aa 18cd6bc2",
        "back 12": "b152e239 18cd6bc2",
        "back 13": "bbca9891 18cd6bc2",
        "back 14": "c7d8c01c 18cd6bc2",
        "back 15": "c6bd4b9c 18cd6bc2",
        "back 2": "67056fb8 18cd6bc2",
        "back 3": "2283131b 18cd6bc2",
        "back 4": "d7620c5b 18cd6bc2",
        "back 5": "5d478e3f 18cd6bc2",
        "back 6": "38fd0906 18cd6bc2",
        "back 7": "fcdc0df6 18cd6bc2",
        "back 8": "c70c0286 18cd6bc2",
        "back 9": "b679d381 18cd6bc2",
      }
    `);
  });

  // walks the story to the slide with the two rains, returning its text and each half's words
  async function toneWords(D: WrappedData) {
    const { host, story } = await start(D);
    for (let n = 1; n <= story.api.count; n++) {
      story.api.go(n);
      await vi.advanceTimersByTimeAsync(4000);
      if (host.querySelector("#story .t.rain")) {
        const half = (tid: string) => [
          ...host.querySelectorAll<HTMLElement>(`#story .t.rain[data-tid=${tid}] .drop`),
        ];
        const seen = {
          text: host.querySelector("#text")!.textContent,
          swears: half("dr"),
          polite: half("lr"),
        };
        story.destroy();
        return seen;
      }
    }
    throw new Error("no tone words slide");
  }

  it("rains the swears on the dark half, the most typed last and red, and the polite words on the light one", async () => {
    const { text, swears, polite } = await toneWords(rich);
    // biggest last, so it lands on the bottom row
    expect(swears.map((w) => w.textContent)).toEqual(["you're useless", "joder", "wtf", "fuck"]);
    expect(swears.at(-1)!.style.color).toBe("#f87171");
    expect(swears.filter((w) => w.style.color === "#f87171")).toHaveLength(1);
    expect(polite.map((w) => w.textContent)).toEqual(["gracias", "thanks", "please"]);
    expect(polite.every((w) => w.style.color !== "#f87171")).toBe(true);
    expect(text).toContain("14swears");
    expect(text).toContain("17polite words");
    expect(text).toContain("You were polite in 80 of 900 prompts and swore in 12.");
    const shared = JSON.stringify(shareInputFromWrapped(rich));
    for (const word of [...Object.keys(rich.tone!.swears!), ...Object.keys(rich.tone!.polite!)])
      expect(shared).not.toContain(word);
  });

  it("leaves a half without rain when its list never came up", async () => {
    const { swears: _s, ...polite } = rich.tone!;
    const never = await toneWords({ ...rich, tone: { ...polite, swore: 0 } });
    expect(never.swears).toEqual([]);
    expect(never.text).toContain("Not one swear");
    expect(never.text).toContain("You were polite in 80 of 900 prompts and never swore once.");
    const { polite: _p, ...swears } = rich.tone!;
    const rude = await toneWords({ ...rich, tone: { ...swears, thanked: 0 } });
    expect(rude.polite).toEqual([]);
    expect(rude.text).toContain("Not one please");
    expect(rude.text).toContain("You swore in 12 of 900 prompts and never said please or thanks.");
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
        "1 1": "1242d983 811c9dc5",
        "2 2": "2b2e87db e57963ba",
        "3 3": "00ecaa9a b0fbcd67",
        "4 4": "9603ca65 732198a7",
        "5 5": "e3a7d520 245701e9",
        "6 6": "ebdd392e cefd3930",
        "7 7": "c3e4dcf8 bf1c4f60",
        "8 8": "87551be3 eeccf1ff",
        "9 9": "837eb9ed af271428",
        "back 1": "fa418de7 225994ea",
        "back 2": "e5cb0035 f21c4cfa",
        "back 3": "cec29a9e 178264e4",
        "back 4": "a63f0b06 2f32ce01",
        "back 5": "8409b9b4 50f9f96f",
        "back 6": "58f069ce 9af4b234",
        "back 7": "92ed756b 9c1dd971",
        "back 8": "4a62da8d 48aa9e67",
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
        10,
        1,
        2,
      ]
    `);
    story.openShare(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(fnv(host.innerHTML)).toMatchInlineSnapshot(`"be12fa50"`);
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
