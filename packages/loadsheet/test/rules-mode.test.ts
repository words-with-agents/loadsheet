import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { withRuleUsage, type StorePull, type TallyPart } from "@loadsheet/core";
import { defineHarness, threadHash, type Fact, type Harness } from "@loadsheet/kit";
import { scanMachine, type QueryMode } from "@loadsheet/kit/node";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

const NOW = new Date("2026-12-26T12:00:00.000Z");
const DAY_MS = 86_400_000;
const RECENT = new Date(NOW.getTime() - 2 * DAY_MS);
const RECENT_DAY = "2026-12-24";
const OLD = new Date(NOW.getTime() - 45 * DAY_MS);
const OLD_DAY = "2026-11-11";

let tmp: string;
let home: string;
let cacheDir: string;

beforeEach(async () => {
  tmp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "loadsheet-rules-mode-"));
  home = NodePath.join(tmp, "home");
  cacheDir = NodePath.join(tmp, "cache");
  await NodeFSP.mkdir(NodePath.join(home, ".fake/sessions"), { recursive: true });
});

afterEach(async () => {
  await NodeFSP.rm(tmp, { recursive: true, force: true });
});

const harness = defineHarness({
  id: "fake-rules",
  signals: {
    listing: "exact",
    modelUse: "exact",
    userUse: "exact",
    instructions: "none",
    mcp: "exact",
    tokens: "exact",
    usage: "exact",
    cacheTtl: "none",
    turns: "exact",
    hours: "exact",
    tools: "exact",
    limits: "none",
  },
  inventory: async () => [],
  machine: {
    home: (place) => `${place.home}/.fake`,
    sources: () => [],
    roots: (place) => [`${place.home}/.fake/sessions`],
    sessionId: (path) => NodePath.basename(path, ".jsonl"),
    inventory: async () => [],
    transcripts: {
      markers: ['"t":'],
      initial: () => ({}),
      parse(line): Fact[] {
        const rec = JSON.parse(line) as {
          t: string;
          day: string;
          id: string;
          agent?: string;
          at: number;
          since?: number;
          input?: number;
          type?: string;
        };
        const { day, id, agent, at } = rec;
        if (rec.t === "req") {
          return [
            {
              type: "usage-tokens",
              day,
              via: "cli",
              project: "owner/repo",
              thread: agent ? "subagent" : "main",
              model: "claude-sonnet-4-6",
              threadId: id,
              ...(agent ? { agent } : {}),
              at,
              since: rec.since ?? 0,
              input: rec.input ?? 0,
              output: 100,
              reasoning: 0,
              cacheRead: 50_000,
              cacheWrite: 1_000,
              cacheWrite5m: 1_000,
              cacheWrite1h: 0,
              cacheRewrite: 0,
            },
          ];
        }
        if (rec.t === "agent") {
          return [{ type: "usage-agent", threadId: id, agent: agent!, agentType: rec.type! }];
        }
        if (rec.t === "wake") {
          return [
            {
              type: "usage-wake",
              day,
              via: "cli",
              project: "owner/repo",
              thread: "main",
              threadId: id,
              kind: "pull",
            },
          ];
        }
        return [];
      },
    },
  },
});

describe("queries: 'rules' parity with queries: 'all' on withRuleUsage", () => {
  it("produces identical subagents, wakes and pullSpend while skipping unused query tables", async () => {
    const recentAt = Math.floor(RECENT.getTime() / 1000);
    const oldAt = Math.floor(OLD.getTime() / 1000);
    const mainId = threadHash("main-recent");
    const oldId = threadHash("main-old");
    const subId = threadHash("sub-1");

    const write = async (name: string, lines: object[], mtime: Date) => {
      const path = NodePath.join(home, ".fake/sessions", name);
      await NodeFSP.writeFile(path, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
      await NodeFSP.utimes(path, mtime, mtime);
    };

    await write(
      "main-recent.jsonl",
      [
        { t: "req", day: RECENT_DAY, id: mainId, at: recentAt, since: recentAt, input: 1000 },
        { t: "req", day: RECENT_DAY, id: mainId, at: recentAt + 60, since: recentAt, input: 2000 },
        { t: "agent", day: RECENT_DAY, id: mainId, agent: subId, type: "Explore", at: recentAt },
        {
          t: "req",
          day: RECENT_DAY,
          id: mainId,
          agent: subId,
          at: recentAt + 90,
          since: -1,
          input: 3000,
        },
        { t: "wake", day: RECENT_DAY, id: mainId, at: recentAt + 120 },
      ],
      RECENT,
    );
    await write(
      "main-old.jsonl",
      [
        { t: "req", day: OLD_DAY, id: oldId, at: oldAt, since: oldAt, input: 5000 },
        { t: "agent", day: OLD_DAY, id: oldId, agent: subId, type: "Explore", at: oldAt },
        { t: "req", day: OLD_DAY, id: oldId, agent: subId, at: oldAt + 30, since: -1, input: 4000 },
        { t: "wake", day: OLD_DAY, id: oldId, at: oldAt + 60 },
      ],
      OLD,
    );

    const storePulls: StorePull[] = [
      {
        day: RECENT_DAY,
        harness: "fake-rules",
        via: "cli",
        project: "owner/repo",
        model: "claude-sonnet-4-6",
        state: "open",
        id: mainId,
        linkedAt: recentAt + 30,
      },
      {
        day: OLD_DAY,
        harness: "fake-rules",
        via: "cli",
        project: "owner/repo",
        model: "claude-sonnet-4-6",
        state: "merged",
        id: oldId,
        linkedAt: oldAt + 10,
      },
    ];

    const run = async (queries: QueryMode) => {
      let parts: TallyPart[] = [];
      const scan = await scanMachine({
        harnesses: [harness as Harness],
        days: 30,
        tool: "loadsheet@0.0.0-test",
        machine: "test-machine",
        now: NOW,
        place: { home, env: {} },
        cacheDir,
        queries,
        onTallies: (read) => {
          parts = read.map(({ harness: h, items, tally }) => ({ harness: h, items, tally }));
        },
      });
      return { scan: withRuleUsage(scan, parts, { pulls: storePulls }), parts };
    };

    const allResult = await run("all");
    const rulesCold = await run("rules");
    const rulesWarm = await run("rules");

    expect(rulesCold.scan).toEqual(allResult.scan);
    expect(rulesWarm.scan).toEqual(allResult.scan);
    expect(rulesWarm.scan.usage?.subagents?.length).toBeGreaterThan(0);
    expect(rulesWarm.scan.usage?.wakes?.length).toBeGreaterThan(0);
    expect(rulesWarm.scan.usage?.pullSpend?.length).toBeGreaterThan(0);

    // Rules mode skips unused per-thread query tables
    expect(rulesWarm.parts[0]!.tally.threadTokens).toBeUndefined();
    expect(rulesWarm.parts[0]!.tally.threadTools).toBeUndefined();
    expect(rulesWarm.parts[0]!.tally.threadCompactions).toBeUndefined();
    expect(rulesWarm.parts[0]!.tally.firsts).toBeUndefined();
  });
});
