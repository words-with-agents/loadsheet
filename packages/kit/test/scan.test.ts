import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { CANARY, findCanary, findCanaryInDir } from "@loadsheet/fixtures";
import { parseScan, type Cell, type Item, type Scan, type SessionCell } from "@loadsheet/schema";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import {
  defineHarness,
  mergeScans,
  sha256,
  type Fact,
  type Harness,
  type SessionDriver,
} from "../src/index.ts";
import { scanMachine, scanWindow } from "../src/node/index.ts";

// A harness made up for these tests: its transcripts are JSONL under ~/.fake/sessions, and every
// line carries the session id and canary text that must stay out of the Scan and the cache.
interface FakeState {
  day?: string;
  via?: string;
  measured: boolean;
  listed: string[];
}

let parsed = 0;

const fake: Harness<FakeState> = defineHarness({
  id: "fake",
  signals: {
    listing: "exact",
    modelUse: "exact",
    userUse: "exact",
    instructions: "none",
    mcp: "exact",
    tokens: "exact",
    usage: "exact",
    cacheTtl: "none",
    turns: "none",
    hours: "none",
    tools: "none",
    limits: "none",
  },
  inventory: async () => [],
  machine: {
    home: (place) => `${place.home}/.fake`,
    sources: (place) => [`${place.home}/.fake/skills`, `${place.home}/.fake/AGENTS.md`],
    roots: (place) => [`${place.home}/.fake/sessions`],
    async inventory(files) {
      const items: Item[] = [];
      for (const path of files.paths) {
        const text = (await files.text(path)) ?? "";
        const name = path.endsWith("AGENTS.md") ? "AGENTS.md" : path.split("/").at(-2)!;
        const kind = path.endsWith("AGENTS.md") ? "instructions" : "skill";
        items.push({
          id: `${kind}:${name}`,
          ref: { kind, name },
          harnesses: ["fake"],
          scope: "user",
          managedBy: "hand",
          path,
          digest: await sha256(text),
          chars: { listed: text.length, body: 0 },
          modelInvocable: true,
        });
      }
      return items;
    },
    transcripts: {
      markers: ['"t":"'],
      initial: (): FakeState => ({ measured: false, listed: [] }),
      parse(line, state): Fact[] {
        parsed += 1;
        let value: Record<string, unknown>;
        try {
          value = JSON.parse(line);
        } catch {
          return [];
        }
        if (value.t === "start") {
          state.day = String(value.day);
          state.via = String(value.via);
          const version = typeof value.v === "string" ? { version: value.v } : {};
          return [{ type: "session", day: state.day, via: state.via, ...version }];
        }
        if (state.day === undefined || state.via === undefined) return [];
        const at = { day: state.day, via: state.via };
        if (value.t === "usage" && !state.measured) {
          state.measured = true;
          return [{ type: "tokens", ...at, tokens: Number(value.tokens) }];
        }
        if (value.t === "list") {
          const facts: Fact[] = [];
          for (const entry of value.items as Array<{ id: string; chars: number; bare: boolean }>) {
            if (state.listed.includes(entry.id)) continue;
            state.listed.push(entry.id);
            facts.push({
              type: "listed",
              ...at,
              item: entry.id,
              chars: entry.chars,
              bare: entry.bare,
            });
          }
          return facts;
        }
        if (value.t === "use") {
          return [
            { type: "used", ...at, item: String(value.item), by: value.by as "model" | "user" },
          ];
        }
        return [];
      },
    },
  },
});

interface SessionSpec {
  sid: string;
  day: string;
  via?: string;
  version?: string;
  tokens?: number;
  listed?: Array<[id: string, chars: number, bare: boolean]>;
  used?: Array<[id: string, by: "model" | "user"]>;
}

/** A session's transcript: every Fact the spec names, plus lines the parser must ignore. */
const transcript = (spec: SessionSpec): string => {
  const sid = spec.sid;
  const lines: unknown[] = [
    { x: "no marker", sid, text: `${CANARY} before the session` },
    { t: "start", sid, day: spec.day, via: spec.via ?? "cli", v: spec.version, cwd: "/secret" },
  ];
  if (spec.tokens !== undefined) {
    lines.push({ t: "usage", sid, tokens: spec.tokens }, { t: "usage", sid, tokens: 99999 });
  }
  const listing = (spec.listed ?? []).map(([id, chars, bare]) => ({ id, chars, bare }));
  lines.push({ t: "list", sid, items: listing, text: CANARY });
  lines.push({ t: "list", sid, items: listing });
  for (const [item, by] of spec.used ?? []) {
    lines.push({ t: "use", sid, item, by, input: `${CANARY} tool input` });
  }
  lines.push({ t: "text", sid, text: `${CANARY} assistant text` });
  return lines.map((line) => `${JSON.stringify(line)}\n`).join("");
};

const NOW = new Date("2026-11-24T15:00:00.000Z");
const DAYS = 7;
const RECENT = new Date("2026-11-23T08:00:00.000Z");
const LATER = new Date("2026-11-24T09:00:00.000Z");
const OLD = new Date("2026-10-01T00:00:00.000Z");

let tmp: string;

beforeEach(async () => {
  parsed = 0;
  tmp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "loadsheet-scan-"));
});

afterEach(async () => {
  await NodeFSP.rm(tmp, { recursive: true, force: true });
});

/** A home with the fake harness's sources and `sessions`, one transcript file each. */
const makeHome = async (name: string, sessions: SessionSpec[]): Promise<string> => {
  const home = NodePath.join(tmp, `home-${name}-private`);
  await NodeFSP.mkdir(`${home}/.fake/skills/alpha`, { recursive: true });
  await NodeFSP.mkdir(`${home}/.fake/sessions/project-private`, { recursive: true });
  await NodeFSP.writeFile(`${home}/.fake/skills/alpha/SKILL.md`, "---\nname: alpha\n---\n");
  await NodeFSP.writeFile(`${home}/.fake/AGENTS.md`, "Be brief.\n");
  for (const spec of sessions) await writeTranscript(home, spec.sid, transcript(spec), RECENT);
  return home;
};

it("reads only the requested parts of the same transcript and inventory", async () => {
  const home = await makeHome("tables", [{ sid: "one", day: "2026-11-23", tokens: 42 }]);
  const options = {
    days: DAYS,
    now: NOW,
    place: { home, env: {} },
    tool: "test",
    cacheDir: false,
  } as const;
  const unexpected = (): never => {
    throw new Error("unrequested source");
  };
  const machine = {
    ...fake.machine!,
    stores: unexpected,
    settings: unexpected,
    projects: unexpected,
  };
  const inventory = await scanMachine({
    ...options,
    harnesses: [{ ...fake, machine: { ...machine, roots: unexpected } }],
    talliesOnly: { items: true, transcripts: false, titles: false },
  });
  expect(parsed).toBe(0);
  expect(inventory.parts[0]!.items).toHaveLength(2);
  const transcripts = await scanMachine({
    ...options,
    harnesses: [{ ...fake, machine: { ...machine, sources: unexpected, inventory: unexpected } }],
    talliesOnly: { items: false, transcripts: true, titles: false },
  });
  expect(parsed).toBeGreaterThan(0);
  expect(transcripts.parts[0]!.items).toEqual([]);
  const both = await scanMachine({
    ...options,
    harnesses: [{ ...fake, machine }],
    talliesOnly: { items: true, transcripts: true, titles: false },
  });
  expect(both.parts).toStrictEqual([{ ...transcripts.parts[0], items: inventory.parts[0]!.items }]);
  await scanMachine({
    ...options,
    harnesses: [fake],
    onTallies: (parts, stores) => {
      expect(both.parts).toStrictEqual(
        parts.map(({ harness, items, tally }) => ({ harness, items, tally })),
      );
      expect(both.stores).toStrictEqual(stores);
    },
  });
});

