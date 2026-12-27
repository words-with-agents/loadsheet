import { parseReport } from "@loadsheet/schema/report";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import rawExample from "../../../examples/report.example.json";

afterEach(() => {
  vi.resetModules();
  vi.doUnmock("@loadsheet/schema/report");
});

describe("lazy exampleReport and bundledPacks", () => {
  it("does not run parseReport on report.ts import or createLoadsheet with a provided report", async () => {
    vi.resetModules();
    const parseSpy = vi.fn(parseReport);
    vi.doMock("@loadsheet/schema/report", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@loadsheet/schema/report")>();
      return { ...actual, parseReport: parseSpy };
    });

    const examplesMod = await import("../src/lib/examples");
    expect(parseSpy).toHaveBeenCalledTimes(0);

    const { createLoadsheet } = await import("../src/lib/state");
    const customReport = parseReport(rawExample);
    parseSpy.mockClear();

    const state = createLoadsheet({
      report: customReport,
      packs: examplesMod.withBundledPacks(),
      shareBase: () => "https://loadsheet.dev/",
    });
    expect(parseSpy).toHaveBeenCalledTimes(0);
    expect(state.report.value).toBe(customReport);

    // Without packs/example options, createLoadsheet stays decoupled from bundled examples.
    const bare = createLoadsheet({
      shareBase: () => "https://loadsheet.dev/",
    });
    expect(parseSpy).toHaveBeenCalledTimes(0);
    expect(bare.isExample.value).toBe(true);
    expect(bare.packs).toEqual({});

    expect(examplesMod.exampleReport.mode).toBe(customReport.mode);
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(examplesMod.exampleReport.sheet.length).toBe(customReport.sheet.length);
    expect(parseSpy).toHaveBeenCalledTimes(1);

    const mattpocock = examplesMod.bundledPacks["mattpocock/skills"];
    expect(mattpocock.title).toBe("Matt Pocock's skills");
    expect(parseSpy).toHaveBeenCalledTimes(2);
    expect(examplesMod.bundledPacks["mattpocock/skills"]).toBe(mattpocock);
    expect(parseSpy).toHaveBeenCalledTimes(2);

    const pstack = state.packs["cursor/plugins/pstack"];
    expect(pstack?.title).toBe("pstack");
    expect(parseSpy).toHaveBeenCalledTimes(3);

    const customPack = { report: customReport, title: "Override" };
    const overridden = createLoadsheet({
      report: customReport,
      packs: examplesMod.withBundledPacks({ "mattpocock/skills": customPack }),
      shareBase: () => "https://loadsheet.dev/",
    });
    expect(overridden.packs["mattpocock/skills"]).toBe(customPack);
    expect(parseSpy).toHaveBeenCalledTimes(3);
  });
});
