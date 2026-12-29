import { performance } from "node:perf_hooks";
import { CANARY, sanitize } from "@loadsheet/fixtures";
import policy from "./fixtures/codex/policy.ts";
import { expect, it } from "vite-plus/test";
import { codexTranscripts, type CodexState } from "../src/codex-transcripts.ts";
import {
  expandBraces,
  readSkillListing,
  skillAt,
  skillReadPaths,
  type ListedInput,
} from "../src/codex-transcripts/listing.ts";

const path = "café/SKILL.md";
const filler = "const value = 123; ".repeat(5500);

it("sanitizes through the last SKILL.md in each word and preserves reads and public MCP names", () => {
  const input = "foo/SKILL.mdSKILL.md.extra; cat imagegen/SKILL.md && echo mcp__executor__run";
  expect(sanitize({ payload: { input, arguments: "a".repeat(50_000) } }, policy)).toEqual({
    payload: {
      input: `${CANARY} dir-1/file-1 ; cat imagegen/SKILL.md mcp__executor__tool-1`,
      arguments: CANARY,
    },
  });
});

it("bounds the whole brace product and preserves expansion order", () => {
  for (const count of [9, 16, 25, 1000]) {
    const input = "{a,b}".repeat(count) + "/SKILL.md";
    expect(expandBraces(input)).toEqual([input]);
  }
  expect(expandBraces("{a,b}".repeat(8))).toHaveLength(256);
  expect(expandBraces("{a,b}/{1,2}")).toEqual(["a/1", "a/2", "b/1", "b/2"]);
});

it("recognizes reads around long commands and keeps shell quoting and redirects intact", () => {
  const read = "cat " + path;
  for (const command of [
    filler + read,
    read + "; " + filler,
    filler + "/bin/cat <" + path,
    "c'a't " + path,
    "c\\at " + path,
    "bash -lc '" + read + "'",
    "echo x >&2; " + read,
  ])
    expect(skillReadPaths(command)).toEqual([path]);
  for (const command of [
    "grep " + path + " x".repeat(50000),
    filler + "# " + read,
    "printf '" + filler + read + "'",
    "cat <<EOF\n" + filler + read + "\nEOF",
  ])
    expect(skillReadPaths(command)).toEqual([]);
});

it("limits code-mode reads to actual shell calls, including nested calls", () => {
  const call = 'tools.exec_command({ cmd: "cat ' + path + '" })';
  const hidden = ["// " + call + "\n", "/* " + call + " */", "'" + call + "'", "$" + call];
  for (const fake of hidden) expect(skillReadPaths(filler + fake)).toEqual([]);
  expect(
    skillReadPaths(
      call +
        ";" +
        filler +
        hidden.join(";\n") +
        ";tools.shell({other:" +
        call +
        ", command:'head " +
        path +
        "'})",
    ),
  ).toEqual([path, path, path]);
});

it("parses skill listing lines in linear time without ReDoS and matches every edge case", () => {
  const roots = ["- `r0` = `/home/u/.agents/skills`", "- `r1` = `/home/u/.codex/plugins`"];
  const cases = [
    "- review: Reviews a branch. (file: r0/review/SKILL.md)",
    "- p:lint: (file: r1/lint/SKILL.md)",
    "- double-space:  (cloud package: r0/double-space/SKILL.md)",
    "- nested: Uses (file: fake) inside desc (file: r0/nested/SKILL.md)",
    "- colons: a: b: c (executor package: r0/colons/SKILL.md)",
    "- custom: Custom item (custom resource: r0/custom/SKILL.md)",
    "- fallback: desc (file: r0/fallback/SKILL.md) (file: )",
    "- empty-loc: desc (file: )",
    "- missing-close: desc (file: r0/a/SKILL.md",
    "- /invalid/name: desc (file: r0/x/SKILL.md)",
    "- cr-inside: desc\r (file: r0/cr/SKILL.md)",
    "not a bullet: desc (file: r0/nb/SKILL.md)",
  ];
  const state = codexTranscripts.initial();
  const emitted: ListedInput[] = [];
  readSkillListing([...roots, ...cases].join("\n"), state, (fact) => emitted.push(fact));
  expect(emitted).toEqual([
    { item: "skill:review", chars: cases[0]!.length + 1, bare: false },
    { item: "skill:p:lint", chars: cases[1]!.length + 1, bare: true },
    { item: "skill:double-space", chars: cases[2]!.length + 1, bare: true },
    { item: "skill:nested", chars: cases[3]!.length + 1, bare: false },
    { item: "skill:colons", chars: cases[4]!.length + 1, bare: false },
    { item: "skill:custom", chars: cases[5]!.length + 1, bare: false },
    { item: "skill:fallback", chars: cases[6]!.length + 1, bare: false },
  ]);
  expect(skillAt("/home/u/.agents/skills/nested/SKILL.md", state)).toBe("nested");
  expect(skillAt("/home/u/.agents/skills/colons/SKILL.md", state)).toBe("colons");
  expect(skillAt("/home/u/.agents/skills/custom/SKILL.md", state)).toBe("custom");

  // Adversarial 20 KB cubic ReDoS lines (with and without closing paren) must finish in < 5 ms.
  const redosNoClose = "- " + "a: (file: ".repeat(2048) + "x";
  const redosWithClose = "- " + "a: (notakind: ".repeat(1400) + "x)";
  const redosState = codexTranscripts.initial();
  const redosOut: ListedInput[] = [];
  const t0 = performance.now();
  readSkillListing(`${redosNoClose}\n${redosWithClose}`, redosState, (fact) => redosOut.push(fact));
  const elapsed = performance.now() - t0;
  expect(redosOut).toEqual([]);
  expect(elapsed).toBeLessThan(5);
});