const transcriptPath = (home: string, sid: string) =>
  `${home}/.fake/sessions/project-private/${sid}.jsonl`;

const writeTranscript = async (home: string, sid: string, text: string, mtime: Date) => {
  const path = transcriptPath(home, sid);
  await NodeFSP.writeFile(path, text);
  await NodeFSP.utimes(path, mtime, mtime);
};

const appendTranscript = async (home: string, sid: string, text: string, mtime: Date) => {
  const path = transcriptPath(home, sid);
  await NodeFSP.appendFile(path, text);
  await NodeFSP.utimes(path, mtime, mtime);
};

const sumOf = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

/** A cache file's lines, their fields split by tab. */
const readLines = async (file: string) =>
  (await NodeFSP.readFile(file, "utf8"))
    .split("\n")
    .slice(0, -1)
    .map((line) => line.split("\t"));

/**
 * Rewrites a cache file through `edit`, which gets its lines without their sums and the strings the
 * `S` lines hold. Every sum is recomputed as loadsheet would, unless `keepSums`, which leaves each
 * line the sum it had.
 */
const editCache = async (
  file: string,
  edit: (lines: string[][], strings: string[]) => void,
  keepSums = false,
) => {
  const all = await readLines(file);
  const sums = all.map((fields) => fields.at(-1)!);
  const lines = all.map((fields) => fields.slice(0, -1));
  const { generation } = JSON.parse(lines[0]![1]!) as { generation: string };
  const strings = lines
    .filter((fields) => fields[0] === "S")
    .flatMap((fields) => JSON.parse(fields[2]!) as string[]);
  edit(lines, strings);
  await NodeFSP.writeFile(
    file,
    lines
      .map((fields, index) => {
        const text = fields.join("\t");
        const sum = keepSums ? sums[index]! : sumOf(index === 0 ? text : `${generation}\t${text}`);
        return `${text}\t${sum}\n`;
      })
      .join(""),
  );
};

/** The first `F` line's field `at` (2 meta, 3 state, 4 tally), parsed, then written back as JSON. */
const editEntry = (lines: string[][], at: number, edit: (value: unknown[]) => void) => {
  const line = lines.find((fields) => fields[0] === "F")!;
  const value = JSON.parse(line[at]!) as unknown[];
  edit(value);
  line[at] = JSON.stringify(value);
};

const scan = (
  home: string,
  cacheDir: string | false,
  tool = "loadsheet@0.0.0-test",
  adapterModules?: readonly string[],
) =>
  scanMachine({
    harnesses: [fake as Harness],
    days: DAYS,
    tool,
    ...(adapterModules ? { adapterModules } : {}),
    machine: "test-machine",
    now: NOW,
    place: { home, env: {} },
    cacheDir,
  });

const cold = (home: string) => scan(home, false);

const SESSIONS: SessionSpec[] = [
  {
    sid: "sid-1a2b3c4d-private",
    day: "2026-11-22",
    version: "1.2.0",
    tokens: 1200,
    listed: [
      ["skill:alpha", 30, false],
      ["mcp:files", 11, false],
    ],
    used: [
      ["skill:alpha", "model"],
      ["skill:alpha", "user"],
      ["mcp:files", "model"],
    ],
  },
  {
    sid: "sid-5e6f7a8b-private",
    day: "2026-11-22",
    version: "1.3.0",
    tokens: 800,
    listed: [["skill:alpha", 9, true]],
  },
  {
    sid: "sid-9c0d1e2f-private",
    day: "2026-11-23",
    via: "app",
    listed: [["skill:alpha", 30, false]],
    used: [["skill:alpha", "model"]],
  },
  // Started before the window, though its file changed inside it.
  {
    sid: "sid-old0old0-private",
    day: "2026-11-01",
    tokens: 5,
    listed: [["skill:alpha", 30, false]],
  },
];

/**
 * Every numeric field of `merged`'s SessionCells and Cells totals the parts' sum, and is above 0
 * in each part. It reads fields generically, so a counter added later is checked too.
 */
const expectSummed = (merged: Scan, parts: Scan[]) => {
  const total = (rows: readonly object[], field: string) =>
    rows.reduce((sum, row) => sum + ((row as Record<string, unknown>)[field] as number), 0);
  for (const list of ["sessions", "cells"] as const) {
    const fields = Object.entries(merged[list][0]!)
      .filter(([, value]) => typeof value === "number")
      .map(([field]) => field);
    expect(fields.length).toBeGreaterThan(2);
    for (const field of fields) {
      for (const part of parts)
        expect(total(part[list], field), `${list}.${field}`).toBeGreaterThan(0);
      const sum = parts.reduce((acc, part) => acc + total(part[list], field), 0);
      expect(total(merged[list], field), `${list}.${field}`).toBe(sum);
    }
  }
};

const forbidden = (home: string, sessions: SessionSpec[]) => [
  home,
  tmp,
  "private",
  "/secret",
  ...sessions.flatMap((spec) => [spec.sid, `${spec.sid}.jsonl`]),
];

