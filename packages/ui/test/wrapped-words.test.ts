import { wrappedData } from "@loadsheet/core";
import { describe, expect, it } from "vite-plus/test";
import { exampleReport } from "../src/index";
import { COPY, fill, mergeCopy } from "../src/lib/wrapped/copy";
import { ICONS } from "../src/lib/wrapped/icons";
import {
  HARNESS_NAMES,
  fmtSpan,
  modelName,
  provider,
  shareInputFromWrapped,
} from "../src/lib/wrapped/share-input";

describe("fill", () => {
  it("picks the singular for a count of one, however it is written", () => {
    expect(fill("{n} {n|time|times}", { n: 1 })).toBe("1 time");
    expect(fill("{n} {n|time|times}", { n: 3 })).toBe("3 times");
    expect(fill("{n} {n|time|times}", { n: "1" })).toBe("1 time");
    expect(fill("{n} {n|time|times}", { n: "1,000" })).toBe("1,000 times");
    expect(fill("{n|time|times}", { n: 0 })).toBe("times");
  });

  it("leaves a slot without a value as written, in either form", () => {
    expect(fill("{n|time|times} {x}", {})).toBe("{n|time|times} {x}");
    expect(fill("{a}", {})).toBe("{a}");
  });

  it("writes the value as text, whatever it is", () => {
    expect(fill("{a}{b}{c}", { a: null, b: undefined, c: 0 })).toBe("nullundefined0");
  });
});

describe("mergeCopy", () => {
  it("replaces a string, a nested one and a whole list, and adds nothing else", () => {
    const copy = mergeCopy({
      mark: "M",
      slides: { rhythm: { weekdays: ["a", "b"] }, tone: { head: "T" } },
    });
    expect(copy.mark).toBe("M");
    expect(copy.slides.tone.head).toBe("T");
    expect(copy.slides.tone.body).toBe(COPY.slides.tone.body);
    expect(copy.slides.rhythm.weekdays).toEqual(["a", "b"]);
    expect(copy.slides.rhythm.weekdayNames).toEqual(COPY.slides.rhythm.weekdayNames);
  });

  it("gives a copy of its own each time", () => {
    const a = mergeCopy(undefined);
    a.slides.tone.head = "changed";
    expect(mergeCopy(undefined).slides.tone.head).toBe(COPY.slides.tone.head);
    expect(COPY.slides.tone.head).not.toBe("changed");
  });

  it("ignores an override that is not an object", () => {
    for (const override of [null, "x", 5, true]) expect(mergeCopy(override)).toEqual(COPY);
  });
});

describe("Wrapped's names", () => {
  it("title-case an id it has no rule for, word by word", () => {
    expect(modelName("claude-sonnet-4-6")).toBe("Sonnet 4.6");
    expect(modelName("gpt-5-mini")).toBe("GPT-5 Mini");
    expect(modelName("gemini-2.5-pro")).toBe("Gemini 2.5 Pro");
    expect(modelName("o3")).toBe("O3");
    expect(modelName("grok-4-fast")).toBe("Grok 4 Fast");
    expect(modelName("5-turbo")).toBe("5 Turbo");
    expect(modelName("")).toBe("");
  });

  it("drop the release date from a Claude id", () => {
    expect(modelName("claude-haiku-4-5-20251001")).toBe("Haiku 4.5");
    expect(modelName("claude-sonnet-4-20250514")).toBe("Sonnet 4");
    expect(modelName("claude-opus-4-1-20250805")).toBe("Opus 4.1");
  });

  it("find the provider of every family and of none", () => {
    expect(provider("o3-mini")).toBe("openai");
    expect(provider("gemini-2.5-pro")).toBe("google");
    expect(provider("gpt-4o")).toBe("openai");
    expect(provider("llama-3")).toBeNull();
    expect(provider("")).toBeNull();
  });

  it("say a span in singular units and the first unit that fits", () => {
    const words = COPY.slides.rhythm.span;
    expect(fmtSpan(1, words)).toBe("1 hour");
    expect(fmtSpan(0.4, words)).toBe("0 hours");
    expect(fmtSpan(47.9, words)).toBe("48 hours");
    expect(fmtSpan(48, words)).toBe("2 days");
    expect(fmtSpan(24 * 30.44, words)).toBe("1 month");
    expect(fmtSpan(24 * 30.44 * 12, words)).toBe("1 year");
    expect(fmtSpan(24 * 30.44 * 24, words)).toBe("2 years");
  });
});

describe("shareInputFromWrapped's options", () => {
  const data = wrappedData(exampleReport, { icons: ICONS })!;
  const span = COPY.slides.rhythm.span;

  it("takes the harness name, the model name and the logo from its options", () => {
    const input = shareInputFromWrapped(data, {
      harness: "My Agent",
      span,
      modelName: (id) => `m:${id}`,
      logo: (k) => `logo:${k}`,
    });
    expect(input.setup?.harness).toBe("My Agent");
    expect(input.topModel?.name).toMatch(/^m:/);
    expect(input.topModel?.logo).toMatch(/^logo:/);
  });

  it("falls back to its own names and the data's icons", () => {
    const input = shareInputFromWrapped(data);
    const harness = data.derived.headlineHarness!;
    expect(input.setup?.harness).toBe(HARNESS_NAMES[harness] ?? harness);
    const top = [...data.models].sort((a, b) => b.share - a.share)[0]!;
    expect(input.topModel?.name).toBe(modelName(top.model));
    expect(input.topModel?.logo).toBe(data.icons?.[provider(top.model) ?? ""] ?? null);
    expect(input.agentTime).toBeNull();
  });

  it("writes the agent time only from half an hour and with unit words", () => {
    expect(
      shareInputFromWrapped({ ...data, agentTime: { ...data.agentTime!, hours: 0.4 } }, { span })
        .agentTime,
    ).toBeNull();
    expect(
      shareInputFromWrapped({ ...data, agentTime: { ...data.agentTime!, hours: 30 } }, { span })
        .agentTime,
    ).toBe("30 hours");
  });
});
