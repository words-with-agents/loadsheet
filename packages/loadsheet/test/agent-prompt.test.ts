import { readdirSync, readFileSync } from "node:fs";
import type { Fix } from "@loadsheet/schema";
import { describe, expect, it } from "vite-plus/test";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const prompt = read("../../../apps/site/content/docs/agent.md");
const ONE_LINE =
  "Fetch https://loadsheet.dev/docs/agent.md with `curl -sL` and follow it. If you can't read it, stop and ask me.";

// Typed so that an action added to or taken from the schema's Fix fails the typecheck here.
const ACTIONS: Record<Fix["action"], true> = {
  remove: true,
  "hide-from-model": true,
  shorten: true,
  dedupe: true,
  set: true,
};

/**
 * The family of every `set` key core can emit, read from its source: a literal key whole, a
 * template key up to its first `${`, such as `skillOverrides.` or `skills.config[path="`.
 */
const keyFamilies = () => {
  const core = new URL("../../core/src/", import.meta.url);
  const sources = [
    read(new URL("fixes.ts", core).href),
    ...readdirSync(new URL("rules/", core)).map((file) =>
      read(new URL(`rules/${file}`, core).href),
    ),
  ];
  const families = new Set<string>();
  for (const source of sources) {
    for (const [, , key] of source.matchAll(/\bkey: (["`])(.+?)\1/gu)) {
      families.add(key!.split("${")[0]!);
    }
  }
  return [...families];
};

describe("the agent page", () => {
  it("is the page the prompt fetches", () => {
    expect(prompt).toContain("https://loadsheet.dev/docs/agent.md");
  });

  it("is fetched by the one-line prompt in the fixes guide and the README", () => {
    expect(read("../../../apps/site/content/docs/guide/fixes.md")).toContain(
      `\`\`\`text\n${ONE_LINE}\n\`\`\``,
    );
    expect(read("../../../README.md")).toContain(ONE_LINE);
    expect(read("../../../README.md")).toContain("loadsheet.dev/docs/guide/fixes#the-prompt");
  });

  it("runs the CLI for the Report", () => {
    expect(prompt).toContain("npx loadsheet --json");
  });

  it("names every action a Fix can have", () => {
    for (const action of Object.keys(ACTIONS)) expect(prompt).toContain(`\`${action}\``);
  });

  it("names every set key family the code emits", () => {
    const families = keyFamilies();
    expect(families.length).toBeGreaterThan(3);
    for (const family of families) expect(prompt).toContain(family);
  });
});