describe("scanMachine", () => {
  it("folds a machine's transcripts into a Scan that matches a hand count and parseScan", async () => {
    const home = await makeHome("one", SESSIONS);
    // A transcript that last changed before the window is not read.
    await writeTranscript(
      home,
      "sid-stale-private",
      transcript({ sid: "sid-stale-private", day: "2026-11-23", tokens: 1 }),
      OLD,
    );
    const result = await scan(home, NodePath.join(tmp, "cache"));

    expect(parseScan(result)).toEqual(result);
    expect(scanWindow(NOW, DAYS).window).toEqual(["2026-11-18", "2026-11-24"]);
    expect(result.window).toEqual(["2026-11-18", "2026-11-24"]);
    expect(result.coverage).toEqual([
      {
        machine: "test-machine",
        harness: "fake",
        installed: true,
        sessions: 3,
        versions: ["1.2.0", "1.3.0"],
        firstDay: "2026-11-22",
        lastDay: "2026-11-23",
        signals: fake.signals,
      },
    ]);
    expect(result.items.map((item) => [item.id, item.path])).toEqual([
      ["instructions:AGENTS.md", "~/.fake/AGENTS.md"],
      ["skill:alpha", "~/.fake/skills/alpha/SKILL.md"],
    ]);
    const session = (
      day: string,
      via: string,
      sessions: number,
      fixedTokens: number,
      measured: number,
    ): SessionCell => ({
      day,
      harness: "fake",
      via,
      sessions,
      fixedTokens,
      measured,
    });
    expect(result.sessions).toEqual([
      session("2026-11-22", "cli", 2, 2000, 2),
      session("2026-11-23", "app", 1, 0, 0),
    ]);
    const cell = (day: string, via: string, item: string, counts: Partial<Cell>): Cell => ({
      day,
      harness: "fake",
      via,
      item,
      sessions: 0,
      bare: 0,
      chars: 0,
      byModel: 0,
      byUser: 0,
      ...counts,
    });
    expect(result.cells).toEqual([
      cell("2026-11-22", "cli", "mcp:files", { sessions: 1, chars: 11, byModel: 1 }),
      cell("2026-11-22", "cli", "skill:alpha", {
        sessions: 2,
        bare: 1,
        chars: 39,
        byModel: 1,
        byUser: 1,
      }),
      cell("2026-11-23", "app", "skill:alpha", { sessions: 1, chars: 30, byModel: 1 }),
    ]);
    expect(findCanary(result, forbidden(home, SESSIONS))).toEqual([]);
  });

  it("reads a source file the harness names even when it is over 1 MiB", async () => {
    const home = await makeHome("large", []);
    const size = 2 * 1024 * 1024;
    await NodeFSP.writeFile(`${home}/.fake/AGENTS.md`, "x".repeat(size));
    const result = await cold(home);
    const agents = result.items.find((item) => item.id === "instructions:AGENTS.md")!;
    expect(agents.chars.listed).toBe(size);
  });

  it("writes what removing each Item reaches, worked out on the disk", async () => {
    const home = await makeHome("reach", []);
    // A second skill folder that is a link to the first: both Items are one file.
    await NodeFSP.symlink("alpha", `${home}/.fake/skills/beta`);
    const result = await cold(home);
    expect(parseScan(result)).toEqual(result);
    expect(result.items.map((item) => [item.path, item.reaches])).toEqual([
      ["~/.fake/AGENTS.md", []],
      ["~/.fake/skills/alpha/SKILL.md", ["~/.fake/skills/beta/SKILL.md"]],
      ["~/.fake/skills/beta/SKILL.md", ["~/.fake/skills/alpha/SKILL.md"]],
    ]);
    expect(findCanary(result, [home, tmp])).toEqual([]);
  });

  it("reports a harness whose home is missing as not installed", async () => {
    const result = await scan(NodePath.join(tmp, "empty-home"), false);
    expect(parseScan(result).coverage).toEqual([
      expect.objectContaining({ harness: "fake", installed: false, sessions: 0, versions: [] }),
    ]);
    expect(result.items).toEqual([]);
  });

  it("reads no transcripts and writes no cache for a harness without them", async () => {
    const home = await makeHome("inventory-only", SESSIONS);
    const full = fake.machine!;
    const inventoryOnly = defineHarness({
      id: "fake",
      signals: { ...fake.signals, listing: "none", modelUse: "none", userUse: "none" },
      inventory: async () => [],
      machine: {
        home: (place) => full.home(place),
        sources: (place) => full.sources(place),
        inventory: (files, place) => full.inventory(files, place),
      },
    });
    const result = await scanMachine({
      harnesses: [inventoryOnly as Harness],
      days: DAYS,
      tool: "loadsheet@0.0.0-test",
      machine: "test-machine",
      now: NOW,
      place: { home, env: {} },
      cacheDir: NodePath.join(tmp, "cache"),
    });
    expect(parsed).toBe(0);
    expect(parseScan(result).coverage).toEqual([
      expect.objectContaining({ harness: "fake", installed: true, sessions: 0, versions: [] }),
    ]);
    expect([result.sessions, result.cells]).toEqual([[], []]);
    expect(result.items.map((item) => item.id)).toEqual(["instructions:AGENTS.md", "skill:alpha"]);
    await expect(NodeFSP.readdir(NodePath.join(tmp, "cache"))).rejects.toThrow();
  });

  it("reads no inventory for a harness without transcripts whose home is missing", async () => {
    const home = await makeHome("not-installed", []);
    const full = fake.machine!;
    const absent = defineHarness({
      id: "absent",
      signals: fake.signals,
      inventory: async () => [],
      machine: {
        home: (place) => `${place.home}/.absent`,
        sources: (place) => full.sources(place),
        inventory: (files, place) => full.inventory(files, place),
      },
    });
    const result = await scanMachine({
      harnesses: [absent as Harness],
      days: DAYS,
      tool: "loadsheet@0.0.0-test",
      machine: "test-machine",
      now: NOW,
      place: { home, env: {} },
      cacheDir: false,
    });
    expect(result.coverage).toEqual([
      expect.objectContaining({ harness: "absent", installed: false, sessions: 0 }),
    ]);
    expect(result.items).toEqual([]);
  });

  it("keeps the fields of the harness listed first when a later one reports the same item", async () => {
    const home = await makeHome("two-harnesses", []);
    const full = fake.machine!;
    const later = defineHarness({
      id: "later",
      signals: fake.signals,
      inventory: async () => [],
      machine: {
        home: (place) => full.home(place),
        sources: (place) => full.sources(place),
        inventory: async (files, place) =>
          (await full.inventory(files, place)).map((item) => ({
            ...item,
            harnesses: ["later"],
            chars: { listed: 1, body: 1 },
            modelInvocable: false,
          })),
      },
    });
    const result = await scanMachine({
      harnesses: [fake as Harness, later as Harness],
      days: DAYS,
      tool: "loadsheet@0.0.0-test",
      machine: "test-machine",
      now: NOW,
      place: { home, env: {} },
      cacheDir: false,
    });
    const alone = await cold(home);
    expect(result.items).toEqual(
      alone.items.map((item) => ({ ...item, harnesses: ["fake", "later"] })),
    );
  });

  it("merging the Scans of two sets of sessions equals the Scan of both", async () => {
    const first = SESSIONS.slice(0, 2);
    // The second half shares a day and entrypoint with the first, so the merge sums cells with
    // the same key, and gives every counter a value, so a counter the merge drops shows.
    const second: SessionSpec[] = [
      ...SESSIONS.slice(2),
      {
        sid: "sid-3a4b5c6d-private",
        day: "2026-11-22",
        version: "2.0.0",
        tokens: 70,
        listed: [
          ["skill:alpha", 9, true],
          ["mcp:files", 5, true],
        ],
        used: [
          ["skill:alpha", "user"],
          ["mcp:files", "model"],
        ],
      },
    ];
    // The earlier Scan: two at one instant cannot be put in order, and keep no reach.
    const a = {
      ...(await cold(await makeHome("a", first))),
      scannedAt: "2026-11-24T14:00:00.000Z",
    };
    const b = await cold(await makeHome("b", second));
    const ab = await cold(await makeHome("ab", [...first, ...second]));

    const merged = mergeScans(a, b);
    expect(merged).toEqual(ab);
    expect(parseScan(merged)).toEqual(ab);
    expectSummed(merged, [a, b]);
    expect(merged.coverage[0]!.versions).toEqual(["1.2.0", "1.3.0", "2.0.0"]);
  });
});