it("resolves skillAt consistently across appended listings and JSON-resumed CodexState", () => {
  const state = codexTranscripts.initial();
  const emit = () => {};
  readSkillListing(
    [
      "- `r0` = `/home/u/.agents/skills`",
      "- `r1` = `/home/u/.codex/skills`",
      "- alpha: A. (file: r0/alpha/SKILL.md)",
      "- dup: Same name in two roots. (file: r0/dup/SKILL.md)",
      "- dup: Same name in two roots. (file: r1/dup/SKILL.md)",
      "- shared-a: First. (file: r0/common/SKILL.md)",
      "- shared-b: Second. (file: r1/common/SKILL.md)",
    ].join("\n"),
    state,
    emit,
  );

  expect(skillAt("/home/u/.agents/skills/alpha/SKILL.md", state)).toBe("alpha");
  expect(skillAt("/other/alpha/SKILL.md", state)).toBeUndefined();
  expect(skillAt("alpha/SKILL.md", state)).toBe("alpha");
  expect(skillAt("dup/SKILL.md", state)).toBe("dup");
  // Two distinct skills share `common/SKILL.md`, so relative suffix is ambiguous while absolute paths resolve.
  expect(skillAt("common/SKILL.md", state)).toBeUndefined();
  expect(skillAt("/home/u/.agents/skills/common/SKILL.md", state)).toBe("shared-a");
  expect(skillAt("/home/u/.codex/skills/common/SKILL.md", state)).toBe("shared-b");

  // Append more skills to the same `state.listed` array and verify incremental re-indexing.
  readSkillListing(
    ["- `r0` = `/home/u/.agents/skills`", "- beta: B. (file: r0/sub/beta/SKILL.md)"].join("\n"),
    state,
    emit,
  );
  expect(skillAt("/home/u/.agents/skills/sub/beta/SKILL.md", state)).toBe("beta");
  expect(skillAt("sub/beta/SKILL.md", state)).toBe("beta");

  // Resumed plain-JSON CodexState (as loaded from cache) must resolve identically.
  const resumed = JSON.parse(JSON.stringify(state)) as CodexState;
  expect(skillAt("/home/u/.agents/skills/alpha/SKILL.md", resumed)).toBe("alpha");
  expect(skillAt("/home/u/.agents/skills/sub/beta/SKILL.md", resumed)).toBe("beta");
  expect(skillAt("sub/beta/SKILL.md", resumed)).toBe("beta");
  expect(skillAt("dup/SKILL.md", resumed)).toBe("dup");
  expect(skillAt("common/SKILL.md", resumed)).toBeUndefined();
  expect(skillAt("/home/u/.codex/skills/common/SKILL.md", resumed)).toBe("shared-b");
});

