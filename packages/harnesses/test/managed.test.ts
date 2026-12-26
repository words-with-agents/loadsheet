import { memoryFiles, type Files } from "@loadsheet/kit";
import { describe, expect, it } from "vite-plus/test";
import { readManagers } from "../src/managed.ts";

describe("readManagers", () => {
  it("reads and parses .skill-lock.json once per Files and shares parsing across Files via once", async () => {
    const lockJson = JSON.stringify({
      version: 3,
      skills: {
        alpha: { source: "acme/skills", sourceType: "github" },
        local: { source: "/home/jo/local", sourceType: "local" },
      },
    });
    const record = {
      "~/.agents/.skill-lock.json": lockJson,
      "~/.claude/skills/.fleetrc-manifest.json": JSON.stringify({
        version: 1,
        links: { fleet: { source: "my-pack" } },
      }),
      "~/.codex/skills/alpha/SKILL.md": "---\nname: alpha\n---\n",
    };

    const worked = new Map<(text: string) => unknown, Map<string, unknown>>();
    let parseRuns = 0;
    const sharedOnce: NonNullable<Files["once"]> = <T>(work: (text: string) => T, text: string) => {
      let map = worked.get(work);
      if (!map) worked.set(work, (map = new Map()));
      if (!map.has(text)) {
        parseRuns += 1;
        map.set(text, work(text));
      }
      return map.get(text) as T;
    };

    const makeFiles = () => {
      let lockReads = 0;
      const base = memoryFiles(record);
      const files: Files = {
        ...base,
        text: async (path) => {
          if (path.endsWith("/.skill-lock.json")) lockReads += 1;
          return base.text(path);
        },
        once: sharedOnce,
      };
      return { files, getLockReads: () => lockReads };
    };

    const first = makeFiles();
    const claudeSkills = await readManagers(first.files, "~/.claude/skills");
    const codexSkills = await readManagers(first.files, "~/.codex/skills");
    const commands = await readManagers(first.files, "~/.claude/commands");

    expect(claudeSkills("fleet")).toEqual({ managedBy: "fleetrc", pack: "my-pack" });
    expect(claudeSkills("alpha")).toEqual({ managedBy: "skills", pack: "acme/skills" });
    expect(codexSkills("alpha")).toEqual({ managedBy: "skills", pack: "acme/skills" });
    expect(codexSkills("local")).toEqual({ managedBy: "skills" });
    expect(commands("alpha")).toEqual({ managedBy: "hand" });
    expect(first.getLockReads()).toBe(1);
    expect(parseRuns).toBe(1);

    // A second Files sharing the same scan's `once` reuses the parsed lock map without re-parsing.
    const second = makeFiles();
    const secondSkills = await readManagers(second.files, "~/.codex/skills");
    expect(secondSkills("alpha")).toEqual({ managedBy: "skills", pack: "acme/skills" });
    expect(second.getLockReads()).toBe(1);
    expect(parseRuns).toBe(1);
  });
});