describe("the scan cache", () => {
  const cacheDir = () => NodePath.join(tmp, "cache");

  it("reads only the lines appended since the last run, and gives the cold Scan", async () => {
    const home = await makeHome("warm", SESSIONS);
    await scan(home, cacheDir());

    parsed = 0;
    const unchanged = await scan(home, cacheDir());
    expect(parsed).toBe(0);
    expect(unchanged).toEqual(await cold(home));

    const appended = [
      { t: "use", sid: SESSIONS[0]!.sid, item: "skill:alpha", by: "model" },
      { t: "use", sid: SESSIONS[0]!.sid, item: "mcp:files", by: "user" },
      { t: "text", sid: SESSIONS[0]!.sid, text: CANARY },
    ];
    await appendTranscript(
      home,
      SESSIONS[0]!.sid,
      appended.map((line) => `${JSON.stringify(line)}\n`).join(""),
      LATER,
    );
    parsed = 0;
    const warm = await scan(home, cacheDir());
    expect(parsed).toBe(appended.length);
    expect(warm).toEqual(await cold(home));
    expect(warm.cells.find((cell) => cell.item === "skill:alpha")!.byModel).toBe(2);
  });

  it("counts an unterminated last line in this run only, and once it is complete, once", async () => {
    const home = await makeHome("tail", SESSIONS.slice(0, 1));
    const sid = SESSIONS[0]!.sid;
    const use = JSON.stringify({ t: "use", sid, item: "skill:alpha", by: "user" });
    await appendTranscript(home, sid, use, LATER);

    const first = await scan(home, cacheDir());
    expect(first).toEqual(await cold(home));
    expect(first.cells.find((cell) => cell.item === "skill:alpha")!.byUser).toBe(2);

    parsed = 0;
    expect(await scan(home, cacheDir())).toEqual(first);
    expect(parsed).toBe(1);

    await appendTranscript(home, sid, "\n", new Date(LATER.getTime() + 1000));
    parsed = 0;
    const completed = await scan(home, cacheDir());
    expect(parsed).toBe(1);
    expect(completed).toEqual(first);
  });

  it("gives the cold Scan after a transcript is rewritten, truncated or deleted", async () => {
    const home = await makeHome("change", SESSIONS);
    await scan(home, cacheDir());

    // Rewritten: same session, other counters, different bytes before the cached offset.
    await writeTranscript(
      home,
      SESSIONS[0]!.sid,
      transcript({ ...SESSIONS[0]!, tokens: 4321, used: [["mcp:files", "user"]] }),
      LATER,
    );
    const rewritten = await scan(home, cacheDir());
    expect(rewritten).toEqual(await cold(home));
    expect(rewritten.sessions[0]!.fixedTokens).toBe(4321 + 800);

    // Truncated: only the first lines are left.
    const path = transcriptPath(home, SESSIONS[1]!.sid);
    const text = await NodeFSP.readFile(path, "utf8");
    await writeTranscript(
      home,
      SESSIONS[1]!.sid,
      text.split("\n").slice(0, 3).join("\n") + "\n",
      LATER,
    );
    const truncated = await scan(home, cacheDir());
    expect(truncated).toEqual(await cold(home));

    await NodeFSP.rm(transcriptPath(home, SESSIONS[2]!.sid));
    const deleted = await scan(home, cacheDir());
    expect(deleted).toEqual(await cold(home));
    expect(deleted.sessions.map((cell) => cell.via)).toEqual(["cli"]);
  });

  it("keeps the files a run with `usageDays` does not list, until a full run finds one deleted", async () => {
    const home = await makeHome("bounded", SESSIONS);
    const old = transcriptPath(home, SESSIONS[0]!.sid);
    await NodeFSP.utimes(old, OLD, OLD);
    const first = await scan(home, cacheDir());
    const bounded = () =>
      scanMachine({
        harnesses: [fake as Harness],
        days: DAYS,
        usageDays: DAYS,
        tool: "loadsheet@0.0.0-test",
        machine: "test-machine",
        now: NOW,
        place: { home, env: {} },
        cacheDir: cacheDir(),
      });
    /** The keys of the cache's live file entries. */
    const cached = async () => {
      const keys = new Set<string>();
      const text = await NodeFSP.readFile(NodePath.join(cacheDir(), "fake.cache"), "utf8");
      for (const line of text.split("\n")) {
        const [kind, second, third] = line.split("\t");
        if (kind === "F") keys.add(second!);
        if (kind === "D" && second === "F") keys.delete(third!);
      }
      return keys;
    };
    const all = await cached();
    expect(all.size).toBe(SESSIONS.length);

    parsed = 0;
    await bounded();
    expect(await cached()).toEqual(all);
    expect(await scan(home, cacheDir())).toEqual(first);
    expect(parsed).toBe(0);

    await NodeFSP.rm(old);
    await bounded();
    expect(await cached()).toEqual(all);
    const full = await scan(home, cacheDir());
    expect((await cached()).size).toBe(SESSIONS.length - 1);
    expect(full).toEqual(await cold(home));
  });

  it("reads again from the start a transcript rewritten in place at the same size", async () => {
    const home = await makeHome("same-size", SESSIONS);
    await scan(home, cacheDir());

    // 1200 becomes 4321 near the start; the size and the bytes before the cached offset stay.
    const sid = SESSIONS[0]!.sid;
    const before = await NodeFSP.readFile(transcriptPath(home, sid), "utf8");
    const after = transcript({ ...SESSIONS[0]!, tokens: 4321 });
    expect(after.length).toBe(before.length);
    expect(after.slice(-64)).toBe(before.slice(-64));
    await writeTranscript(home, sid, after, LATER);

    const rewritten = await scan(home, cacheDir());
    expect(rewritten).toEqual(await cold(home));
    expect(rewritten.sessions[0]!.fixedTokens).toBe(4321 + 800);
  });

  it("reads again from the start a transcript rewritten near its start that then grew", async () => {
    const home = await makeHome("rewritten-grown", SESSIONS);
    await scan(home, cacheDir());

    // As above, and a line more: the file grew and the last bytes before the cached offset stay.
    const sid = SESSIONS[0]!.sid;
    const before = await NodeFSP.readFile(transcriptPath(home, sid), "utf8");
    const after = transcript({ ...SESSIONS[0]!, tokens: 4321 });
    expect(after.slice(-64)).toBe(before.slice(-64));
    const use = JSON.stringify({ t: "use", sid, item: "skill:alpha", by: "user" });
    await writeTranscript(home, sid, `${after}${use}\n`, LATER);

    const grown = await scan(home, cacheDir());
    expect(grown).toEqual(await cold(home));
    expect(grown.sessions[0]!.fixedTokens).toBe(4321 + 800);
  });

  it("reads again a transcript rewritten at the same size with its old mtime put back", async () => {
    const home = await makeHome("same-mtime", SESSIONS);
    await scan(home, cacheDir());
    // Long enough for the file system to give the rewrite a ctime of its own.
    await new Promise((resolve) => setTimeout(resolve, 30));

    const sid = SESSIONS[0]!.sid;
    await writeTranscript(home, sid, transcript({ ...SESSIONS[0]!, tokens: 4321 }), RECENT);

    const rewritten = await scan(home, cacheDir());
    expect(rewritten).toEqual(await cold(home));
    expect(rewritten.sessions[0]!.fixedTokens).toBe(4321 + 800);
  });

  it("starts cold on a cache changed by anything else, however well formed", async () => {
    const home = await makeHome("edited", SESSIONS.slice(0, 1));
    await scan(home, cacheDir());
    // The cached state forgets that the session was measured; resuming would measure it again.
    const file = NodePath.join(cacheDir(), "fake.cache");
    await editCache(
      file,
      (lines, strings) =>
        editEntry(lines, 3, (state) => {
          const measured = state.indexOf(strings.indexOf("measured")) + 1;
          expect(state[measured]).toBe(true);
          state[measured] = false;
        }),
      true,
    );

    const sid = SESSIONS[0]!.sid;
    await appendTranscript(home, sid, `${JSON.stringify({ t: "usage", sid, tokens: 9 })}\n`, LATER);
    const resumed = await scan(home, cacheDir());
    expect(resumed).toEqual(await cold(home));
    expect(resumed.sessions.map((cell) => cell.measured)).toEqual([1]);
  });

  it("reads a transcript from the start when resuming from its cached state fails", async () => {
    const home = await makeHome("bad-state", SESSIONS.slice(0, 1));
    await scan(home, cacheDir());
    // The cached state's `listed` becomes null, so the next list line throws in the parser.
    const file = NodePath.join(cacheDir(), "fake.cache");
    await editCache(file, (lines, strings) =>
      editEntry(lines, 3, (state) => {
        state[state.indexOf(strings.indexOf("listed")) + 1] = null;
      }),
    );

    const sid = SESSIONS[0]!.sid;
    const list = { t: "list", sid, items: [{ id: "skill:alpha", chars: 30, bare: false }] };
    await appendTranscript(home, sid, `${JSON.stringify(list)}\n`, LATER);
    const resumed = await scan(home, cacheDir());
    expect(resumed.sessions).toHaveLength(1);
    expect(resumed).toEqual(await cold(home));
  });

  it("starts cold on a corrupt cache or a new tool version", async () => {
    const home = await makeHome("corrupt", SESSIONS);
    const expected = await cold(home);
    const all = parsed;
    await scan(home, cacheDir());
    for (const name of await NodeFSP.readdir(cacheDir())) {
      await NodeFSP.writeFile(NodePath.join(cacheDir(), name), '{"layout":1,"files":');
    }
    parsed = 0;
    expect(await scan(home, cacheDir())).toEqual(expected);
    expect(parsed).toBe(all);

    parsed = 0;
    expect(await scan(home, cacheDir(), "loadsheet@9.9.9")).toEqual({
      ...expected,
      tool: "loadsheet@9.9.9",
    });
    expect(parsed).toBe(all);
  });

  it("stays warm on a new tool version until the code of the adapters or a dependency changes", async () => {
    const home = await makeHome("code", SESSIONS);
    const expected = await cold(home);
    const all = parsed;
    // An installed adapters package: its version, a helper its entry imports, and a dependency.
    const adapters = async (
      name: string,
      version = "1.0.0",
      helper = "1",
      dependency: string | false = "1",
      dependencyVersion = "1.0.0",
    ) => {
      const modules = NodePath.join(tmp, name, "node_modules");
      const files = {
        "adapters/package.json": { name: "adapters", version, dependencies: { reader: "^1.0.0" } },
        "adapters/dist/index.mjs": 'export * from "./helper.mjs";',
        "adapters/dist/helper.mjs": `export const helper = ${helper};`,
        ...(dependency
          ? {
              "reader/package.json": { name: "reader", version: dependencyVersion },
              "reader/index.mjs": `export const reader = ${dependency};`,
            }
          : {}),
      };
      for (const [path, content] of Object.entries(files)) {
        const file = NodePath.join(modules, path);
        await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true });
        await NodeFSP.writeFile(
          file,
          typeof content === "string" ? content : JSON.stringify(content),
        );
      }
      return [NodeURL.pathToFileURL(NodePath.join(modules, "adapters/dist/index.mjs")).href];
    };
    const read = async (tool: string, modules: readonly string[]) => {
      parsed = 0;
      expect(await scan(home, cacheDir(), tool, modules)).toEqual({ ...expected, tool });
      return parsed;
    };

    expect(await read("loadsheet@1.0.0", await adapters("first"))).toBe(all);
    // The next release, installed elsewhere, with the same code.
    expect(await read("loadsheet@1.0.1", await adapters("release", "1.0.1"))).toBe(0);
    expect(await read("loadsheet@1.0.2", await adapters("helper", "1.0.2", "2"))).toBe(all);
    expect(await read("loadsheet@1.0.2", await adapters("again", "1.0.2", "2"))).toBe(0);
    // A dependency's version says nothing of its code; its code does.
    expect(
      await read(
        "loadsheet@1.0.2",
        await adapters("dependency-version", "1.0.2", "2", "1", "1.0.1"),
      ),
    ).toBe(0);
    expect(await read("loadsheet@1.0.2", await adapters("dependency", "1.0.2", "2", "2"))).toBe(
      all,
    );
    // A dependency that cannot be found: nothing says which code it is, so no cache is trusted.
    const missing = await adapters("missing", "1.0.2", "2", false);
    expect(await read("loadsheet@1.0.2", missing)).toBe(all);
    expect(await read("loadsheet@1.0.2", missing)).toBe(all);
    // Nor for an adapter module that is in no package; without a cache its code is not looked at.
    await NodeFSP.writeFile(NodePath.join(tmp, "loose.mjs"), "");
    const loose = [NodeURL.pathToFileURL(NodePath.join(tmp, "loose.mjs")).href];
    expect(await read("loadsheet@1.0.2", loose)).toBe(all);
    expect(await read("loadsheet@1.0.2", loose)).toBe(all);
    expect(await scan(home, false, expected.tool, ["not-a-module-url"])).toEqual(expected);
  });

  it("leaves the cache file alone on a run that read nothing", async () => {
    const home = await makeHome("idle", SESSIONS);
    await scan(home, cacheDir());
    const file = NodePath.join(cacheDir(), "fake.cache");
    const before = await NodeFSP.stat(file);

    parsed = 0;
    const warm = await scan(home, cacheDir());
    expect(parsed).toBe(0);
    const after = await NodeFSP.stat(file);
    expect([after.ino, after.mtimeMs]).toEqual([before.ino, before.mtimeMs]);
    expect(warm).toEqual(await cold(home));

    await NodeFSP.rm(transcriptPath(home, SESSIONS[2]!.sid));
    await scan(home, cacheDir());
    // The entry is dropped by a line appended to the file.
    const dropped = await NodeFSP.stat(file);
    expect(dropped.ino).toBe(before.ino);
    expect(dropped.size).toBeGreaterThan(before.size);
    expect((await readLines(file)).at(-1)!.slice(0, 2)).toEqual(["D", "F"]);
  });

  it("reads again the one transcript whose cache entry is damaged", async () => {
    const home = await makeHome("damaged", SESSIONS);
    const expected = await cold(home);
    await scan(home, cacheDir());
    const file = NodePath.join(cacheDir(), "fake.cache");
    await editCache(file, (lines, strings) => {
      expect(lines.filter((fields) => fields[0] === "F")).toHaveLength(SESSIONS.length);
      editEntry(lines, 4, (tally) => {
        tally.splice(0, 4, [], [0, 0, 0, [strings.length, 1, 0, 0, 0, 0]], [], []);
      });
    });

    parsed = 0;
    expect(await scan(home, cacheDir())).toEqual(expected);
    expect(parsed).toBeGreaterThan(0);
    parsed = 0;
    expect(await scan(home, cacheDir())).toEqual(expected);
    expect(parsed).toBe(0);
  });

  it("holds no transcript text, session id, file name or home path", async () => {
    const home = await makeHome("clean", SESSIONS);
    const sid = SESSIONS[0]!.sid;
    await appendTranscript(home, sid, JSON.stringify({ t: "text", sid, text: CANARY }), LATER);
    await scan(home, cacheDir());
    await appendTranscript(home, sid, "\n", new Date(LATER.getTime() + 1000));
    await scan(home, cacheDir());

    expect((await NodeFSP.readdir(cacheDir())).length).toBeGreaterThan(0);
    expect(await findCanaryInDir(cacheDir(), forbidden(home, SESSIONS))).toEqual([]);
  });
});