it("handles long shell -c flags linearly and avoids stack overflow on 130k+ skill reads", () => {
  const longFlag = `-${"c".repeat(50_000)}!`;
  const t0 = performance.now();
  expect(skillReadPaths(JSON.stringify({ cmd: ["bash", longFlag, "cat a/SKILL.md"] }))).toEqual([]);
  expect(performance.now() - t0).toBeLessThan(100);
  expect(skillReadPaths(JSON.stringify({ cmd: ["bash", "-abCde", "cat a/SKILL.md"] }))).toEqual([
    "a/SKILL.md",
  ]);
  expect(skillReadPaths(JSON.stringify({ cmd: ["bash", "--c", "cat a/SKILL.md"] }))).toEqual([]);

  // All 4 push-spread sites must handle >125k items without V8 RangeError.
  expect(skillReadPaths("cat a/SKILL.md;".repeat(130_000))).toHaveLength(130_000);
  expect(skillReadPaths(`cat ${"a/SKILL.md ".repeat(130_000)}&& echo "x"`)).toHaveLength(130_000);
  expect(
    skillReadPaths('tools.exec_command({cmd:"cat a/SKILL.md"});'.repeat(130_000)),
  ).toHaveLength(130_000);
});

it("deduplicates large server listings and per-turn skill uses with O(1) Set lookups", () => {
  const state = codexTranscripts.initial();
  const meta = JSON.stringify({
    type: "session_meta",
    timestamp: "2026-11-20T10:00:00Z",
    payload: { id: "s1", originator: "codex_cli_rs", cwd: "/home/u" },
  });
  codexTranscripts.parse(meta, state);

  const tools: Record<string, string> = {};
  for (let i = 0; i < 3000; i += 1) tools[`mcp__srv_${i}`] = "desc";
  const listed = codexTranscripts.parse(
    JSON.stringify({
      type: "world_state",
      timestamp: "2026-11-20T10:00:01Z",
      payload: {
        state: {
          tools,
          host_skills: {
            body: [
              "- `r0` = `/home/u/.agents/skills`",
              "- alpha: A. (file: r0/alpha/SKILL.md)",
              "- beta: B. (file: r0/beta/SKILL.md)",
            ].join("\n"),
          },
        },
      },
    }),
    state,
  );
  expect(state.servers).toHaveLength(3000);
  expect(
    listed.filter((fact) => fact.type === "listed" && fact.item.startsWith("mcp:")),
  ).toHaveLength(3000);

  // Per-turn skill dedup works across JSON-resumed state and resets on turn_context.
  const readSkill = (name: string) =>
    JSON.stringify({
      type: "response_item",
      timestamp: "2026-11-20T10:00:02Z",
      payload: {
        type: "function_call",
        name: "read_file",
        arguments: JSON.stringify({ path: `/home/u/.agents/skills/${name}/SKILL.md` }),
      },
    });
  const firstUse = codexTranscripts.parse(readSkill("alpha"), state);
  expect(firstUse.filter((fact) => fact.type === "used")).toHaveLength(1);
  expect(
    codexTranscripts.parse(readSkill("alpha"), state).filter((fact) => fact.type === "used"),
  ).toHaveLength(0);

  const resumed = JSON.parse(JSON.stringify(state)) as CodexState;
  expect(
    codexTranscripts.parse(readSkill("alpha"), resumed).filter((fact) => fact.type === "used"),
  ).toHaveLength(0);
  expect(
    codexTranscripts.parse(readSkill("beta"), resumed).filter((fact) => fact.type === "used"),
  ).toHaveLength(1);

  codexTranscripts.parse(
    JSON.stringify({
      type: "turn_context",
      timestamp: "2026-11-20T10:00:03Z",
      payload: { model: "gpt-6.1-sol" },
    }),
    resumed,
  );
  expect(
    codexTranscripts.parse(readSkill("alpha"), resumed).filter((fact) => fact.type === "used"),
  ).toHaveLength(1);
});

it("matches ASCII and Unicode skills under the same root with or without aliases", () => {
  const aliases = codexTranscripts.initial();
  const absolute = codexTranscripts.initial();
  const root = "/home/u/.agents/skills";
  const names = ["alpha-1", "café", "日本語", "two words"];
  const list = (base: string) =>
    names.map((name) => `- ${name}: (file: ${base}/${name}/SKILL.md)`).join("\n");
  readSkillListing("- `r0` = `" + root + "`\n" + list("r0"), aliases, () => {});
  readSkillListing(list(root), absolute, () => {});
  expect(absolute.listed).toStrictEqual(aliases.listed);
  for (const name of names) expect(skillAt(`${root}/${name}/SKILL.md`, absolute)).toBe(name);
});
