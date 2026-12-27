// @vitest-environment happy-dom
import { wrappedData } from "@loadsheet/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { exampleReport } from "../src/lib/examples";
import { COPY } from "../src/lib/wrapped/copy";
import { ICONS } from "../src/lib/wrapped/icons";
import { mountWrapped } from "../src/lib/wrapped/story";
import * as blocks from "../src/lib/wrapped/story/blocks";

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

describe("Wrapped reflow avoidance", () => {
  beforeEach(() => {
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
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }));
    Object.defineProperty(document, "fonts", {
      configurable: true,
      value: { load: () => Promise.resolve([]), ready: Promise.resolve() },
    });
    Element.prototype.animate = function (this: Element) {
      return fakeAnimation(this);
    };
    Element.prototype.getAnimations = () => [];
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

  it("prepares text before moveBlock and updates brand without getComputedStyle", async () => {
    const data = wrappedData(exampleReport, { icons: ICONS })!;
    const host = document.createElement("div");
    document.body.append(host);
    const story = mountWrapped(host, data, { copy: COPY });
    await vi.advanceTimersByTimeAsync(50);

    const markEl = host.querySelector("#mark")!;
    const markBgEl = host.querySelector("#markBg")!;
    const textEl = host.querySelector("#text")!;

    let textPreparedBeforeMove: boolean | undefined;
    const origMove = blocks.moveBlock;
    vi.spyOn(blocks, "moveBlock").mockImplementation((st, B, T, o, V0s) => {
      textPreparedBeforeMove ??= textEl.querySelectorAll(".t:not(.leaving)").length > 0;
      return origMove(st, B, T, o, V0s);
    });
    const styleSpy = vi.spyOn(window, "getComputedStyle");

    story.api.go(2);
    expect(textPreparedBeforeMove).toBe(true);
    expect(styleSpy.mock.calls.some(([el]) => el === markEl || el === markBgEl)).toBe(false);

    styleSpy.mockClear();
    story.api.go(1);
    expect(styleSpy.mock.calls.some(([el]) => el === markEl || el === markBgEl)).toBe(false);
    expect(markEl.getAttribute("style")).toContain("scale(1.5)");

    story.destroy();
  });
});