describe("usage history", () => {
  // The fake harness, whose session start also says a usage session and its first request's tokens.
  const usageFake: Harness<FakeState> = defineHarness({
    ...fake,
    machine: {
      ...fake.machine!,
      transcripts: {
        ...fake.machine!.transcripts!,
        parse(line, state, place) {
          const facts = fake.machine!.transcripts!.parse(line, state, place);
          const start = facts.find((fact) => fact.type === "session");
          if (!start) return facts;
          const at = {
            day: start.day,
            via: start.via,
            project: "acme/app",
            thread: "main",
          } as const;
          return [
            ...facts,
            { type: "usage-session", ...at },
            {
              type: "usage-tokens",
              ...at,
              model: "m",
              input: 10,
              output: 1,
              reasoning: 0,
              cacheRead: 0,
              cacheWrite: 0,
              cacheWrite5m: 0,
              cacheWrite1h: 0,
              cacheRewrite: 0,
            },
          ];
        },
      },
    },
  });
  const usageScan = (home: string, cacheDir: string | false, usageDays?: number) =>
    scanMachine({
      harnesses: [usageFake as Harness],
      days: DAYS,
      ...(usageDays === undefined ? {} : { usageDays }),
      tool: "loadsheet@0.0.0-test",
      machine: "test-machine",
      now: NOW,
      place: { home, env: {} },
      cacheDir,
    });

  /** A home with one session in the window and one whose transcript last changed long before it. */
  const homeWithOld = async () => {
    const home = await makeHome("history", [SESSIONS[0]!]);
    const old = { sid: "sid-0ld5e55-private", day: "2026-09-30", tokens: 7 };
    await writeTranscript(
      home,
      old.sid,
      transcript({ ...old, listed: [["skill:alpha", 30, false]] }),
      OLD,
    );
    return home;
  };

  it("usage keeps days older than the window, session cells do not", async () => {
    const home = await homeWithOld();
    const cacheDir = NodePath.join(tmp, "cache");
    const result = await usageScan(home, cacheDir);

    expect(parseScan(result)).toEqual(result);
    expect(result.window).toEqual(["2026-11-18", "2026-11-24"]);
    expect(result.sessions.map((cell) => [cell.day, cell.sessions])).toEqual([["2026-11-22", 1]]);
    expect(result.cells.every((cell) => cell.day === "2026-11-22")).toBe(true);
    expect(result.coverage[0]).toMatchObject({
      sessions: 1,
      firstDay: "2026-11-22",
      lastDay: "2026-11-22",
    });
    expect(result.usage!.sessions.map((cell) => [cell.day, cell.sessions])).toEqual([
      ["2026-09-30", 1],
      ["2026-11-22", 1],
    ]);
    expect(result.usage!.tokens.map((cell) => [cell.day, cell.input])).toEqual([
      ["2026-09-30", 10],
      ["2026-11-22", 10],
    ]);

    // From the cache, the old file still counts towards usage alone, and is not read again.
    parsed = 0;
    expect(await usageScan(home, cacheDir)).toEqual(result);
    expect(parsed).toBe(0);
    expect(await usageScan(home, false)).toEqual(result);
    expect(await findCanaryInDir(cacheDir, forbidden(home, SESSIONS))).toEqual([]);
  });

  describe("a session driver", () => {
    // A driver whose records, `~/.drv/agents/<folder>/<id>.json`, name the session they drove.
    const driver: SessionDriver = {
      name: "drv-agents",
      harness: "drv",
      root: (place) => `${place.home}/.drv/agents`,
      depth: 1,
      read(text) {
        const record = JSON.parse(text) as { harness: string; sid: string; day: string };
        const at = { day: record.day, via: "drv", project: "acme/app", thread: "main" } as const;
        return {
          harness: record.harness,
          ids: [record.sid],
          via: "drv",
          facts: [{ type: "usage-session", ...at }],
        };
      },
    };
    const drivenFake: Harness<FakeState> = defineHarness({
      ...usageFake,
      machine: {
        ...usageFake.machine!,
        sessionId: (path) => NodePath.basename(path, ".jsonl"),
      },
    });
    const drivenScan = (home: string, cacheDir: string | false) =>
      scanMachine({
        harnesses: [drivenFake as Harness],
        drivers: [driver],
        days: DAYS,
        tool: "loadsheet@0.0.0-test",
        machine: "test-machine",
        now: NOW,
        place: { home, env: {} },
        cacheDir,
      });
    const recordsDir = (home: string) => `${home}/.drv/agents/project-private`;
    const writeRecord = async (home: string, name: string, record: object) => {
      await NodeFSP.mkdir(recordsDir(home), { recursive: true });
      await NodeFSP.writeFile(`${recordsDir(home)}/${name}.json`, JSON.stringify(record));
    };
    const vias = (scan: Scan) => ({
      sessions: scan.sessions.map((cell) => [cell.day, cell.via, cell.sessions, cell.fixedTokens]),
      cells: [...new Set(scan.cells.map((cell) => cell.via))],
      usage: scan.usage!.sessions.map((cell) => [cell.day, cell.harness, cell.via, cell.sessions]),
      tokens: scan.usage!.tokens.map((cell) => [cell.day, cell.via, cell.input]),
    });

    it("credits the sessions its records name from the cache, and back once they are gone", async () => {
      const home = await homeWithOld();
      const cacheDir = NodePath.join(tmp, "cache");
      const native = await drivenScan(home, cacheDir);
      expect(vias(native)).toEqual({
        sessions: [["2026-11-22", "cli", 1, 1200]],
        cells: ["cli"],
        usage: [
          ["2026-09-30", "fake", "cli", 1],
          ["2026-11-22", "fake", "cli", 1],
        ],
        tokens: [
          ["2026-09-30", "cli", 10],
          ["2026-11-22", "cli", 10],
        ],
      });

      // Both sessions it drove, the old one too, and one of a harness this scan reads nothing of.
      await writeRecord(home, "rec-1-private", {
        harness: "fake",
        sid: SESSIONS[0]!.sid,
        day: "2026-11-22",
      });
      await writeRecord(home, "rec-2-private", {
        harness: "fake",
        sid: "sid-0ld5e55-private",
        day: "2026-09-30",
      });
      await writeRecord(home, "rec-3-private", {
        harness: "other",
        sid: "sid-other-private",
        day: "2026-11-23",
      });
      await NodeFSP.writeFile(`${recordsDir(home)}/broken.json`, "{");
      parsed = 0;
      const driven = await drivenScan(home, cacheDir);
      expect(parsed).toBe(0);
      expect(parseScan(driven)).toEqual(driven);
      expect(vias(driven)).toEqual({
        sessions: [["2026-11-22", "drv", 1, 1200]],
        cells: ["drv"],
        usage: [
          ["2026-09-30", "fake", "drv", 1],
          ["2026-11-22", "fake", "drv", 1],
          ["2026-11-23", "other", "drv", 1],
        ],
        tokens: [
          ["2026-09-30", "drv", 10],
          ["2026-11-22", "drv", 10],
        ],
      });
      expect(await drivenScan(home, false)).toEqual(driven);

      await NodeFSP.rm(`${home}/.drv`, { recursive: true });
      parsed = 0;
      expect(await drivenScan(home, cacheDir)).toEqual(native);
      expect(parsed).toBe(0);
      const secrets = [...forbidden(home, SESSIONS), "sid-0ld5e55-private", "sid-other-private"];
      expect(await findCanaryInDir(cacheDir, secrets)).toEqual([]);
      expect(findCanary(JSON.stringify(driven), secrets)).toEqual([]);
    });

    it("is unread on its own row when its folder cannot be listed, and absent when it is not one", async () => {
      const home = await homeWithOld();
      await NodeFSP.mkdir(`${home}/.drv/agents`, { recursive: true });
      await NodeFSP.chmod(`${home}/.drv/agents`, 0o000);
      try {
        const result = await drivenScan(home, false);
        expect(vias(result).usage.map((cell) => cell[2])).toEqual(["cli", "cli"]);
        expect(result.coverage.find((row) => row.harness === "drv")).toMatchObject({
          installed: false,
          unread: ["drv-agents"],
        });
      } finally {
        await NodeFSP.chmod(`${home}/.drv/agents`, 0o755);
      }
      await NodeFSP.rm(`${home}/.drv/agents`, { recursive: true });
      await NodeFSP.writeFile(`${home}/.drv/agents`, "not a folder");
      const absent = await drivenScan(home, false);
      expect(absent.coverage.find((row) => row.harness === "drv")).toBeUndefined();
    });
  });

  it("keeps only the last `usageDays` days of usage when they are given", async () => {
    const home = await homeWithOld();
    const result = await usageScan(home, NodePath.join(tmp, "cache"), 30);
    expect(result.usage!.sessions.map((cell) => cell.day)).toEqual(["2026-11-22"]);
    expect(result.usage!.tokens.map((cell) => cell.day)).toEqual(["2026-11-22"]);
    expect(result.sessions.map((cell) => cell.day)).toEqual(["2026-11-22"]);
  });
});

describe("a parent transcript's names", () => {
  // The fake harness, where a subagent's `call` names a tool its parent's `names` lines verify.
  let collected = 0;
  const base = fake.machine!.transcripts!;
  const nested: Harness<FakeState> = defineHarness({
    ...fake,
    machine: {
      ...fake.machine!,
      transcripts: {
        ...base,
        parse(line, state, place, parentNames): readonly Fact[] {
          const value = JSON.parse(line) as { t?: string; name?: string };
          if (value.t !== "call") return base.parse(line, state, place, parentNames);
          parsed += 1;
          if (state.day === undefined || state.via === undefined) return [];
          const verified = value.name !== undefined && parentNames?.has(value.name);
          const item = verified ? `mcp:${value.name}` : "mcp:unverified";
          // Listed too: a Scan keeps no cell of an item nothing lists.
          const at = { day: state.day, via: state.via, item };
          return [
            { type: "listed", ...at, chars: 0, bare: false },
            { type: "used", ...at, by: "model" },
          ];
        },
        parent: {
          path: (child) => {
            const match = /^(.*)\/subagents\/[^/]+\.jsonl$/u.exec(child);
            return match ? `${match[1]}.jsonl` : undefined;
          },
          markers: ['"names"'],
          collect(line, names) {
            collected += 1;
            for (const name of (JSON.parse(line) as { names: string[] }).names) names.add(name);
          },
        },
      },
    },
  });
  const scanNested = (home: string, cacheDir: string | false) =>
    scanMachine({
      harnesses: [nested],
      days: DAYS,
      tool: "loadsheet@0.0.0-test",
      machine: "test-machine",
      now: NOW,
      place: { home, env: {} },
      cacheDir,
    });
  const json = (lines: unknown[]) => lines.map((line) => `${JSON.stringify(line)}\n`).join("");
  const start = { t: "start", day: "2026-11-23", via: "cli" };
  const sid = "sid-parent-private";
  const parentPath = (home: string) => transcriptPath(home, sid);
  const write = async (path: string, text: string, mtime = RECENT) => {
    await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
    await NodeFSP.writeFile(path, text);
    await NodeFSP.utimes(path, mtime, mtime);
  };
  const append = async (path: string, text: string) => {
    await NodeFSP.appendFile(path, text);
    await NodeFSP.utimes(path, LATER, LATER);
  };
  /** A parent that verifies `files`, and two subagents that call `files` and `search`. */
  const makeNested = async (parent = json([start, { t: "names", names: ["files"] }])) => {
    const home = NodePath.join(tmp, "home-nested-private");
    const subagents = `${home}/.fake/sessions/project-private/${sid}/subagents`;
    await write(parentPath(home), parent);
    for (const [agent, name] of [
      ["a", "files"],
      ["b", "search"],
    ])
      await write(`${subagents}/agent-${agent}.jsonl`, json([start, { t: "call", name }]));
    return home;
  };
  const items = (result: Scan) =>
    result.cells.flatMap((cell) => (cell.item.startsWith("mcp:") ? [cell.item] : [])).sort();
  const cacheDir = () => NodePath.join(tmp, "cache");

  beforeEach(() => {
    collected = 0;
  });

  it("reads each parent once on a cold run, and nothing on a warm one", async () => {
    const home = await makeNested();
    const first = await scanNested(home, cacheDir());
    expect(items(first)).toEqual(["mcp:files", "mcp:unverified"]);
    expect(collected).toBe(1);
    expect(first).toEqual(await scanNested(home, false));
    collected = 0;
    parsed = 0;
    expect(await scanNested(home, cacheDir())).toEqual(first);
    expect([collected, parsed]).toEqual([0, 0]);
  });

  it("resumes from any moment of an interrupted run, a parent not read yet included", async () => {
    const home = await makeNested();
    const use = { t: "use", item: "skill:alpha", by: "model" };
    const list = { t: "list", items: [{ id: "skill:alpha", chars: 30, bare: false }] };
    // Read first, being the largest; the first one alone passes the bytes a checkpoint waits for.
    for (const megabytes of [36, 34, 33]) {
      const padding = `${"x".repeat(1024 * 1024)}\n`.repeat(megabytes);
      await write(transcriptPath(home, `sid-${megabytes}`), json([start, list, use]) + padding);
    }
    const file = NodePath.join(cacheDir(), "fake.cache");
    // The cache folder as a kill at each moment of the run would leave it.
    const snapshots: string[] = [];
    const whole = await scanMachine({
      harnesses: [nested],
      days: DAYS,
      tool: "loadsheet@0.0.0-test",
      machine: "test-machine",
      now: NOW,
      place: { home, env: {} },
      cacheDir: cacheDir(),
      concurrency: 1,
      onProgress: ({ done, total }) => {
        if (done === total || !NodeFS.existsSync(file)) return;
        const snapshot = NodePath.join(tmp, `killed-${done}`);
        NodeFS.mkdirSync(snapshot);
        NodeFS.copyFileSync(file, NodePath.join(snapshot, "fake.cache"));
        snapshots.push(snapshot);
      },
    });
    expect(whole).toEqual(await scanNested(home, false));
    parsed = 0;
    await scanNested(home, false);
    const inFull = parsed;
    expect(snapshots.length).toBeGreaterThan(0);
    for (const snapshot of snapshots) {
      parsed = 0;
      expect(await scanNested(home, snapshot)).toEqual(whole);
      // At least the largest transcript's three lines are not read again.
      expect(parsed).toBeLessThanOrEqual(inFull - 3);
    }
  });

  it("resumes a grown parent and keeps its subagents when its names did not change", async () => {
    const home = await makeNested();
    await scanNested(home, cacheDir());
    await append(parentPath(home), json([{ t: "text", text: CANARY }]));
    collected = 0;
    parsed = 0;
    const grown = await scanNested(home, cacheDir());
    // The new line alone is parsed: the subagents' entries still hold.
    expect([collected, parsed]).toEqual([0, 1]);
    expect(grown).toEqual(await scanNested(home, false));
  });

  it("reads again only the subagents that looked up a name a grown parent now gives", async () => {
    const home = await makeNested();
    await scanNested(home, cacheDir());
    await append(parentPath(home), json([{ t: "names", names: ["search"] }]));
    collected = 0;
    parsed = 0;
    const grown = await scanNested(home, cacheDir());
    expect(items(grown)).toEqual(["mcp:files", "mcp:search"]);
    // The parent's new line, and the two lines of the subagent that called `search`.
    expect([collected, parsed]).toEqual([1, 3]);
    expect(grown).toEqual(await scanNested(home, false));
    collected = 0;
    parsed = 0;
    expect(await scanNested(home, cacheDir())).toEqual(grown);
    expect([collected, parsed]).toEqual([0, 0]);
  });

  it("reads a subagent again for a name it looked up before or after it resumed", async () => {
    const home = await makeNested();
    const child = NodePath.join(NodePath.dirname(parentPath(home)), sid, "subagents/agent-a.jsonl");
    await scanNested(home, cacheDir());
    await append(child, json([{ t: "call", name: "later" }]));
    parsed = 0;
    await scanNested(home, cacheDir());
    expect(parsed).toBe(1);

    // A rewritten parent no longer gives `files`, which only the lines before the resume used.
    await write(parentPath(home), json([start, { t: "names", names: ["later"] }]), LATER);
    const later = await scanNested(home, cacheDir());
    expect(items(later)).toEqual(["mcp:later", "mcp:unverified"]);
    expect(later).toEqual(await scanNested(home, false));
    await write(parentPath(home), json([start, { t: "names", names: ["files", "x"] }]));
    const both = await scanNested(home, cacheDir());
    expect(items(both)).toEqual(["mcp:files", "mcp:unverified"]);
    expect(both).toEqual(await scanNested(home, false));
  });

  it("counts the names of a parent's unterminated last line this run, and once it ends, keeps them", async () => {
    const tail = JSON.stringify({ t: "names", names: ["search"] });
    const home = await makeNested(json([start, { t: "names", names: ["files"] }]) + tail);
    const first = await scanNested(home, cacheDir());
    expect(items(first)).toEqual(["mcp:files", "mcp:search"]);
    expect(first).toEqual(await scanNested(home, false));

    await append(parentPath(home), "\n");
    collected = 0;
    parsed = 0;
    const ended = await scanNested(home, cacheDir());
    expect(ended).toEqual(first);
    // The parent resumes at its last line, whose names its subagents already had.
    expect([collected, parsed]).toEqual([1, 1]);
    collected = 0;
    parsed = 0;
    expect(await scanNested(home, cacheDir())).toEqual(first);
    expect([collected, parsed]).toEqual([0, 0]);
  });

  it("reads the names of a parent outside the files read, and again only once it changes", async () => {
    const home = await makeNested();
    await NodeFSP.utimes(parentPath(home), OLD, OLD);
    const usageDays = (cache: string | false) =>
      scanMachine({
        harnesses: [nested],
        days: DAYS,
        usageDays: DAYS,
        tool: "loadsheet@0.0.0-test",
        machine: "test-machine",
        now: NOW,
        place: { home, env: {} },
        cacheDir: cache,
      });
    const first = await usageDays(cacheDir());
    expect(items(first)).toEqual(["mcp:files", "mcp:unverified"]);
    expect(collected).toBe(1);
    expect(first).toEqual(await usageDays(false));
    collected = 0;
    expect(await usageDays(cacheDir())).toEqual(first);
    expect(collected).toBe(0);

    await NodeFSP.appendFile(parentPath(home), json([{ t: "names", names: ["search"] }]));
    await NodeFSP.utimes(parentPath(home), OLD, OLD);
    collected = 0;
    const changed = await usageDays(cacheDir());
    expect(items(changed)).toEqual(["mcp:files", "mcp:search"]);
    expect(collected).toBe(2);
  });
});
