import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";
import { findCanary } from "@loadsheet/fixtures";
import { threadHash, type Harness } from "@loadsheet/kit";
import { readStore, scanMachine } from "@loadsheet/kit/node";
import { parseScan, type Scan } from "@loadsheet/schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  claudeCode,
  codex,
  grok,
  opencode,
  pi,
  hostAdapters,
  hostLineage,
  hostPullStores,
  hostUsageStores,
  sessionDrivers,
  sessionStores,
} from "../src/index.ts";
import { opencodeDb } from "../src/opencode-db.ts";
import { codexStateDb } from "../src/codex-state.ts";
import { noTokens, tokensOf } from "../src/store-facts.ts";
import { T3_SCHEMA } from "./t3-schema.ts";

const hostUsage = hostUsageStores[0]!;
const hostPulls = hostPullStores[0]!;

// Every session below is invented for these tests; nothing comes from a real machine.

const NOW = new Date("2026-11-24T15:00:00.000Z");
const IN = new Date("2026-11-22T10:00:00.000Z");
const OLD = new Date("2026-11-01T10:00:00.000Z");
const SECRET = "a private title canary";

let tmp: string;
let home: string;

beforeEach(async () => {
  tmp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "loadsheet-harness-stores-"));
  home = NodePath.join(tmp, "home");
  await NodeFSP.mkdir(home, { recursive: true });
});

afterEach(async () => {
  await NodeFSP.rm(tmp, { recursive: true, force: true });
});

const write = async (path: string, value: unknown) => {
  await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
  await NodeFSP.writeFile(path, typeof value === "string" ? value : JSON.stringify(value));
};

/** A Pi session file of one answer at `at`, under `~/.pi/agent/sessions`; returns its path. */
const piSession = async (id: string, at: Date, root = `${home}/.pi/agent/sessions`) => {
  const cwd = `${home}/code/app`;
  const timestamp = at.toISOString();
  const path = `${root}/--code-app--/${timestamp.replace(/[:.]/gu, "-")}_${id}.jsonl`;
  const lines = [
    { type: "session", version: 3, id, timestamp, cwd },
    {
      type: "message",
      id: "id-canary-entry",
      parentId: null,
      timestamp: new Date(at.getTime() + 1000).toISOString(),
      message: {
        role: "assistant",
        content: [{ type: "text", text: SECRET }],
        model: "pi-model",
        usage: { input: 30, output: 3, cacheRead: 0, cacheWrite: 0 },
        stopReason: "stop",
      },
    },
  ];
  await write(path, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
  await NodeFSP.utimes(path, at, at);
  return path;
};

const scan = (harnesses: Harness[], stores: typeof sessionStores | [] = [], drivers = false) =>
  scanMachine({
    harnesses,
    stores,
    ...(drivers ? { drivers: sessionDrivers } : {}),
    days: 7,
    // Bounded as `loadsheet usage --days 7` bounds it, so a row before the window is not read.
    usageDays: 7,
    tool: "loadsheet@0.0.0-test",
    machine: "test-machine",
    now: NOW,
    place: { home, env: {} },
    cacheDir: false,
  });

type TokenCell = NonNullable<Scan["usage"]>["tokens"][number];
const tokenRows = (result: Scan) =>
  result.usage!.tokens.map((cell: TokenCell) => ({
    key: `${cell.harness} ${cell.via} ${cell.day} ${cell.project} ${cell.thread} ${cell.model}`,
    counts: [
      cell.requests,
      cell.input,
      cell.output,
      cell.reasoning,
      cell.cacheRead,
      cell.cacheWrite,
    ],
  }));
const sessionRows = (result: Scan) =>
  Object.fromEntries(
    result.usage!.sessions.map((cell) => [
      `${cell.harness} ${cell.via} ${cell.day} ${cell.project} ${cell.thread}`,
      [cell.sessions, cell.compactions, cell.compacted],
    ]),
  );

const turnRows = (result: Scan) =>
  Object.fromEntries(
    (result.usage!.turns ?? []).map((cell) => [
      `${cell.harness} ${cell.via} ${cell.day} ${cell.project} ${cell.thread}`,
      [cell.turns, cell.interrupted, cell.timed, cell.durationMs],
    ]),
  );
const hourRows = (result: Scan) =>
  Object.fromEntries(
    (result.usage!.hours ?? []).map((cell) => [
      `${cell.harness} ${cell.day} ${cell.hour} ${cell.thread}`,
      [cell.requests, cell.turns],
    ]),
  );

const grokSession = async (
  cwd: string,
  id: string,
  files: { summary: object; usage: object; signals?: object },
  mtime = IN,
) => {
  const dir = `${home}/.grok/sessions/${encodeURIComponent(cwd)}/${id}`;
  await write(`${dir}/summary.json`, { info: { id, cwd }, ...files.summary });
  await write(`${dir}/usage.json`, { sessionId: id, ...files.usage });
  await write(`${dir}/signals.json`, files.signals ?? {});
  await NodeFSP.utimes(`${dir}/usage.json`, mtime, mtime);
};

const modelUsage = (
  input: number,
  cachedRead: number,
  creation: number,
  output: number,
  reasoning: number,
  calls: number,
) => ({
  inputTokens: input,
  cachedReadTokens: cachedRead,
  cacheCreationTokens: creation,
  outputTokens: output,
  reasoningTokens: reasoning,
  modelCalls: calls,
});

describe("store token counters", () => {
  it("carry a total with no split as unsplit, in no other counter", () => {
    const none = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };
    const total = tokensOf({ ...none, unsplit: 900 });
    expect(total).toMatchObject({ input: 0, output: 0, cacheRead: 0, unsplit: 900 });
    expect(noTokens(total)).toBe(false);
    expect("unsplit" in tokensOf(none)).toBe(false);
    expect(noTokens(tokensOf(none))).toBe(true);
  });
});

describe("Grok's session folders", () => {
  it("counts sessions, compactions and tokens per turn and model, by the day each turn ended", async () => {
    await grokSession(`${home}/code/app`, "id-canary-1", {
      summary: {
        created_at: "2026-11-20T23:50:00.123456789Z",
        current_model_id: "grok-4",
        generated_title: SECRET,
        git_remotes: ["git@github.com:Acme/App.git", "https://github.com/acme/app"],
      },
      usage: {
        turns: [
          {
            endedAt: "2026-11-20T23:59:00.500000000+00:00",
            modelUsage: { "grok-4": modelUsage(1000, 600, 100, 50, 20, 3) },
          },
          {
            endedAt: "2026-11-21T00:10:00.123456789+00:00",
            modelUsage: {
              "grok-4": modelUsage(500, 400, 0, 10, 0, 1),
              "grok-mini": modelUsage(200, 0, 0, 5, 0, 2),
            },
          },
          // A turn without tokens, as when it was cancelled before the model answered.
          { endedAt: "2026-11-21T00:20:00Z", inputTokens: 0, outputTokens: 0, modelCalls: 0 },
        ],
      },
      signals: { compactionCount: 2, contextTokensUsed: 1234 },
    });
    // No remotes: its folder is its project. No `modelUsage`: the turn's totals, under its model.
    await grokSession(`${home}/notes`, "id-canary-2", {
      summary: { created_at: "2026-11-22T08:00:00Z", session_kind: "headless" },
      usage: {
        turns: [
          {
            endedAt: "2026-11-22T08:01:00Z",
            primaryModelId: "grok-code",
            inputTokens: 10,
            outputTokens: 1,
          },
        ],
      },
    });
    // Last written before the window: not read.
    await grokSession(
      `${home}/old`,
      "id-canary-3",
      {
        summary: { created_at: "2026-10-30T08:00:00Z" },
        usage: {
          turns: [
            { endedAt: "2026-10-30T08:01:00Z", modelUsage: { m: modelUsage(9, 0, 0, 9, 0, 1) } },
          ],
        },
      },
      OLD,
    );

    const result = await scan([grok]);

    expect(parseScan(result)).toEqual(result);
    expect(result.sessions).toEqual([]);
    expect(tokenRows(result)).toEqual([
      { key: "grok cli 2026-11-20 acme/app main grok-4", counts: [3, 300, 50, 20, 600, 100] },
      { key: "grok cli 2026-11-21 acme/app main grok-4", counts: [1, 100, 10, 0, 400, 0] },
      { key: "grok cli 2026-11-21 acme/app main grok-mini", counts: [2, 200, 5, 0, 0, 0] },
      { key: "grok headless 2026-11-22 ~/notes main grok-code", counts: [1, 10, 1, 0, 0, 0] },
    ]);
    expect(sessionRows(result)).toEqual({
      "grok cli 2026-11-20 acme/app main": [1, 2, 1],
      "grok headless 2026-11-22 ~/notes main": [1, 0, 0],
    });
    expect(findCanary(result, [tmp, SECRET, "id-canary"])).toEqual([]);
  });
});

const sqlite = async (path: string, sql: string) => {
  await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  // A test database needs no sync to the disk after each insert.
  db.exec("PRAGMA synchronous = OFF");
  db.exec(sql);
  return db;
};

describe("OpenCode's database", () => {
  it("reduces a single pass in session order, skipping invalid timestamps", () => {
    const rows = [
      { at: IN.getTime(), compacted: 1, input: 4, reasoning: 3 },
      { at: "bad", compacted: 1, input: 7, reasoning: 5 },
      { at: IN.getTime(), compacted: 0, input: 0, reasoning: 0 },
    ];
    const facts = opencodeDb.facts(rows.values(), { home, env: {} });
    expect(facts.map((fact) => fact.type)).toEqual([
      "usage-session",
      "compaction",
      "usage-tokens",
      "usage-session",
    ]);
    expect(facts[2]).toMatchObject({ input: 4, output: 3, reasoning: 3 });
  });

  it("counts each session's sums on the day it was created, with its reasoning in its output", async () => {
    const db = await sqlite(
      `${home}/.local/share/opencode/opencode.db`,
      `CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, directory TEXT,
        title TEXT, model TEXT, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER,
        tokens_cache_read INTEGER, tokens_cache_write INTEGER, time_created INTEGER,
        time_updated INTEGER, time_compacting INTEGER)`,
    );
    const insert = db.prepare("INSERT INTO session VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
    const at = IN.getTime();
    const app = `${home}/code/app`;
    const model = JSON.stringify({ id: "claude-x", providerID: "anthropic", variant: "high" });
    insert.run("id-canary-1", "p", null, app, SECRET, model, 100, 10, 5, 50, 20, at, at, at + 1);
    insert.run(
      "id-canary-2",
      "p",
      "id-canary-1",
      app,
      SECRET,
      "gpt-y",
      7,
      3,
      0,
      0,
      0,
      at + 2,
      at,
      null,
    );
    insert.run("id-canary-3", "p", null, app, SECRET, model, 0, 0, 0, 0, 0, at + 3, at, null);
    insert.run(
      "id-canary-4",
      "p",
      null,
      app,
      SECRET,
      model,
      9,
      9,
      9,
      9,
      9,
      OLD.getTime(),
      at,
      null,
    );
    db.close();

    const result = await scan([opencode]);

    expect(parseScan(result)).toEqual(result);
    expect(tokenRows(result)).toEqual([
      { key: "opencode cli 2026-11-22 ~/code/app main claude-x", counts: [1, 100, 15, 5, 50, 20] },
      { key: "opencode cli 2026-11-22 ~/code/app subagent gpt-y", counts: [1, 7, 3, 0, 0, 0] },
    ]);
    expect(sessionRows(result)).toEqual({
      "opencode cli 2026-11-22 ~/code/app main": [2, 1, 1],
      "opencode cli 2026-11-22 ~/code/app subagent": [1, 0, 0],
    });
    expect(result.coverage.find((row) => row.harness === "opencode")?.unread).toBeUndefined();
    expect(findCanary(result, [tmp, SECRET, "id-canary"])).toEqual([]);
  });

  it("lists the database as unread when it cannot be read", async () => {
    await write(`${home}/.local/share/opencode/opencode.db`, "not a database\n");
    const result = await scan([opencode]);
    expect(result.coverage.find((row) => row.harness === "opencode")?.unread).toEqual([
      "opencode.db",
    ]);
    expect(result.usage).toBeUndefined();
  });
});

it("expires pulls at the earliest fresh observation, including unattributed rows", () => {
  const expiry = (seen: number | null) => {
    const expires = vi.fn();
    const rows = [
      { state: "open", stale: 0, seen: 2440590.5 },
      { state: "merged", stale: 0, seen: 2440587.5 },
      { state: "open", stale: 1, seen: 2440587.5 },
      { state: "open", stale: 0, seen },
    ];
    hostPulls.facts(rows.values(), { home, env: {} }, expires);
    return expires;
  };
  expect(expiry(2440588.5)).toHaveBeenCalledWith(8 * 86_400_000);
  expect(expiry(null)).toHaveBeenCalledWith(0);
  const expires = vi.fn();
  hostPulls.facts([{ state: "closed" }], { home, env: {} }, expires);
  expect(expires).not.toHaveBeenCalled();
});

const usage = (input: number, cached: number, output: number, reasoning: number, creation = 0) =>
  JSON.stringify({
    text: SECRET,
    turnTokenUsage: {
      inputTokens: input,
      cachedInputTokens: cached,
      cacheCreationTokens: creation,
      outputTokens: output,
      reasoningTokens: reasoning,
    },
    tokenUsage: { inputTokens: 999_999 },
  });

const piRef = (nativeId: string) => ({ nativeThreadRef: { driver: "pi", nativeId } });
const piUsage = (file: string, inputTokens: number, outputTokens: number, model?: string) =>
  JSON.stringify({
    ...piRef(file),
    model,
    tokenUsage: { inputTokens, cachedInputTokens: 25, outputTokens, usedTokens: 999_999 },
  });

const makeT3 = async () => {
  const db = await sqlite(`${home}/.t3/userdata/statev2.sqlite`, T3_SCHEMA);
  const project = db.prepare("INSERT INTO projection_projects VALUES (?,?,?)");
  project.run("id-canary-p1", SECRET, `${home}/code/app`);
  const thread = db.prepare(
    "INSERT INTO orchestration_v2_projection_threads (thread_id,project_id,default_provider,created_at,payload_json) VALUES (?,?,?,?,?)",
  );
  const providerThread = db.prepare(
    "INSERT INTO orchestration_v2_projection_provider_threads VALUES (?,?,?,?)",
  );
  const turn = db.prepare(
    "INSERT INTO orchestration_v2_projection_provider_turns (provider_turn_id,thread_id,provider_thread_id,started_at,completed_at,status,payload_json) VALUES (?,?,?,?,?,?,?)",
  );
  const itemRow = db.prepare(
    "INSERT INTO orchestration_v2_projection_turn_items (item_id,thread_id,provider_thread_id,type,payload_json) VALUES (?,?,?,?,?)",
  );
  const item = (id: string, threadId: string, type: string, payloadJson: string) =>
    itemRow.run(id, threadId, `${threadId}-pt`, type, payloadJson);
  let turns = 0;
  /** A provider thread of a T3 thread, and its turns. */
  const addProviderThread = (
    threadId: string,
    providerThreadId: string,
    provider: string,
    payload: object,
    turnList: [completed: string, usage: string | null, started?: string, status?: string][],
  ) => {
    providerThread.run(
      providerThreadId,
      threadId,
      provider,
      JSON.stringify({ text: SECRET, ...payload }),
    );
    for (const [completed, payloadJson, started, status] of turnList) {
      turns += 1;
      turn.run(
        `id-canary-turn-${turns}`,
        threadId,
        providerThreadId,
        started ?? null,
        completed,
        status ?? "completed",
        payloadJson ?? "{}",
      );
    }
  };
  const add = (
    id: string,
    provider: string,
    created: string,
    payload: object,
    projectId: string | null,
    turnList: Parameters<typeof addProviderThread>[4],
    providerPayload: object = {},
  ) => {
    thread.run(id, projectId, provider, created, JSON.stringify({ title: SECRET, ...payload }));
    addProviderThread(id, `${id}-pt`, provider, providerPayload, turnList);
  };
  const model = { modelSelection: { model: "gemini-x" } };
  add("id-canary-t1", "antigravity", "2026-11-20T10:00:00.000Z", model, "id-canary-p1", [
    ["2026-11-20T11:00:00.000Z", usage(1000, 700, 100, 40, 100), "2026-11-20T10:59:00.000Z"],
    ["2026-11-21T11:00:00.000Z", usage(300, 100, 20, 0)],
    // A turn T3 has no usage for, stopped by the user.
    ["2026-11-21T12:00:00.000Z", null, "2026-11-21T11:59:30.000Z", "interrupted"],
  ]);
  item("id-canary-i1", "id-canary-t1", "compaction", JSON.stringify({ text: SECRET }));
  item("id-canary-i2", "id-canary-t1", "compaction", "{}");
  item("id-canary-i3", "id-canary-t1", "assistant_message", JSON.stringify({ text: SECRET }));
  add(
    "id-canary-t2",
    "antigravity",
    "2026-11-21T10:00:00.000Z",
    { ...model, lineage: { parentThreadId: "id-canary-t1" }, worktreePath: `${home}/wt/x` },
    "id-canary-p1",
    [["2026-11-21T10:30:00.000Z", usage(50, 0, 5, 0)]],
  );
  // Started before the window; its turn in the window counts, its session does not.
  add("id-canary-t3", "antigravity", "2026-11-10T10:00:00.000Z", model, null, [
    ["2026-11-19T10:00:00.000Z", usage(40, 0, 4, 0)],
  ]);
  // A provider loadsheet has an adapter for, but no reader of the sessions of.
  add("id-canary-t4", "cursor", "2026-11-22T10:00:00.000Z", {}, "id-canary-p1", [
    ["2026-11-22T10:05:00.000Z", usage(10, 0, 2, 0)],
  ]);
  // Agents whose own files loadsheet reads: never counted from T3's copy. The Claude one names no
  // session, so it is never counted in place of its transcript either.
  for (const provider of ["claudeAgent", "codex", "grok", "opencode"]) {
    add(`id-canary-${provider}`, provider, "2026-11-22T10:00:00.000Z", model, "id-canary-p1", [
      ["2026-11-22T10:05:00.000Z", usage(5000, 0, 500, 0)],
    ]);
  }
  const runRow = db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?,?,?,?,?,?)");
  let runs = 0;
  /** A run of a thread, on the provider and model it was asked of; `started` null is still queued. */
  const run = (
    threadId: string,
    provider: string,
    requested: string,
    model: string,
    started: string | null = requested,
    providerThreadId?: string,
  ) => {
    runs += 1;
    const id = `id-canary-run-${runs}`;
    runRow.run(
      id,
      threadId,
      runs,
      provider,
      requested,
      JSON.stringify({
        text: SECRET,
        requestedAt: requested,
        startedAt: started,
        modelSelection: { instanceId: provider, model },
        ...(providerThreadId ? { providerThreadId } : {}),
      }),
    );
    return id;
  };
  return { db, add, addProviderThread, item, run };
};

/** T3 Code's usage cache: each file's records, `[at, model, session, uncached, cached, creation, output, reasoning, key, cost, speed, rate model, tier, 1h, calls]`. */
const scanCache = (
  files: Record<string, { r?: unknown[]; t?: unknown[]; p?: string }>,
  version = 17,
) =>
  write(`${home}/.t3/userdata/usage-scan-cache-v${version}.json`, {
    files: Object.fromEntries(
      Object.entries(files).map(([path, { r = [], t = [], p = "claude" }]) => [
        path,
        { s: 1, m: 1, p, r, t, mr: 0, o: 0, gl: 0, gh: 0, cs: null },
      ]),
    ),
    version,
    models: ["claude-x", "<synthetic>", "gpt-z"],
    sessions: ["id-canary-session"],
  });
const request = (
  iso: string,
  [uncached, cached, creation, output]: number[],
  key: string | null,
  { hour = 0, calls = 1, model = 0 } = {},
) => [
  Date.parse(iso),
  model,
  0,
  uncached,
  cached,
  creation,
  output,
  0,
  key,
  null,
  0,
  null,
  null,
  hour,
  calls,
];

describe("T3 Code's database", () => {
  it("names a counted thread that was created before the usage window", async () => {
    const { db, add } = await makeT3();
    const id = "id-canary-old-t3";
    add(id, "antigravity", OLD.toISOString(), {}, null, [[IN.toISOString(), usage(90, 0, 10, 0)]]);
    db.prepare(
      "UPDATE orchestration_v2_projection_threads SET title=?, updated_at=? WHERE thread_id=?",
    ).run("Old T3 thread", OLD.toISOString(), id);
    db.close();

    const result = await scan([], sessionStores);

    expect(result.usage?.threads).toContainEqual(
      expect.objectContaining({ harness: "antigravity", id: threadHash(id), tokens: 100 }),
    );
    expect(result.usage?.titles).toEqual([
      { harness: "antigravity", id: threadHash(id), title: "Old T3 thread" },
    ]);
  });

  it("credits native Pi usage to T3 and keeps T3 usage for files outside the scanned root", async () => {
    const { db, add } = await makeT3();
    const session = "id-canary-pi-session";
    const file = await piSession(session, IN);
    await piSession("id-canary-pi-standalone", IN);
    const offRoot = await piSession("id-canary-pi-off-root", IN, `${home}/other-pi-sessions`);
    add(
      "id-canary-pi-thread",
      "pi-custom",
      IN.toISOString(),
      {},
      "id-canary-p1",
      [["2026-11-22T10:05:00.000Z", piUsage(file, 5000, 500)]],
      piRef(file),
    );
    add(
      "id-canary-off-root-thread",
      "pi-custom",
      IN.toISOString(),
      {},
      "id-canary-p1",
      [["2026-11-22T10:05:00.000Z", piUsage(offRoot, 5000, 500)]],
      piRef(offRoot),
    );
    db.prepare(
      "UPDATE orchestration_v2_projection_threads SET title=?, updated_at=? WHERE thread_id=?",
    ).run("Pi thread", IN.toISOString(), "id-canary-pi-thread");
    db.close();

    const result = await scan([pi], sessionStores, true);

    expect(sessionRows(result)["pi cli 2026-11-22 ~/code/app main"]).toEqual([1, 0, 0]);
    expect(sessionRows(result)["pi t3-code 2026-11-22 ~/code/app main"]).toEqual([2, 0, 0]);
    expect(Object.keys(sessionRows(result)).some((key) => key.startsWith("pi-custom "))).toBe(
      false,
    );
    expect(tokenRows(result).filter(({ key }) => key.startsWith("pi "))).toEqual([
      { key: "pi cli 2026-11-22 ~/code/app main pi-model", counts: [1, 30, 3, 0, 0, 0] },
      { key: "pi t3-code 2026-11-22 ~/code/app main pi-model", counts: [1, 30, 3, 0, 0, 0] },
      { key: "pi t3-code 2026-11-22 ~/code/app main unknown", counts: [1, 4975, 500, 0, 25, 0] },
    ]);
    expect(result.usage?.titles).toEqual([
      { harness: "pi", id: threadHash(session), title: "Pi thread" },
    ]);
  });

  it("keeps historical Pi sessions after a provider switch and native file replacement", async () => {
    const { db, add, addProviderThread, run } = await makeT3();
    const oldId = "id-canary-pi-old";
    const old = await piSession(oldId, new Date("2026-11-20T10:00:00Z"), `${home}/outside`);
    const current = await piSession("id-canary-pi-current", IN);
    const app = "id-canary-switched-app";
    const providerThread = "id-canary-reused-pt";
    const beforeLink = "2026-11-21T11:00:00.000Z";
    const afterLink = "2026-11-22T11:00:00.000Z";
    add(
      app,
      "codex",
      "2026-11-19T10:00:00.000Z",
      {
        pullRequests: [
          {
            host: "github.com",
            repository: "acme/app",
            number: 54,
            source: "agent",
            linkedAt: "2026-11-21T11:03:00.000Z",
            snapshot: { state: "open", syncedAt: NOW.toISOString() },
          },
        ],
      },
      "id-canary-p1",
      [],
    );
    addProviderThread(
      app,
      providerThread,
      "pi",
      {
        ...piRef(current),
        createdAt: "2026-11-19T11:00:00.000Z",
      },
      [
        ["2026-11-21T11:05:00.000Z", piUsage(old, 125, 10, "pi-recorded"), beforeLink],
        ["2026-11-22T11:05:00.000Z", piUsage(current, 999, 99), afterLink],
      ],
    );
    const linkingRun = run(app, "pi", beforeLink, "pi-requested", beforeLink, providerThread);
    const laterRun = run(app, "pi", afterLink, "pi-model", afterLink, providerThread);
    const attempt = db.prepare(
      "INSERT INTO orchestration_v2_projection_run_attempts VALUES (?,?,?)",
    );
    const linkTurn =
      db.prepare(`UPDATE orchestration_v2_projection_provider_turns SET run_attempt_id = ?
      WHERE provider_thread_id = ? AND started_at = ? RETURNING provider_turn_id`);
    attempt.run("old-attempt", app, linkingRun);
    attempt.run("later-attempt", app, laterRun);
    const oldTurn = linkTurn.get("old-attempt", providerThread, beforeLink)!;
    linkTurn.get("later-attempt", providerThread, afterLink);
    db.prepare(`INSERT INTO orchestration_v2_projection_turn_items VALUES (?,?,?,?,?,?)`).run(
      "id-canary-compaction",
      app,
      providerThread,
      "compaction",
      '{"status":"completed"}',
      oldTurn.provider_turn_id!,
    );
    const pullRows = db.prepare(hostPulls.query);
    const readPull = () =>
      hostPulls.facts(pullRows.all({ $since: "2026-11-18", $github: "[]" }), { home, env: {} });
    expect.soft(readPull()).toEqual([expect.objectContaining({ threadId: threadHash(oldId) })]);
    const moveAttempt = db.prepare(
      "UPDATE orchestration_v2_projection_run_attempts SET run_id = ? WHERE attempt_id = ?",
    );
    moveAttempt.run(linkingRun, "later-attempt");
    expect.soft(readPull()).toEqual([expect.not.objectContaining({ threadId: expect.anything() })]);
    moveAttempt.run(laterRun, "later-attempt");
    linkTurn.get(null, providerThread, beforeLink);
    expect.soft(readPull()).toEqual([expect.not.objectContaining({ threadId: expect.anything() })]);
    db.close();

    const result = await scan([pi], sessionStores, true);
    expect
      .soft(
        Object.fromEntries(
          Object.entries(sessionRows(result)).filter(([key]) => key.startsWith("pi ")),
        ),
      )
      .toEqual({
        "pi t3-code 2026-11-20 ~/code/app main": [1, 1, 1],
        "pi t3-code 2026-11-22 ~/code/app main": [1, 0, 0],
      });
    expect(tokenRows(result).filter(({ key }) => key.startsWith("pi "))).toEqual([
      { key: "pi t3-code 2026-11-21 ~/code/app main pi-recorded", counts: [1, 100, 10, 0, 25, 0] },
      { key: "pi t3-code 2026-11-22 ~/code/app main pi-model", counts: [1, 30, 3, 0, 0, 0] },
    ]);
  });

  it("counts the threads of the agents loadsheet does not read, per turn", async () => {
    // Open while read, as T3 keeps it: its newest rows are in the WAL.
    const { db } = await makeT3();
    db.exec("PRAGMA journal_mode = WAL");
    try {
      const result = await scan([], sessionStores);

      expect(parseScan(result)).toEqual(result);
      expect(result.sessions).toEqual([]);
      expect(result.coverage).toEqual([]);
      expect(tokenRows(result)).toEqual([
        {
          key: "antigravity t3-code 2026-11-19 unknown main gemini-x",
          counts: [1, 40, 4, 0, 0, 0],
        },
        {
          key: "antigravity t3-code 2026-11-20 ~/code/app main gemini-x",
          counts: [1, 200, 100, 40, 700, 100],
        },
        {
          key: "antigravity t3-code 2026-11-21 ~/code/app main gemini-x",
          counts: [1, 200, 20, 0, 100, 0],
        },
        {
          key: "antigravity t3-code 2026-11-21 ~/wt/x subagent gemini-x",
          counts: [1, 50, 5, 0, 0, 0],
        },
        { key: "cursor t3-code 2026-11-22 ~/code/app main unknown", counts: [1, 10, 2, 0, 0, 0] },
      ]);
      expect(sessionRows(result)).toEqual({
        "antigravity t3-code 2026-11-20 ~/code/app main": [1, 2, 1],
        "antigravity t3-code 2026-11-21 ~/wt/x subagent": [1, 0, 0],
        "cursor t3-code 2026-11-22 ~/code/app main": [1, 0, 0],
      });
      expect(turnRows(result)).toEqual({
        "antigravity t3-code 2026-11-19 unknown main": [1, 0, 0, 0],
        "antigravity t3-code 2026-11-20 ~/code/app main": [1, 0, 1, 60_000],
        "antigravity t3-code 2026-11-21 ~/code/app main": [2, 1, 1, 30_000],
        "antigravity t3-code 2026-11-21 ~/wt/x subagent": [1, 0, 0, 0],
        "cursor t3-code 2026-11-22 ~/code/app main": [1, 0, 0, 0],
      });
      expect(hourRows(result)).toEqual({
        "antigravity 2026-11-19 10 main": [1, 0],
        "antigravity 2026-11-20 10 main": [0, 1],
        "antigravity 2026-11-20 11 main": [1, 0],
        "antigravity 2026-11-21 10 subagent": [1, 0],
        "antigravity 2026-11-21 11 main": [1, 1],
        "cursor 2026-11-22 10 main": [1, 0],
      });
      expect(findCanary(result, [tmp, SECRET, "id-canary", "999999"])).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("reaches each thread's turns and items through their indexes", async () => {
    const { db } = await makeT3();
    try {
      const plan = db
        .prepare(`EXPLAIN QUERY PLAN ${hostUsage.query}`)
        .all({ $since: "2026-11-18T00:00:00.000Z", $native: "[]", $scanCache: "[]" })
        .map((row) => String(row.detail));
      expect(plan.some((detail) => /provider_turns_thread_idx/u.test(detail))).toBe(true);
      expect(plan.some((detail) => /turn_items_thread_type_idx/u.test(detail))).toBe(true);
      expect(plan.some((detail) => /provider_turns_provider_thread_idx/u.test(detail))).toBe(true);
      expect(plan.some((detail) => /^SCAN (pt|ti)\b/u.test(detail))).toBe(false);
    } finally {
      db.close();
    }
  });

  it("backfills a Claude session whose transcript is gone, skips a listed one", async () => {
    const { db, add, addProviderThread, item } = await makeT3();
    const claude = { modelSelection: { model: "claude-x" } };
    const ref = (nativeId: string, createdAt: string) => ({
      nativeThreadRef: { driver: "claudeAgent", nativeId },
      createdAt,
    });
    // Its transcript is gone: its turns, session and compaction count, via T3.
    add(
      "id-canary-c1",
      "claudeAgent",
      "2026-11-20T08:00:00.000Z",
      claude,
      "id-canary-p1",
      [
        ["2026-11-21T09:30:00.000Z", usage(1000, 600, 50, 10, 100)],
        ["2026-11-22T09:30:00.000Z", usage(400, 300, 20, 0)],
      ],
      ref("id-canary-gone-1", "2026-11-21T09:00:00.000Z"),
    );
    item("id-canary-i4", "id-canary-c1", "compaction", "{}");
    add(
      "id-canary-compatible",
      "claudeAgent",
      "2026-11-22T08:00:00.000Z",
      claude,
      "id-canary-p1",
      [["2026-11-22T09:45:00.000Z", usage(100, 0, 10, 0)]],
      ref("id-canary-gone-1", "2026-11-22T08:00:00.000Z"),
    );
    item("id-canary-i5-compatible", "id-canary-compatible", "compaction", "{}");
    // Its transcript is listed below: the transcript counts it, not T3.
    add(
      "id-canary-c2",
      "claudeAgent",
      "2026-11-21T08:00:00.000Z",
      claude,
      "id-canary-p1",
      [["2026-11-21T08:30:00.000Z", usage(7000, 0, 700, 0)]],
      ref("id-canary-listed", "2026-11-21T08:00:00.000Z"),
    );
    // A subagent's thread.
    add(
      "id-canary-c3",
      "claudeAgent",
      "2026-11-22T08:00:00.000Z",
      { ...claude, lineage: { parentThreadId: "id-canary-c1" } },
      "id-canary-p1",
      [["2026-11-22T08:30:00.000Z", usage(80, 0, 8, 0)]],
      ref("id-canary-gone-2", "2026-11-22T08:00:00.000Z"),
    );
    // A Codex thread switched to Claude: only its Claude provider thread counts, under no model,
    // since the thread's model is Codex's.
    add(
      "id-canary-s1",
      "codex",
      "2026-11-22T11:00:00.000Z",
      { modelSelection: { model: "gpt-x" } },
      "id-canary-p1",
      [["2026-11-22T11:05:00.000Z", usage(9000, 0, 900, 0)]],
    );
    addProviderThread(
      "id-canary-s1",
      "id-canary-s1-claude",
      "claudeAgent",
      ref("id-canary-gone-3", "2026-11-22T12:00:00.000Z"),
      [["2026-11-22T12:05:00.000Z", usage(30, 10, 3, 0)]],
    );
    db.close();
    const transcript = `${home}/.claude/projects/-code-app/id-canary-listed.jsonl`;
    await write(transcript, '{"type":"summary"}\n');
    await NodeFSP.utimes(transcript, IN, IN);

    const result = await scan([claudeCode], sessionStores);

    expect(parseScan(result)).toEqual(result);
    expect(tokenRows(result).filter((row) => row.key.startsWith("claude-code"))).toEqual([
      {
        key: "claude-code t3-code 2026-11-21 ~/code/app main claude-x",
        counts: [1, 300, 50, 10, 600, 100],
      },
      {
        key: "claude-code t3-code 2026-11-22 ~/code/app main claude-x",
        counts: [2, 200, 30, 0, 300, 0],
      },
      {
        key: "claude-code t3-code 2026-11-22 ~/code/app main unknown",
        counts: [1, 20, 3, 0, 10, 0],
      },
      {
        key: "claude-code t3-code 2026-11-22 ~/code/app subagent claude-x",
        counts: [1, 80, 8, 0, 0, 0],
      },
    ]);
    const sessions = sessionRows(result);
    expect(
      Object.fromEntries(Object.entries(sessions).filter(([key]) => key.startsWith("claude-code"))),
    ).toEqual({
      "claude-code t3-code 2026-11-21 ~/code/app main": [1, 2, 1],
      "claude-code t3-code 2026-11-22 ~/code/app main": [1, 0, 0],
      "claude-code t3-code 2026-11-22 ~/code/app subagent": [1, 0, 0],
    });
    expect(findCanary(result, [tmp, SECRET, "id-canary", "999999"])).toEqual([]);

    // Without Claude Code's transcripts listed, T3 does not stand in for them.
    const unlisted = await scan([], sessionStores);
    expect(tokenRows(unlisted).some((row) => row.key.startsWith("claude-code"))).toBe(false);
  });

  const claudeRef = (nativeId: string) => ({
    nativeThreadRef: { driver: "claudeAgent", nativeId },
    createdAt: "2026-11-20T08:00:00.000Z",
  });
  /** Claude Code's folder for a project: every character but a letter or digit as `-`. */
  const folderOf = (path: string) => path.replace(/[^a-zA-Z0-9]/gu, "-");
  const claudeRows = (result: Scan) =>
    tokenRows(result).filter((row) => row.key.startsWith("claude-code"));
  const claudeSessions = (result: Scan) =>
    Object.fromEntries(
      Object.entries(sessionRows(result)).filter(([key]) => key.startsWith("claude-code")),
    );
  const claudeHours = (result: Scan) =>
    Object.fromEntries(
      Object.entries(hourRows(result)).filter(([key]) => key.startsWith("claude-code ")),
    );
  const listTranscript = async (id: string) => {
    const transcript = `${home}/.claude/projects/-code-app/${id}.jsonl`;
    await write(transcript, '{"type":"summary"}\n');
    await NodeFSP.utimes(transcript, IN, IN);
  };

  it.each([
    { relationship: "subagent", cache: false },
    { relationship: "subagent", cache: true },
    { relationship: "fork", cache: false },
    { relationship: "fork", cache: true },
  ])(
    "attributes a Claude $relationship with a listed parent (cache: $cache)",
    async ({ relationship, cache }) => {
      const { db, add } = await makeT3();
      const parent = "id-canary-parent";
      const child = "id-canary-child";
      const parentThread = "id-canary-t3-parent";
      const at = IN.toISOString();
      add(
        parentThread,
        "claudeAgent",
        at,
        {},
        "id-canary-p1",
        [[at, usage(500, 0, 0, 0)]],
        claudeRef(parent),
      );
      add(
        "id-canary-t3-child",
        "claudeAgent",
        at,
        { lineage: { parentThreadId: parentThread, relationshipToParent: relationship } },
        "id-canary-p1",
        [[at, usage(cache ? 500 : 50, 0, 0, 0)]],
        claudeRef(child),
      );
      db.prepare(
        "UPDATE orchestration_v2_projection_threads SET title=?, updated_at=? WHERE thread_id=?",
      ).run("Claude child", at, "id-canary-t3-child");
      db.close();
      const app = `${home}/.claude/projects/${folderOf(`${home}/code/app`)}`;
      const transcript = `${app}/${parent}.jsonl`;
      await write(
        transcript,
        `${JSON.stringify({
          type: "assistant",
          timestamp: at,
          sessionId: parent,
          cwd: `${home}/code/app`,
          entrypoint: "cli",
          message: {
            id: "id-canary-request",
            model: "claude-x",
            content: [],
            usage: { input_tokens: 100, output_tokens: 0 },
          },
        })}\n`,
      );
      await NodeFSP.utimes(transcript, IN, IN);
      if (cache) {
        await scanCache({
          [`${app}/${child}.jsonl`]: { r: [request(at, [50, 0, 0, 0], "id-canary-cache-key")] },
        });
      }

      const result = await scan([claudeCode], sessionStores);

      const threads =
        result.usage?.threads?.filter(({ harness }) => harness === "claude-code") ?? [];
      expect(threads).toHaveLength(2);
      expect(threads).toContainEqual(
        expect.objectContaining({ id: threadHash(parent), tokens: 100 }),
      );
      expect(threads).toContainEqual(
        expect.objectContaining({
          id: threadHash(relationship === "fork" ? child : parent),
          tokens: 50,
        }),
      );
      if (relationship === "fork") {
        expect(result.usage?.titles).toContainEqual({
          harness: "claude-code",
          id: threadHash(child),
          title: "Claude child",
        });
      }
    },
  );

  it("backfills a gone Claude session from T3's scan cache with its subagents", async () => {
    const { db, add } = await makeT3();
    const claude = { modelSelection: { model: "claude-x" } };
    // T3 drove it: its project and compactions come from T3, its tokens from the cache.
    add(
      "id-canary-c1",
      "claudeAgent",
      "2026-11-20T08:00:00.000Z",
      claude,
      "id-canary-p1",
      [["2026-11-21T09:30:00.000Z", usage(9000, 0, 900, 0)]],
      claudeRef("id-canary-gone-1"),
    );
    db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?,?,?,?,?,NULL)").run(
      "id-canary-i9",
      "id-canary-c1",
      "id-canary-c1-pt",
      "compaction",
      "{}",
    );
    // Its runtime record names the resumed session's folder.
    db.prepare("INSERT INTO provider_session_runtime VALUES (?,?,?,?)").run(
      "id-canary-r1",
      "claudeAgent",
      JSON.stringify({ resume: "id-canary-gone-3", threadId: SECRET }),
      JSON.stringify({ cwd: `${home}/code/other`, lastError: SECRET }),
    );
    db.close();
    const app = `${home}/.claude/projects/${folderOf(`${home}/code/app`)}`;
    await scanCache({
      [`${app}/id-canary-gone-1.jsonl`]: {
        r: [
          request("2026-11-21T09:00:00.000Z", [10, 600, 50, 100], "id-canary-k1", { hour: 20 }),
          // Ten minutes later on the same model: its 5-minute write is written again.
          request("2026-11-21T09:10:00.000Z", [5, 700, 30, 40], "id-canary-k2"),
          // A local placeholder that never reached the API.
          request("2026-11-21T09:11:00.000Z", [1, 1, 1, 1], "id-canary-k0", { model: 1 }),
        ],
      },
      [`${app}/id-canary-gone-1/subagents/agent-id-canary-a.jsonl`]: {
        r: [request("2026-11-21T09:05:00.000Z", [3, 100, 10, 20], "id-canary-k3", { calls: 2 })],
      },
      // A workflow's subagent, its last record in the unterminated tail.
      [`${app}/id-canary-gone-1/subagents/workflows/id-canary-w/agent-id-canary-b.jsonl`]: {
        t: [request("2026-11-22T09:05:00.000Z", [2, 0, 0, 2], null)],
      },
      // A resumed copy: the copied request counts once, at its largest, in the first file.
      [`${app}/id-canary-gone-2.jsonl`]: {
        r: [
          request("2026-11-21T09:00:00.000Z", [10, 600, 50, 130], "id-canary-k1", { hour: 20 }),
          request("2026-11-22T10:00:00.000Z", [1, 2, 3, 4], "id-canary-k5"),
        ],
      },
      // A listed transcript's request, and a gone file's copy of it, which the transcript counts.
      [`${home}/.claude/projects/-code-app/id-canary-listed.jsonl`]: {
        r: [request("2026-11-22T08:00:00.000Z", [7, 7, 7, 7], "id-canary-k6")],
      },
      [`${home}/.claude/projects/-elsewhere/id-canary-gone-3.jsonl`]: {
        r: [
          request("2026-11-22T08:00:00.000Z", [7, 7, 7, 7], "id-canary-k6"),
          request("2026-11-22T08:01:00.000Z", [1, 0, 0, 1], "id-canary-k7"),
        ],
      },
      [`${home}/.claude/projects/-elsewhere/id-canary-gone-4.jsonl`]: {
        r: [request("2026-11-22T08:00:00.000Z", [1, 0, 0, 1], "id-canary-k8")],
      },
      // Another provider's file is left to that provider.
      [`${home}/.codex/sessions/rollout-id-canary-x.jsonl`]: {
        p: "codex",
        r: [request("2026-11-22T08:00:00.000Z", [5, 5, 0, 5], "id-canary-k9")],
      },
    });
    await listTranscript("id-canary-listed");

    const result = await scan([claudeCode], sessionStores);

    expect(parseScan(result)).toEqual(result);
    expect(claudeRows(result)).toEqual([
      {
        key: "claude-code t3-code 2026-11-21 ~/code/app main claude-x",
        counts: [2, 15, 170, 0, 1300, 80],
      },
      {
        key: "claude-code t3-code 2026-11-21 ~/code/app subagent claude-x",
        counts: [2, 3, 20, 0, 100, 10],
      },
      {
        key: "claude-code t3-code 2026-11-22 ~/code/app subagent claude-x",
        counts: [1, 2, 2, 0, 0, 0],
      },
      {
        key: "claude-code t3-code 2026-11-22 ~/code/other main claude-x",
        counts: [1, 1, 1, 0, 0, 0],
      },
      { key: "claude-code unknown 2026-11-22 unknown main claude-x", counts: [1, 1, 1, 0, 0, 0] },
      {
        key: "claude-code unknown 2026-11-22 ~/code/app main claude-x",
        counts: [1, 1, 4, 0, 2, 3],
      },
    ]);
    const split = result.usage!.tokens.find(
      (cell) =>
        cell.harness === "claude-code" && cell.thread === "main" && cell.day === "2026-11-21",
    );
    expect([split?.cacheWrite5m, split?.cacheWrite1h, split?.cacheRewrite]).toEqual([60, 20, 30]);
    expect(claudeSessions(result)).toEqual({
      "claude-code t3-code 2026-11-21 ~/code/app main": [1, 1, 1],
      "claude-code t3-code 2026-11-21 ~/code/app subagent": [1, 0, 0],
      "claude-code t3-code 2026-11-22 ~/code/app subagent": [1, 0, 0],
      "claude-code t3-code 2026-11-22 ~/code/other main": [1, 0, 0],
      "claude-code unknown 2026-11-21 ~/code/app main": [1, 0, 0],
      "claude-code unknown 2026-11-22 unknown main": [1, 0, 0],
    });
    expect(findCanary(result, [tmp, SECRET, "id-canary", "999999"])).toEqual([]);
  });

  it("prefers the transcript, then the scan cache, then T3's turns", async () => {
    const { db, add } = await makeT3();
    const claude = { modelSelection: { model: "claude-x" } };
    const turns: [string, string, string, string][] = [
      [
        "2026-11-21T10:30:00.000Z",
        usage(9000, 0, 900, 0),
        "2026-11-21T08:00:00.000Z",
        "interrupted",
      ],
    ];
    for (const [id, session] of [
      ["id-canary-a", "id-canary-listed"],
      ["id-canary-b", "id-canary-cached"],
      ["id-canary-c", "id-canary-turns"],
    ] as const) {
      add(
        id,
        "claudeAgent",
        "2026-11-20T08:00:00.000Z",
        claude,
        "id-canary-p1",
        turns,
        claudeRef(session),
      );
    }
    db.close();
    const app = `${home}/.claude/projects/-code-app`;
    await scanCache({
      [`${app}/id-canary-listed.jsonl`]: {
        r: [request("2026-11-21T09:00:00.000Z", [7, 0, 0, 7], "id-canary-k1")],
      },
      [`${app}/id-canary-cached.jsonl`]: {
        r: [request("2026-11-21T09:00:00.000Z", [5, 0, 0, 5], "id-canary-k2")],
      },
    });
    await listTranscript("id-canary-listed");

    const result = await scan([claudeCode], sessionStores);

    // The cached session's tokens are the cache's, the third's T3's turn; the listed one is neither.
    expect(claudeRows(result)).toEqual([
      {
        key: "claude-code t3-code 2026-11-21 ~/code/app main claude-x",
        counts: [2, 5 + 9000, 5 + 900, 0, 0, 0],
      },
    ]);
    expect(claudeSessions(result)).toEqual({
      "claude-code t3-code 2026-11-20 ~/code/app main": [1, 0, 0],
      "claude-code t3-code 2026-11-21 ~/code/app main": [1, 0, 0],
    });
    expect(turnRows(result)["claude-code t3-code 2026-11-21 ~/code/app main"]).toEqual([
      2, 2, 2, 18_000_000,
    ]);
    expect(claudeHours(result)).toEqual({
      "claude-code 2026-11-21 8 main": [0, 2],
      "claude-code 2026-11-21 9 main": [1, 0],
      "claude-code 2026-11-21 10 main": [1, 0],
    });
    expect(findCanary(result, [tmp, SECRET, "id-canary", "999999"])).toEqual([]);
  });

  it("a missing scan cache leaves T3's turns", async () => {
    const { db, add } = await makeT3();
    add(
      "id-canary-c1",
      "claudeAgent",
      "2026-11-20T08:00:00.000Z",
      { modelSelection: { model: "claude-x" } },
      "id-canary-p1",
      [["2026-11-21T09:30:00.000Z", usage(400, 300, 20, 0)]],
      claudeRef("id-canary-gone-1"),
    );
    db.close();
    await listTranscript("id-canary-listed");
    const expected = [
      {
        key: "claude-code t3-code 2026-11-21 ~/code/app main claude-x",
        counts: [1, 100, 20, 0, 300, 0],
      },
    ];

    const missing = await scan([claudeCode], sessionStores);
    expect(claudeRows(missing)).toEqual(expected);
    expect(missing.coverage.find((row) => row.harness === "claude-code")?.unread).toBeUndefined();
    // One that cannot be parsed leaves them too, and says the store was not wholly read.
    await write(`${home}/.t3/userdata/usage-scan-cache-v17.json`, '{"files":{');
    const broken = await scan([claudeCode], sessionStores);
    expect(claudeRows(broken)).toEqual(expected);
    expect(broken.coverage.map((row) => [row.harness, row.unread])).toEqual([
      ["claude-code", ["statev2.sqlite"]],
      ["t3-code", ["statev2.sqlite"]],
    ]);
  });

  it("reads the scan cache's versions 17 and 18, and lists another as unread", async () => {
    const { db } = await makeT3();
    db.close();
    await listTranscript("id-canary-listed");
    const files = {
      [`${home}/.claude/projects/-code-app/id-canary-gone.jsonl`]: {
        r: [request("2026-11-21T09:00:00.000Z", [5, 0, 0, 5], "id-canary-k1")],
      },
    };
    const read = async (version: number) => {
      for (const name of await NodeFSP.readdir(`${home}/.t3/userdata`)) {
        if (name.startsWith("usage-scan-cache")) await NodeFSP.rm(`${home}/.t3/userdata/${name}`);
      }
      await scanCache(files, version);
      const result = await scan([claudeCode], sessionStores);
      return [
        claudeRows(result).map((row) => row.counts),
        result.coverage.find((row) => row.harness === "claude-code")?.unread,
      ];
    };

    expect(await read(17)).toEqual([[[1, 5, 5, 0, 0, 0]], undefined]);
    expect(await read(18)).toEqual([[[1, 5, 5, 0, 0, 0]], undefined]);
    expect(await read(19)).toEqual([[], ["statev2.sqlite"]]);
    expect(await read(16)).toEqual([[], ["statev2.sqlite"]]);
  });

  it.each(["truncated", "trailing comma"])(
    "lists both stores with a scan cache containing a %s error as unread",
    async (damage) => {
      const { db } = await makeT3();
      db.close();
      (await makeCodexState()).db.close();
      await listTranscript("id-canary-listed");
      await scanCache({
        [`${home}/.claude/projects/-code-app/id-canary-listed.jsonl`]: {
          r: [request("2026-11-21T09:00:00.000Z", [5, 0, 0, 5], "id-canary-native")],
        },
        [`${home}/.claude/projects/-code-app/id-canary-gone.jsonl`]: {
          r: [request("2026-11-21T09:00:00.000Z", [5, 0, 0, 5], "id-canary-k1")],
        },
      });
      const path = `${home}/.t3/userdata/usage-scan-cache-v17.json`;
      const text = await NodeFSP.readFile(path, "utf8");
      const broken =
        damage === "truncated"
          ? text.slice(0, text.indexOf("id-canary-k1"))
          : text.replace(",0,1]],", ",0,1],],");
      expect(() => JSON.parse(broken)).toThrow();
      await NodeFSP.writeFile(path, broken);

      const result = await scan([claudeCode, codex], sessionStores);
      expect(claudeRows(result)).toEqual([]);
      expect(result.coverage.find((row) => row.harness === "claude-code")?.unread).toEqual([
        "statev2.sqlite",
      ]);
      expect(result.coverage.find((row) => row.harness === "codex")?.unread).toEqual([
        "codex-state",
      ]);
    },
  );

  it("dedupes a deleted transcript against a listed one with a leading U+FEFF in its key", async () => {
    const { db } = await makeT3();
    db.close();
    await listTranscript("id-canary-listed");
    const row = request("2026-11-21T09:00:00.000Z", [5, 0, 0, 5], "\uFEFFid-canary-key");
    await scanCache({
      [`${home}/.claude/projects/-code-app/id-canary-listed.jsonl`]: { r: [row] },
      [`${home}/.claude/projects/-code-app/id-canary-gone.jsonl`]: { r: [row] },
    });
    expect(claudeRows(await scan([claudeCode], sessionStores))).toEqual([]);
  });

  it.each([false, true])(
    "keeps the main conversation with a cached child (main cached: %s)",
    async (mainCached) => {
      const { db, add } = await makeT3();
      add(
        "id-canary-c1",
        "claudeAgent",
        "2026-11-20T08:00:00.000Z",
        { modelSelection: { model: "claude-x" } },
        "id-canary-p1",
        [["2026-11-21T10:30:00.000Z", usage(90, 0, 9, 0), "2026-11-21T10:29:00.000Z"]],
        claudeRef("id-canary-s"),
      );
      db.close();
      const main = `${home}/.claude/projects/-code-app/id-canary-s`;
      await scanCache({
        ...(mainCached && {
          [`${main}.jsonl`]: {
            r: [request("2026-11-21T08:00:00.000Z", [5, 0, 0, 2], "id-canary-k1")],
          },
        }),
        [`${main}/subagents/agent-id-canary-a.jsonl`]: {
          r: [request("2026-11-21T09:00:00.000Z", [7, 0, 0, 3], "id-canary-k2")],
        },
      });

      const result = await scan([claudeCode], sessionStores);

      expect(claudeRows(result)).toEqual([
        {
          key: "claude-code t3-code 2026-11-21 ~/code/app main claude-x",
          counts: mainCached ? [1, 5, 2, 0, 0, 0] : [1, 90, 9, 0, 0, 0],
        },
        {
          key: "claude-code t3-code 2026-11-21 ~/code/app subagent claude-x",
          counts: [1, 7, 3, 0, 0, 0],
        },
      ]);
      expect(claudeSessions(result)).toEqual({
        [`claude-code t3-code 2026-11-${mainCached ? "21" : "20"} ~/code/app main`]: [1, 0, 0],
        "claude-code t3-code 2026-11-21 ~/code/app subagent": [1, 0, 0],
      });
      expect(claudeHours(result)).toEqual({
        "claude-code 2026-11-21 9 subagent": [1, 0],
        "claude-code 2026-11-21 10 main": mainCached ? [0, 1] : [1, 1],
        ...(mainCached && { "claude-code 2026-11-21 8 main": [1, 0] }),
      });
    },
  );

  it.each([false, true])(
    "counts cached zero-token requests (SQLite available: %s)",
    async (withDb) => {
      if (withDb) (await makeT3()).db.close();
      const app = `${home}/.claude/projects/-elsewhere`;
      await scanCache({
        [`${app}/id-canary-s.jsonl`]: {
          r: [
            request("2026-11-21T08:00:00.000Z", [0, 0, 0, 0], "id-canary-k1"),
            request("2026-11-21T09:00:00.000Z", [0, 0, 0, 0], "id-canary-k2", { model: 1 }),
            request("2026-11-22T10:00:00.000Z", [0, 0, 0, 0], "id-canary-k3", { calls: 0 }),
          ],
        },
      });

      const result = await scan([claudeCode], sessionStores);

      expect(claudeHours(result)).toEqual({ "claude-code 2026-11-21 8 main": [1, 0] });
      expect(claudeRows(result)).toEqual([
        { key: "claude-code unknown 2026-11-21 unknown main claude-x", counts: [1, 0, 0, 0, 0, 0] },
      ]);
    },
  );

  it("counts a gone main transcript from the cache and its listed subagent from its file", async () => {
    const { db } = await makeT3();
    db.close();
    const app = `${home}/.claude/projects/-code-app`;
    await scanCache({
      [`${app}/id-canary-s.jsonl`]: {
        r: [request("2026-11-21T09:00:00.000Z", [5, 0, 0, 5], "id-canary-k1")],
      },
      [`${app}/id-canary-s/subagents/agent-id-canary-a.jsonl`]: {
        r: [request("2026-11-21T09:05:00.000Z", [70, 0, 0, 70], "id-canary-k2")],
      },
    });
    // The subagent's transcript is listed; it holds no usage, so any here would be the cache's.
    await listTranscript("id-canary-s/subagents/agent-id-canary-a");

    const result = await scan([claudeCode], sessionStores);

    expect(claudeRows(result)).toEqual([
      { key: "claude-code unknown 2026-11-21 unknown main claude-x", counts: [1, 5, 5, 0, 0, 0] },
    ]);
    expect(findCanary(result, [tmp, "id-canary"])).toEqual([]);
  });

  it("counts a listed main transcript from its file and its gone subagent from the cache", async () => {
    const { db } = await makeT3();
    db.close();
    const app = `${home}/.claude/projects/-code-app`;
    await scanCache({
      [`${app}/id-canary-s.jsonl`]: {
        r: [request("2026-11-21T09:00:00.000Z", [5, 0, 0, 5], "id-canary-k1")],
      },
      [`${app}/id-canary-s/subagents/agent-id-canary-a.jsonl`]: {
        r: [request("2026-11-21T09:05:00.000Z", [70, 0, 0, 70], "id-canary-k2")],
      },
    });
    await listTranscript("id-canary-s");

    const result = await scan([claudeCode], sessionStores);

    expect(claudeRows(result)).toEqual([
      {
        key: "claude-code unknown 2026-11-21 unknown subagent claude-x",
        counts: [1, 70, 70, 0, 0, 0],
      },
    ]);
    expect(findCanary(result, [tmp, "id-canary"])).toEqual([]);
  });

  it("counts each pull request once, under the agent that first linked it", async () => {
    const { db, add, run } = await makeT3();
    const now = new Date().toISOString();
    const pr = (
      number: number,
      linkedAt: string,
      snapshot: { state: string; syncedAt: string; mergedAt?: string; closedAt?: string },
      login = "id-canary-me",
      host = "github.com",
    ) => ({
      host,
      repository: "acme/app",
      number,
      url: `https://${host}/acme/app/pull/${number}`,
      title: SECRET,
      source: "agent",
      linkedAt,
      snapshot: { ...snapshot, title: SECRET, author: { login } },
    });
    const merged = {
      state: "merged",
      syncedAt: "2026-11-20T12:05:00.000Z",
      mergedAt: "2026-11-20T12:00:00.000Z",
    };
    add(
      "id-canary-pa",
      "claudeAgent",
      "2026-11-20T09:00:00.000Z",
      {
        modelSelection: { model: "claude-x" },
        pullRequests: [
          pr(1, "2026-11-20T10:01:00.000Z", merged),
          // Someone else's pull request the agent was pointed at.
          pr(3, "2026-11-22T10:00:00.000Z", { state: "open", syncedAt: now }, "id-canary-other"),
          // Linked after it was merged: the agent did not open it.
          pr(4, "2026-11-22T10:00:00.000Z", { ...merged, mergedAt: "2026-11-21T10:00:00.000Z" }),
          // Linked before the window.
          pr(6, "2026-11-10T10:00:00.000Z", merged),
        ],
      },
      null,
      [],
    );
    add(
      "id-canary-pb",
      "codex",
      "2026-11-21T09:00:00.000Z",
      {
        modelSelection: { model: "gpt-z" },
        pullRequests: [
          // Linked again later: still the first agent's, with the later copy's state.
          pr(1, "2026-11-21T10:00:00.000Z", { ...merged, syncedAt: "2026-11-21T10:00:00.000Z" }),
          pr(2, "2026-11-21T10:00:00.000Z", {
            state: "open",
            syncedAt: "2026-11-01T10:00:00.000Z",
          }),
          pr(5, "2026-11-23T10:00:00.000Z", { state: "open", syncedAt: now }),
          // Old too, and GitHub did not find it, which tells nothing: T3's state, still stale.
          pr(7, "2026-11-21T11:00:00.000Z", {
            state: "open",
            syncedAt: "2026-11-01T10:00:00.000Z",
          }),
          // Opened before this thread started: an agent took it over.
          pr(8, "2026-11-21T12:00:00.000Z", { state: "open", syncedAt: now }),
        ],
      },
      null,
      [],
    );
    run("id-canary-pa", "claudeAgent", "2026-11-20T09:00:01.000Z", "claude-x");
    run("id-canary-pb", "codex", "2026-11-21T09:00:01.000Z", "gpt-z");
    db.close();
    await write(`${home}/.cache/loadsheet/github-pulls.json`, {
      version: 2,
      pulls: {
        "acme/app#1": {
          state: "merged",
          createdAt: "2026-11-20T10:00:00Z",
          mergedAt: "2026-11-20T12:00:00Z",
          commits: 2,
          after: 0,
          checkedAt: now,
        },
        "acme/app#5": {
          state: "merged",
          createdAt: "2026-11-23T09:00:00Z",
          mergedAt: "2026-11-23T10:30:00Z",
          commits: 3,
          after: 1,
          checkedAt: now,
        },
        "acme/app#7": { gone: true, checkedAt: now },
        "acme/app#8": {
          state: "open",
          createdAt: "2026-11-01T10:00:00Z",
          commits: 9,
          after: 4,
          checkedAt: now,
        },
      },
    });

    const result = await scan([], sessionStores);

    expect(parseScan(result)).toEqual(result);
    const blank = { closed: 0, open: 0, stale: 0, mergeSeconds: 0, mergedIn1h: 0, mergedIn1d: 0 };
    const unchecked = { checked: 0, checkedMerged: 0, commits: 0, commitsAfterOpen: 0, oneShot: 0 };
    const cell = { via: "t3-code", project: "acme/app" };
    expect(result.usage!.pulls).toEqual([
      {
        ...cell,
        day: "2026-11-20",
        harness: "claude-code",
        model: "claude-x",
        ...blank,
        pulls: 1,
        merged: 1,
        mergeSeconds: 7200,
        mergedIn1d: 1,
        checked: 1,
        checkedMerged: 1,
        commits: 2,
        commitsAfterOpen: 0,
        oneShot: 1,
      },
      {
        ...cell,
        day: "2026-11-21",
        harness: "codex",
        model: "gpt-z",
        ...blank,
        ...unchecked,
        pulls: 2,
        merged: 0,
        open: 2,
        stale: 2,
      },
      {
        ...cell,
        day: "2026-11-23",
        harness: "codex",
        model: "gpt-z",
        ...blank,
        pulls: 1,
        merged: 1,
        mergeSeconds: 5400,
        mergedIn1d: 1,
        checked: 1,
        checkedMerged: 1,
        commits: 3,
        commitsAfterOpen: 1,
        oneShot: 0,
      },
    ]);
    expect(findCanary(result, [tmp, SECRET, "id-canary"])).toEqual([]);
  });

  it("credits the run a pull request was linked in, and weighs GitHub's answer by when it was read", async () => {
    const { db, add, run } = await makeT3();
    const now = new Date().toISOString();
    const pr = (
      number: number,
      source: string,
      snapshot: { state: string; syncedAt: string; mergedAt?: string },
      linkedAt = `2026-11-18T10:${String(number).padStart(2, "0")}:00.000Z`,
    ) => ({
      host: "github.com",
      repository: "acme/app",
      number,
      url: `https://github.com/acme/app/pull/${number}`,
      title: SECRET,
      source,
      linkedAt,
      snapshot: { ...snapshot, title: SECRET, author: { login: "id-canary-me" } },
    });
    const open = { state: "open", syncedAt: now };
    const oldOpen = { state: "open", syncedAt: "2026-11-18T10:30:00.000Z" };
    add(
      "id-canary-px",
      // Switched to Claude after the links: the credit stays with the run that linked them.
      "claudeAgent",
      "2026-11-18T09:00:00.700Z",
      {
        modelSelection: { model: "claude-later" },
        pullRequests: [
          // Linked before the thread's first run started: no model ran it.
          pr(10, "created", open, "2026-11-18T09:00:00.900Z"),
          pr(11, "created", open),
          // The user pasted their own open pull request into the thread: not one it opened.
          pr(12, "manual", open),
          // Opened by GitHub's whole second in the second the thread started: kept.
          pr(13, "agent", oldOpen),
          // Opened a second before the thread started: taken over.
          pr(14, "agent", open),
          // T3 saw it merged after GitHub's cached answer said open: merged, with the commits GitHub
          // counted while it was open left unchecked.
          pr(15, "agent", {
            state: "merged",
            syncedAt: "2026-11-23T10:00:00.000Z",
            mergedAt: "2026-11-18T11:10:00.000Z",
          }),
          // Open in both, and both looked over 7 days ago: stale.
          pr(16, "agent", oldOpen),
          // Old in T3, but GitHub saw it open just now: not stale.
          pr(17, "agent", oldOpen),
        ],
      },
      null,
      [],
    );
    run("id-canary-px", "codex", "2026-11-18T09:00:01.000Z", "gpt-z");
    run("id-canary-px", "claudeAgent", "2026-11-18T15:00:00.000Z", "claude-later");
    // No runs of its own: a provider's subagent, never switched, keeps the model it started with.
    add(
      "id-canary-sub",
      "codex",
      "2026-11-19T09:00:00.000Z",
      {
        modelSelection: { model: "gpt-sub" },
        lineage: { parentThreadId: "id-canary-px", relationshipToParent: "subagent" },
        pullRequests: [pr(21, "agent", open, "2026-11-19T10:00:00.000Z")],
      },
      null,
      [],
    );
    // Imported from T3's first version, which kept no runs: the model its creation event names,
    // else unknown.
    for (const [id, number] of [
      ["id-canary-v1", 22],
      ["id-canary-v1-bare", 23],
    ] as const) {
      add(
        id,
        "codex",
        "2026-11-19T09:00:00.000Z",
        {
          modelSelection: { model: "gpt-v1-later" },
          historyOrigin: "v1_import",
          pullRequests: [pr(number, "agent", open, "2026-11-19T10:00:00.000Z")],
        },
        null,
        [],
      );
    }
    db.prepare(
      "INSERT INTO orchestration_events (aggregate_kind, stream_id, event_type, payload_json) VALUES (?,?,?,?)",
    ).run(
      "thread",
      "id-canary-v1",
      "thread.created",
      JSON.stringify({ title: SECRET, modelSelection: { model: "gpt-v1-start" } }),
    );
    db.close();
    const github = (createdAt: string, rest: object) => ({
      createdAt,
      commits: 1,
      after: 0,
      ...rest,
    });
    await write(`${home}/.cache/loadsheet/github-pulls.json`, {
      version: 2,
      pulls: {
        "acme/app#13": github("2026-11-18T09:00:00Z", {
          state: "merged",
          mergedAt: "2026-11-18T09:30:00Z",
          checkedAt: now,
        }),
        "acme/app#14": github("2026-11-18T08:59:59Z", { state: "open", checkedAt: now }),
        "acme/app#15": github("2026-11-18T09:10:00Z", {
          state: "open",
          checkedAt: "2026-11-22T10:00:00Z",
        }),
        "acme/app#16": github("2026-11-18T09:20:00Z", {
          state: "open",
          checkedAt: "2026-11-18T12:00:00Z",
        }),
        "acme/app#17": github("2026-11-18T09:20:00Z", { state: "open", checkedAt: now }),
      },
    });

    const result = await scan([], sessionStores);

    const cell = { via: "t3-code", project: "acme/app", harness: "codex" };
    const blank = { closed: 0, stale: 0, mergeSeconds: 0, mergedIn1h: 0, mergedIn1d: 0 };
    const unchecked = { checked: 0, checkedMerged: 0, commits: 0, commitsAfterOpen: 0, oneShot: 0 };
    expect(result.usage!.pulls).toEqual([
      {
        ...cell,
        harness: "claude-code",
        day: "2026-11-18",
        model: "unknown",
        ...blank,
        ...unchecked,
        pulls: 1,
        merged: 0,
        open: 1,
      },
      {
        ...cell,
        day: "2026-11-18",
        model: "gpt-z",
        pulls: 5,
        merged: 2,
        closed: 0,
        open: 3,
        stale: 1,
        mergeSeconds: 1800 + 7200,
        mergedIn1h: 1,
        mergedIn1d: 2,
        checked: 3,
        checkedMerged: 1,
        commits: 3,
        commitsAfterOpen: 0,
        oneShot: 1,
      },
      ...["gpt-sub", "gpt-v1-start", "unknown"].map((model) => ({
        ...cell,
        day: "2026-11-19",
        model,
        ...blank,
        ...unchecked,
        pulls: 1,
        merged: 0,
        open: 1,
      })),
    ]);
    expect(findCanary(result, [tmp, SECRET, "id-canary"])).toEqual([]);
  });

  it("hashes the provider thread the linking run used, and no thread when T3 never said which", async () => {
    const { db, add, addProviderThread, run } = await makeT3();
    const link = (number: number) => ({
      host: "github.com",
      repository: "acme/app",
      number,
      title: SECRET,
      source: "agent",
      linkedAt: "2026-11-20T10:00:00.000Z",
      snapshot: { state: "open", syncedAt: new Date().toISOString(), title: SECRET },
    });
    const ref = (nativeId: string, createdAt: string) => ({
      nativeThreadRef: { driver: "claudeAgent", nativeId },
      createdAt,
    });
    // Two Claude sessions under each thread: the newer one is not the one that ran at the link.
    for (const [thread, number] of [
      ["id-canary-known", 51],
      ["id-canary-legacy", 52],
    ] as const) {
      add(
        thread,
        "claudeAgent",
        "2026-11-20T08:00:00.000Z",
        { modelSelection: { model: "claude-x" }, pullRequests: [link(number)] },
        null,
        [],
      );
      addProviderThread(
        thread,
        `${thread}-a`,
        "claudeAgent",
        ref(`${thread}-a-native`, "2026-11-20T08:00:00.000Z"),
        [],
      );
      addProviderThread(
        thread,
        `${thread}-b`,
        "claudeAgent",
        ref(`${thread}-b-native`, "2026-11-20T09:00:00.000Z"),
        [],
      );
    }
    run(
      "id-canary-known",
      "claudeAgent",
      "2026-11-20T09:30:00.000Z",
      "claude-x",
      undefined,
      "id-canary-known-a",
    );
    run("id-canary-legacy", "claudeAgent", "2026-11-20T09:30:00.000Z", "claude-x");
    const piId = "id-canary-pull-pi-session";
    const file = await piSession(piId, IN);
    add(
      "id-canary-pull-pi-app",
      "pi-custom",
      "2026-11-20T08:00:00.000Z",
      {
        pullRequests: [link(53)],
      },
      null,
      [],
      { nativeThreadRef: { driver: "pi", nativeId: file } },
    );
    run(
      "id-canary-pull-pi-app",
      "pi-custom",
      "2026-11-20T09:30:00.000Z",
      "pi-model",
      undefined,
      "id-canary-pull-pi-app-pt",
    );
    try {
      const rows = db
        .prepare(hostPulls.query)
        .all({ $since: "2026-11-18T00:00:00.000Z", $github: "[]" }) as Record<string, unknown>[];
      const facts = hostPulls.facts(rows as never, { home, env: {} });
      expect(facts).toHaveLength(3);
      expect(facts.map((fact) => ("threadId" in fact ? fact.threadId : undefined))).toEqual(
        expect.arrayContaining([
          threadHash("id-canary-known-a-native"),
          threadHash(piId),
          undefined,
        ]),
      );
    } finally {
      db.close();
    }
  });

  it("credits neither a queued run nor a resumed import's later run with an earlier link", async () => {
    const { db, add, run } = await makeT3();
    const link = (number: number, linkedAt: string) => ({
      host: "github.com",
      repository: "acme/app",
      number,
      title: SECRET,
      source: "agent",
      linkedAt,
      snapshot: { state: "open", syncedAt: new Date().toISOString(), title: SECRET },
    });
    add(
      "id-canary-queued",
      "codex",
      "2026-11-20T09:00:00.000Z",
      {
        modelSelection: { model: "gpt-q-later" },
        pullRequests: [link(31, "2026-11-20T10:00:00.000Z")],
      },
      null,
      [],
    );
    run("id-canary-queued", "codex", "2026-11-20T09:00:01.000Z", "gpt-q");
    // Asked for before the link: one still queued, one that started after it.
    run("id-canary-queued", "codex", "2026-11-20T09:30:00.000Z", "gpt-queued", null);
    run(
      "id-canary-queued",
      "codex",
      "2026-11-20T09:40:00.000Z",
      "gpt-late",
      "2026-11-20T11:00:00.000Z",
    );
    // Imported from T3's first version and resumed after its first link.
    add(
      "id-canary-resumed",
      "codex",
      "2026-11-21T09:00:00.000Z",
      {
        modelSelection: { model: "gpt-resumed" },
        historyOrigin: "v1_import",
        pullRequests: [link(41, "2026-11-21T10:00:00.000Z"), link(42, "2026-11-21T13:00:00.000Z")],
      },
      null,
      [],
    );
    db.prepare(
      "INSERT INTO orchestration_events (aggregate_kind, stream_id, event_type, payload_json) VALUES (?,?,?,?)",
    ).run(
      "thread",
      "id-canary-resumed",
      "thread.created",
      JSON.stringify({ title: SECRET, modelSelection: { model: "gpt-v1" } }),
    );
    run("id-canary-resumed", "codex", "2026-11-21T12:00:00.000Z", "gpt-resumed");
    db.close();

    const result = await scan([], sessionStores);

    const pull = (day: string, model: string) =>
      expect.objectContaining({ harness: "codex", day, model, pulls: 1, open: 1 });
    expect(result.usage!.pulls).toEqual([
      pull("2026-11-20", "gpt-q"),
      pull("2026-11-21", "gpt-resumed"),
      pull("2026-11-21", "gpt-v1"),
    ]);
    expect(findCanary(result, [tmp, SECRET, "id-canary"])).toEqual([]);
  });

  it("leaves unchecked the commits GitHub did not date", async () => {
    const { db, add } = await makeT3();
    const now = new Date().toISOString();
    add(
      "id-canary-long",
      "codex",
      "2026-11-22T09:00:00.000Z",
      {
        modelSelection: { model: "gpt-z" },
        pullRequests: [50, 51, 52, 53].map((number) => ({
          host: "github.com",
          repository: "acme/app",
          number,
          title: SECRET,
          source: "agent",
          linkedAt: "2026-11-22T10:00:00.000Z",
          snapshot: { state: "open", syncedAt: "2026-11-22T10:00:00.000Z", title: SECRET },
        })),
      },
      null,
      [],
    );
    db.close();
    const merged = (commits?: number) => ({
      state: "merged",
      createdAt: "2026-11-22T09:30:00Z",
      mergedAt: "2026-11-22T10:30:00Z",
      ...(commits === undefined ? {} : { commits, after: 0 }),
      checkedAt: now,
    });
    const pulls = {
      "acme/app#50": merged(3),
      "acme/app#51": merged(45),
      "acme/app#52": merged(260),
      // GitHub answered, but did not date every commit: no counts, which is not none.
      "acme/app#53": merged(),
    };
    /** The cell when the commit counts of `counted` are checked. */
    const cell = (counted: number[]) => ({
      via: "t3-code",
      project: "acme/app",
      harness: "codex",
      day: "2026-11-22",
      model: "gpt-z",
      pulls: 4,
      merged: 4,
      closed: 0,
      open: 0,
      stale: 0,
      mergeSeconds: 4 * 3600,
      mergedIn1h: 4,
      mergedIn1d: 4,
      checked: counted.length,
      checkedMerged: counted.length,
      commits: counted.reduce((sum, each) => sum + each, 0),
      commitsAfterOpen: 0,
      oneShot: counted.length,
    });
    await write(`${home}/.cache/loadsheet/github-pulls.json`, { version: 2, pulls });
    expect((await scan([], sessionStores)).usage!.pulls).toEqual([cell([3, 45, 260])]);
  });

  it("lists the GitHub pull requests it counts, for --github to ask about", async () => {
    const { db, add } = await makeT3();
    add(
      "id-canary-pc",
      "codex",
      "2026-11-21T09:00:00.000Z",
      {
        pullRequests: [
          {
            host: "github.com",
            repository: "acme/app",
            number: 7,
            linkedAt: "2026-11-21T10:00:00Z",
          },
          {
            host: "gitlab.com",
            repository: "acme/app",
            number: 8,
            linkedAt: "2026-11-21T10:00:00Z",
          },
        ],
      },
      null,
      [],
    );
    try {
      expect(db.prepare(hostAdapters[0]!.sessions.queries.pullKeys).all()).toEqual([
        { repo: "acme/app", number: 7, state: null, synced: null },
      ]);
    } finally {
      db.close();
    }
  });

  it("treats a GitHub cache with an unsupported version like a missing cache", async () => {
    (await makeT3()).db.close();
    const missing = await scan([], sessionStores);
    expect(missing.coverage.find((row) => row.harness === "t3-code")?.unread).toBeUndefined();

    await write(`${home}/.cache/loadsheet/github-pulls.json`, {
      version: 999,
      pulls: { "acme/app#1": true },
    });
    expect(await scan([], sessionStores)).toEqual(missing);
  });

  it("gets a Coverage row only to say it could not be read", async () => {
    await write(`${home}/.t3/userdata/statev2.sqlite`, "not a database\n");
    const result = await scan([], sessionStores);
    expect(parseScan(result)).toEqual(result);
    expect(result.coverage).toEqual([
      expect.objectContaining({ harness: "t3-code", installed: false, unread: ["statev2.sqlite"] }),
    ]);
  });
});

/** A Codex state database with the columns the store reads, and the ids, titles and messages it must not. */
const makeCodexState = async (file = "state_5.sqlite") => {
  const db = await sqlite(
    `${home}/.codex/${file}`,
    `CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, created_at INTEGER NOT NULL,
      source TEXT NOT NULL, cwd TEXT NOT NULL, title TEXT NOT NULL, tokens_used INTEGER NOT NULL DEFAULT 0,
      git_origin_url TEXT, first_user_message TEXT NOT NULL DEFAULT '', model TEXT,
      created_at_ms INTEGER, thread_source TEXT, originator TEXT)`,
  );
  const insert = db.prepare("INSERT INTO threads VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)");
  const row = (
    id: string,
    at: Date,
    thread: { source: string; threadSource: string | null; originator: string | null },
    tokens: number,
    remote: string | null,
  ) =>
    insert.run(
      id,
      `${home}/.codex/sessions/rollout-${id}.jsonl`,
      Math.floor(at.getTime() / 1000),
      thread.source,
      `${home}/code/app`,
      SECRET,
      tokens,
      remote,
      SECRET,
      "gpt-z",
      at.getTime(),
      thread.threadSource,
      thread.originator,
    );
  return { db, row };
};

const codexRollout = async (id: string, iso: string, parent?: string) => {
  const stamp = iso.slice(0, 19).replaceAll(":", "-");
  const lines = [
    {
      timestamp: iso,
      type: "session_meta",
      payload: {
        id,
        timestamp: iso,
        cwd: `${home}/code/app`,
        originator: "codex_cli_rs",
        source: parent ? { subagent: { thread_spawn: { parent_thread_id: parent } } } : "cli",
      },
    },
    {
      timestamp: iso,
      type: "event_msg",
      payload: { type: "task_started", started_at: Math.floor(Date.parse(iso) / 1000) },
    },
    {
      timestamp: iso,
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: {
            input_tokens: 100,
            cached_input_tokens: 40,
            output_tokens: 10,
            reasoning_output_tokens: 0,
            total_tokens: 110,
          },
          last_token_usage: {
            input_tokens: 100,
            cached_input_tokens: 40,
            output_tokens: 10,
            reasoning_output_tokens: 0,
            total_tokens: 110,
          },
        },
      },
    },
  ];
  await write(
    `${home}/.codex/sessions/${iso.slice(0, 4)}/${iso.slice(5, 7)}/${iso.slice(8, 10)}/rollout-${stamp}-${id}.jsonl`,
    lines.map((line) => JSON.stringify(line)).join("\n") + "\n",
  );
};

const unsplitRows = (result: Scan) =>
  result.usage!.tokens.map(
    (cell: TokenCell) =>
      `${cell.harness} ${cell.via} ${cell.day} ${cell.project} ${cell.thread} ${cell.model} ${cell.requests} ${cell.input + cell.output + cell.cacheRead + cell.cacheWrite} ${cell.unsplit ?? 0}`,
  );

it.each([false, true])(
  "recovers T3 cache usage with companion databases unread: %s",
  async (corrupt) => {
    const at = "2026-11-22T10:00:00.000Z";
    const native = "019a0000-0000-7000-8000-00000000c0de";
    const damaged = "019a0000-0000-7000-8000-00000000bad0";
    const rollout = (id: string) => `rollout-2026-11-22T10-00-00-${id}.jsonl`;
    await codexRollout(native, at);
    await write(`${home}/.codex/archived_sessions/${rollout(damaged)}.zst`, "bad archive");
    await scanCache({
      [`${home}/.claude/projects/-code-app/id-canary-gone.jsonl`]: {
        r: [request(at, [60, 30, 0, 9], null)],
      },
      [`${home}/.codex/archived_sessions/${rollout(damaged)}`]: {
        p: "codex",
        r: [request(at, [60, 30, 0, 9], null, { model: 2 })],
      },
      [`${home}/.codex/sessions/2026/11/22/${rollout(native)}`]: {
        p: "codex",
        r: [request(at, [90, 90, 0, 9], null, { model: 2 })],
      },
    });
    if (corrupt) {
      await write(`${home}/.t3/userdata/statev2.sqlite`, "bad database");
      await write(`${home}/.codex/state_5.sqlite`, "bad database");
    }

    const result = await scan([claudeCode, codex], sessionStores);
    expect(unsplitRows(result)).toEqual([
      "claude-code unknown 2026-11-22 unknown main claude-x 1 99 0",
      "codex codex_cli_rs 2026-11-22 ~/code/app main unknown 1 110 0",
      "codex unknown 2026-11-22 unknown main gpt-z 1 99 0",
    ]);
    expect(sessionRows(result)).toEqual({
      "claude-code unknown 2026-11-22 unknown main": [1, 0, 0],
      "codex codex_cli_rs 2026-11-22 ~/code/app main": [1, 0, 0],
      "codex unknown 2026-11-22 unknown main": [1, 0, 0],
    });
    expect(result.coverage.find((row) => row.harness === "claude-code")?.unread).toEqual(
      corrupt ? ["statev2.sqlite"] : undefined,
    );
    expect(result.coverage.find((row) => row.harness === "codex")?.unread).toEqual(
      corrupt ? ["codex-state"] : undefined,
    );
  },
);

it.each([null, "shared"])("counts copies of a gone Codex rollout once (key: %s)", async (key) => {
  const at = "2026-11-22T10:00:00.000Z";
  const rollout = "rollout-2026-11-22T10-00-00-019a0000-0000-7000-8000-00000000bad0.jsonl";
  const shared = request(at, [60, 30, 0, 9], key, { model: 2 });
  const repeated = request(at, [6, 3, 0, 1], null, { model: 2 });
  await scanCache({
    [`${home}/.codex/archived_sessions/${rollout}.zst`]: { p: "codex", r: [shared, repeated] },
    [`${home}/.codex/sessions/2026/11/22/${rollout}`]: {
      p: "codex",
      r: [shared, repeated, repeated],
      t: [request("2026-11-23T10:00:00.000Z", [60, 30, 0, 9], null, { model: 2 })],
    },
  });

  const result = await scan([codex]);
  expect(sessionRows(result)).toEqual({ "codex unknown 2026-11-22 unknown main": [1, 0, 0] });
  expect(unsplitRows(result)).toEqual([
    "codex unknown 2026-11-22 unknown main gpt-z 3 119 0",
    "codex unknown 2026-11-23 unknown main gpt-z 1 99 0",
  ]);
});

describe("Codex's state database", () => {
  const plain = { source: "vscode", threadSource: null, originator: "T3 Code" };
  const spawned = {
    source: JSON.stringify({
      subagent: { thread_spawn: { parent_thread_id: "id-canary-parent", depth: 1 } },
    }),
    threadSource: "subagent",
    originator: "codex_exec",
  };

  it("keeps JSON and malformed source payloads inside SQLite with or without a cache", async () => {
    const { db, row } = await makeCodexState();
    row("plain", IN, plain, 0, null);
    row("child", IN, spawned, 0, null);
    row("invalid", IN, { ...plain, source: `{"private":"${SECRET}"` }, 0, null);
    row("json", OLD, { ...plain, source: JSON.stringify({ private: SECRET }) }, 0, null);
    const statement = db.prepare(codexStateDb(() => home).query);
    try {
      for (const $hasCache of [0, 1]) {
        const rows = statement.all({ $hasCache, $since: IN.getTime() });
        expect(
          rows.map(({ id, source, spawned, parent }) => [id, source, spawned, parent]),
        ).toEqual([
          ["plain", "vscode", 0, null],
          ["child", null, 1, "id-canary-parent"],
          ["invalid", null, 0, null],
          ...($hasCache ? [["json", null, 0, null]] : []),
        ]);
        expect(JSON.stringify(rows)).not.toContain(SECRET);
      }
    } finally {
      db.close();
    }
  });

  it("names a counted rollout from a thread older than the usage window", async () => {
    const id = "019a0000-0000-7000-8000-00000000c0de";
    await codexRollout(id, IN.toISOString());
    const { db, row } = await makeCodexState();
    row(id, OLD, plain, 500, null);
    db.exec(
      "ALTER TABLE threads ADD COLUMN name TEXT; ALTER TABLE threads ADD COLUMN updated_at INTEGER; ALTER TABLE threads ADD COLUMN updated_at_ms INTEGER",
    );
    db.prepare("UPDATE threads SET name=?, updated_at=? WHERE id=?").run(
      "Old Codex thread",
      OLD.getTime() / 1000,
      id,
    );
    db.close();

    const result = await scan([codex]);

    expect(result.usage?.threads).toContainEqual(
      expect.objectContaining({ harness: "codex", id: threadHash(id), tokens: 110 }),
    );
    expect(result.usage?.titles).toEqual([
      { harness: "codex", id: threadHash(id), title: "Old Codex thread" },
    ]);
  });

  it("counts state-only sessions without attributing their token snapshots as spend", async () => {
    const { db, row } = await makeCodexState();
    row("id-canary-gone-1", IN, plain, 5000, "git@github.com:acme/app.git");
    row("id-canary-gone-2", new Date("2026-11-21T23:59:00.000Z"), spawned, 700, null);
    row(
      "id-canary-gone-3",
      new Date("2026-11-21T08:00:00.000Z"),
      { ...plain, originator: null },
      0,
      null,
    );
    row("id-canary-old", OLD, plain, 9999, null);
    db.close();

    const result = await scan([codex]);

    expect(parseScan(result)).toEqual(result);
    expect(result.sessions).toEqual([]);
    expect(unsplitRows(result)).toEqual([]);
    expect(sessionRows(result)).toEqual({
      "codex codex_exec 2026-11-21 ~/code/app subagent": [1, 0, 0],
      "codex vscode 2026-11-21 ~/code/app main": [1, 0, 0],
      "codex T3 Code 2026-11-22 acme/app main": [1, 0, 0],
    });
    expect(findCanary(result, [tmp, SECRET, "id-canary"])).toEqual([]);
  });

  it("skips a thread whose rollout is listed", async () => {
    const id = "019a0000-0000-7000-8000-00000000c0de";
    await codexRollout(id, "2026-11-22T10:00:00.000Z");
    const { db, row } = await makeCodexState();
    row(id, IN, { source: "cli", threadSource: "user", originator: "codex_cli_rs" }, 110, null);
    row("id-canary-gone", IN, plain, 5000, null);
    db.close();

    const result = await scan([codex]);

    expect(parseScan(result)).toEqual(result);
    expect(unsplitRows(result)).toEqual([
      "codex codex_cli_rs 2026-11-22 ~/code/app main unknown 1 110 0",
    ]);
    expect(sessionRows(result)).toEqual({
      "codex codex_cli_rs 2026-11-22 ~/code/app main": [1, 0, 0],
      "codex T3 Code 2026-11-22 ~/code/app main": [1, 0, 0],
    });
    expect(findCanary(result, [tmp, SECRET, "id-canary", id])).toEqual([]);
  });

  it("takes tokens from T3's scan cache and session metadata from state", async () => {
    const listed = "019a0000-0000-7000-8000-00000000c0de";
    await codexRollout(listed, "2026-11-22T10:00:00.000Z");
    const { db, row } = await makeCodexState();
    row("id-canary-cached", IN, spawned, 5000, "git@github.com:acme/app.git");
    row("id-canary-state", IN, plain, 700, null);
    row(listed, IN, plain, 110, null);
    db.close();
    const rollout = (id: string) =>
      `${home}/.codex/sessions/2026/11/22/rollout-2026-11-22T10-00-00-${id}.jsonl`;
    const gpt = { model: 2 };
    await scanCache({
      // Gone, and in the state database: its split, across two days, with the state's fields.
      [rollout("id-canary-cached")]: {
        p: "codex",
        r: [
          request("2026-11-22T10:00:00.000Z", [60, 30, 0, 9], null, gpt),
          request("2026-11-23T10:00:00.000Z", [6, 3, 0, 1], null, { ...gpt, calls: 2 }),
        ],
      },
      // Gone, and not in the state database: its session from the cache, its via unknown.
      [rollout("id-canary-orphan")]: {
        p: "codex",
        r: [request("2026-11-21T10:00:00.000Z", [4, 0, 0, 4], null, gpt)],
      },
      // Listed: the rollout counts it.
      [rollout(listed)]: {
        p: "codex",
        r: [request("2026-11-22T10:00:00.000Z", [9, 9, 9, 9], null, gpt)],
      },
    });

    const result = await scan([codex]);

    expect(parseScan(result)).toEqual(result);
    expect(unsplitRows(result)).toEqual([
      "codex unknown 2026-11-21 unknown main gpt-z 1 8 0",
      "codex codex_cli_rs 2026-11-22 ~/code/app main unknown 1 110 0",
      "codex codex_exec 2026-11-22 acme/app subagent gpt-z 1 99 0",
      "codex codex_exec 2026-11-23 acme/app subagent gpt-z 2 10 0",
    ]);
    expect(sessionRows(result)).toEqual({
      "codex unknown 2026-11-21 unknown main": [1, 0, 0],
      "codex codex_exec 2026-11-22 acme/app subagent": [1, 0, 0],
      "codex codex_cli_rs 2026-11-22 ~/code/app main": [1, 0, 0],
      "codex T3 Code 2026-11-22 ~/code/app main": [1, 0, 0],
    });
    expect(findCanary(result, [tmp, SECRET, "id-canary", listed])).toEqual([]);
  });

  it("counts a gone subagent's tokens in the thread the user started, however deep it was opened", async () => {
    const { db, row } = await makeCodexState();
    const openedBy = (parent: string, depth: number) => ({
      ...spawned,
      source: JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: parent, depth } } }),
    });
    row("id-canary-root", IN, plain, 0, null);
    row("id-canary-a", IN, openedBy("id-canary-root", 1), 0, null);
    row("id-canary-b", IN, openedBy("id-canary-a", 2), 0, null);
    // Two threads that name each other end the climb without a root of their own.
    row("id-canary-x", IN, openedBy("id-canary-y", 2), 0, null);
    row("id-canary-y", IN, openedBy("id-canary-x", 2), 0, null);
    db.close();
    const rollout = (id: string) =>
      `${home}/.codex/sessions/2026/11/22/rollout-2026-11-22T10-00-00-${id}.jsonl`;
    const cached = (tokens: number) => ({
      p: "codex",
      r: [request("2026-11-22T10:00:00.000Z", [tokens, 0, 0, 0], null, { model: 2 })],
    });
    await scanCache({
      [rollout("id-canary-a")]: cached(10),
      [rollout("id-canary-b")]: cached(200),
      [rollout("id-canary-x")]: cached(3000),
    });

    const result = await scan([codex]);

    expect(parseScan(result)).toEqual(result);
    const threads = new Map(result.usage?.threads?.map(({ id, tokens }) => [id, tokens]));
    expect(threads.get(threadHash("id-canary-root"))).toBe(210);
    expect(threads.has(threadHash("id-canary-a"))).toBe(false);
    expect(threads.has(threadHash("id-canary-b"))).toBe(false);
    expect([...threads.values()].reduce((sum, tokens) => sum + tokens, 0)).toBe(3210);
    expect(findCanary(result, [tmp, SECRET, "id-canary"])).toEqual([]);
  });

  it("climbs exactly sixteen parents through old and native threads, including cycles", async () => {
    const { db, row } = await makeCodexState();
    const child = (id: string, parent: string) =>
      row(
        id,
        OLD,
        {
          ...spawned,
          source: JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: parent } } }),
        },
        0,
        null,
      );
    for (let i = 1; i <= 18; i++) child(`deep-${i}`, `deep-${i - 1}`);
    child("a", "b");
    child("b", "c");
    child("c", "a");
    db.close();
    const cache = (id: string, input: number) => [
      `${home}/.codex/sessions/2026/11/22/rollout-2026-11-22T10-00-00-${id}.jsonl`,
      { p: "codex", r: [request(IN.toISOString(), [input, 0, 0, 0], null, { model: 2 })] },
    ];
    await scanCache(
      Object.fromEntries([cache("deep-18", 42), cache("deep-10", 99), cache("a", 7)]),
    );
    const store = codexStateDb(() => `${home}/.codex`);
    const read = await readStore(store, { home, env: {} }, IN.getTime(), ["deep-10"], new Map(), [
      { id: "deep-18", via: "paseo" },
      { id: "deep-18", via: "z-driver" },
    ]);
    expect(read && "facts" in read && read.facts).toEqual([
      expect.objectContaining({
        type: "usage-tokens",
        threadId: threadHash("deep-2"),
        via: "paseo",
        input: 42,
      }),
      expect.objectContaining({
        type: "usage-tokens",
        threadId: threadHash("b"),
        via: "codex_exec",
        input: 7,
      }),
    ]);
  });

  it("only sends current state rows to the join when no usage cache needs old parents", async () => {
    const { db, row } = await makeCodexState("state_4.sqlite");
    row("before", new Date(IN.getTime() - 1), plain, 0, null);
    row("exact", IN, plain, 0, null);
    row("seconds", IN, plain, 0, null);
    db.exec("UPDATE threads SET created_at_ms=NULL WHERE id='seconds'");
    db.close();

    const store = codexStateDb(() => `${home}/.codex`);
    const join = store.join;
    store.join = (rows, ...args) => {
      const selected = [...rows];
      expect(selected.map((row) => row.id)).toEqual(["exact", "seconds"]);
      return join(selected, ...args);
    };
    const result = await readStore(store, { home, env: {} }, IN.getTime());
    expect(result && "facts" in result && result.facts).toHaveLength(2);
  });

  it("uses the millisecond start boundary and the UTC day for cached requests", async () => {
    const { db, row } = await makeCodexState();
    row("before", new Date(IN.getTime() - 1), plain, 0, null);
    row("exact", IN, plain, 0, null);
    row("seconds", IN, plain, 0, null);
    db.exec("UPDATE threads SET created_at_ms=NULL WHERE id='seconds'");
    db.close();
    await scanCache({
      [`${home}/.codex/sessions/2026/11/22/rollout-2026-11-22T10-00-00-before.jsonl`]: {
        p: "codex",
        r: [
          request(OLD.toISOString(), [23, 0, 0, 0], null),
          request("2026-11-22T00:00:00.000Z", [11, 0, 0, 0], null),
        ],
      },
    });
    const read = await readStore(
      codexStateDb(() => `${home}/.codex`),
      { home, env: {} },
      IN.getTime(),
    );
    expect(read && "facts" in read && read.facts).toEqual([
      expect.objectContaining({ type: "usage-session", day: "2026-11-22" }),
      expect.objectContaining({ type: "usage-session", day: "2026-11-22" }),
      expect.objectContaining({
        type: "usage-tokens",
        day: "2026-11-22",
        input: 11,
        threadId: threadHash("before"),
      }),
    ]);
  });

  it("reads the newest Codex state database", async () => {
    const old = await makeCodexState("state_4.sqlite");
    old.row("id-canary-stale", new Date("2026-11-21T09:00:00Z"), plain, 4444, null);
    old.db.close();
    const newest = await makeCodexState("state_5.sqlite");
    newest.row("id-canary-gone", IN, plain, 5000, null);
    newest.db.close();
    // A name that only looks like a version is not read.
    await write(`${home}/.codex/state_9.sqlite.bak`, "not a database\n");

    const result = await scan([codex]);

    expect(sessionRows(result)).toEqual({ "codex T3 Code 2026-11-22 ~/code/app main": [1, 0, 0] });
    expect(result.coverage.find((row) => row.harness === "codex")?.unread).toBeUndefined();
  });

  it("no state database is not unread", async () => {
    await write(`${home}/.codex/config.toml`, "");
    const result = await scan([codex]);
    expect(result.usage?.tokens ?? []).toEqual([]);
    expect(result.coverage.find((row) => row.harness === "codex")?.unread).toBeUndefined();
  });

  it("backfills nothing when Codex's rollouts were not listed", async () => {
    const { db, row } = await makeCodexState();
    row("id-canary-gone", IN, plain, 5000, null);
    db.close();
    const result = await scan([]);
    expect(result.usage?.tokens ?? []).toEqual([]);
  });
});

describe("Paseo's agent records", () => {
  const paseoScan = (harnesses: Harness[], env: Record<string, string> = {}, cwd?: string) =>
    scanMachine({
      harnesses,
      drivers: sessionDrivers,
      days: 7,
      usageDays: 7,
      tool: "loadsheet@0.0.0-test",
      machine: "test-machine",
      now: NOW,
      place: { home, env, ...(cwd ? { cwd } : {}) },
      cacheDir: false,
    });
  /** A record as Paseo 0.18 writes it, under `<PASEO_HOME>/agents/<project>/`, title and all. */
  const agent = async (
    provider: string,
    sessionId: string | null,
    root = `${home}/.paseo`,
    createdAt = IN.toISOString(),
    nativeHandle = sessionId,
  ) => {
    const id = `id-canary-agent-${provider}-${sessionId ?? "none"}`;
    await write(`${root}/agents/home-code-app/${id}.json`, {
      id,
      provider,
      cwd: `${home}/code/app`,
      createdAt,
      updatedAt: createdAt,
      title: SECRET,
      labels: { note: SECRET },
      config: { model: "m" },
      runtimeInfo: { provider, sessionId, model: "m" },
      persistence: sessionId ? { provider, sessionId, nativeHandle } : null,
      internal: false,
    });
  };
  const claudeLine = (sessionId: string, side: boolean, entrypoint: string) =>
    `${JSON.stringify({
      type: "assistant",
      timestamp: IN.toISOString(),
      sessionId,
      cwd: `${home}/code/app`,
      entrypoint,
      isSidechain: side,
      message: {
        id: `id-canary-request-${side}`,
        model: "claude-x",
        content: [],
        usage: { input_tokens: side ? 7 : 100, output_tokens: 1 },
      },
    })}\n`;
  const claudeFile = async (path: string, text: string) => {
    await write(path, text);
    await NodeFSP.utimes(path, IN, IN);
  };

  it("credits the Claude Code sessions it drove, subagents too, and counts none twice", async () => {
    const project = `${home}/.claude/projects/${`${home}/code/app`.replace(/[^a-zA-Z0-9]/gu, "-")}`;
    const driven = "id-canary-claude-driven";
    await claudeFile(`${project}/${driven}.jsonl`, claudeLine(driven, false, "sdk-cli"));
    await claudeFile(
      `${project}/${driven}/subagents/agent-id-canary-a.jsonl`,
      claudeLine(driven, true, "sdk-cli"),
    );
    await claudeFile(`${project}/id-canary-own.jsonl`, claudeLine("id-canary-own", false, "cli"));
    await agent("claude", driven);

    const result = await paseoScan([claudeCode]);

    expect(parseScan(result)).toEqual(result);
    expect(sessionRows(result)).toEqual({
      "claude-code cli 2026-11-22 ~/code/app main": [1, 0, 0],
      "claude-code paseo 2026-11-22 ~/code/app main": [1, 0, 0],
      "claude-code paseo 2026-11-22 ~/code/app subagent": [1, 0, 0],
    });
    expect(tokenRows(result)).toEqual([
      { key: "claude-code cli 2026-11-22 ~/code/app main claude-x", counts: [1, 100, 1, 0, 0, 0] },
      {
        key: "claude-code paseo 2026-11-22 ~/code/app main claude-x",
        counts: [1, 100, 1, 0, 0, 0],
      },
      {
        key: "claude-code paseo 2026-11-22 ~/code/app subagent claude-x",
        counts: [1, 7, 1, 0, 0, 0],
      },
    ]);
    expect(result.sessions.map((cell) => cell.via).sort()).toEqual(["cli", "paseo"]);
    // Without the record, the session is the SDK's again.
    await NodeFSP.rm(`${home}/.paseo`, { recursive: true });
    expect(Object.keys(sessionRows(await paseoScan([claudeCode])))).toEqual([
      "claude-code cli 2026-11-22 ~/code/app main",
      "claude-code sdk-cli 2026-11-22 ~/code/app main",
      "claude-code sdk-cli 2026-11-22 ~/code/app subagent",
    ]);
    expect(findCanary(result, [tmp, SECRET, "id-canary"])).toEqual([]);
  });

  it("reads a custom provider as the one it extends, and its own id without a config", async () => {
    const project = `${home}/.claude/projects/${`${home}/code/app`.replace(/[^a-zA-Z0-9]/gu, "-")}`;
    const driven = "id-canary-claude-custom";
    await claudeFile(`${project}/${driven}.jsonl`, claudeLine(driven, false, "sdk-cli"));
    await agent("my-claude", driven);
    await agent("my-gemini", "id-canary-gemini");
    const config = (providers: Record<string, unknown>) =>
      write(`${home}/.paseo/config.json`, {
        version: 1,
        agents: { providers },
      });
    await config({
      "my-claude": { extends: "claude-work", label: SECRET, env: { ANTHROPIC_API_KEY: SECRET } },
      "claude-work": { extends: "claude", label: "Work" },
      "my-gemini": { extends: "acp", label: "Gemini", command: ["gemini", "--acp"] },
      loop: { extends: "loop" },
    });

    const result = await paseoScan([claudeCode]);

    expect(sessionRows(result)).toEqual({
      "claude-code paseo 2026-11-22 ~/code/app main": [1, 0, 0],
      "my-gemini paseo 2026-11-22 ~/code/app main": [1, 0, 0],
    });
    expect(tokenRows(result).map((row) => row.key)).toEqual([
      "claude-code paseo 2026-11-22 ~/code/app main claude-x",
    ]);
    expect(findCanary(result, [tmp, SECRET, "id-canary"])).toEqual([]);

    // A broken or missing config leaves each provider its own id, as before.
    const today = {
      "claude-code sdk-cli 2026-11-22 ~/code/app main": [1, 0, 0],
      "my-claude paseo 2026-11-22 ~/code/app main": [1, 0, 0],
      "my-gemini paseo 2026-11-22 ~/code/app main": [1, 0, 0],
    };
    await write(`${home}/.paseo/config.json`, "{");
    expect(sessionRows(await paseoScan([claudeCode]))).toEqual(today);
    await NodeFSP.rm(`${home}/.paseo/config.json`);
    expect(sessionRows(await paseoScan([claudeCode]))).toEqual(today);
  });

  it("credits Codex's rollouts by thread id and OpenCode's sessions and their subagents", async () => {
    const thread = "019a0000-0000-7000-8000-0000000c0de1";
    await codexRollout(thread, IN.toISOString());
    await codexRollout("019a0000-0000-7000-8000-0000000c0de2", IN.toISOString());
    const db = await sqlite(
      `${home}/.local/share/opencode/opencode.db`,
      `CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, directory TEXT,
        title TEXT, model TEXT, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER,
        tokens_cache_read INTEGER, tokens_cache_write INTEGER, time_created INTEGER,
        time_updated INTEGER, time_compacting INTEGER)`,
    );
    const insert = db.prepare("INSERT INTO session VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
    const at = IN.getTime();
    for (const [id, parent] of [
      ["ses_canary_driven", null],
      ["ses_canary_child", "ses_canary_driven"],
      ["ses_canary_grandchild", "ses_canary_child"],
      ["ses_canary_missing_root_child", "ses_canary_old_root"],
      ["ses_canary_old_root", null],
      ["ses_canary_own", null],
    ] as const) {
      const created = id === "ses_canary_old_root" ? OLD.getTime() : at;
      insert.run(
        id,
        "p",
        parent,
        `${home}/code/app`,
        SECRET,
        "gpt-y",
        5,
        1,
        0,
        0,
        0,
        created,
        at,
        null,
      );
    }
    db.close();
    await agent("codex", thread);
    await agent("opencode", "ses_canary_driven");
    await agent("opencode", "ses_canary_old_root");

    const result = await paseoScan([codex, opencode]);

    expect(sessionRows(result)).toEqual({
      "codex codex_cli_rs 2026-11-22 ~/code/app main": [1, 0, 0],
      "codex paseo 2026-11-22 ~/code/app main": [1, 0, 0],
      "opencode cli 2026-11-22 ~/code/app main": [1, 0, 0],
      "opencode paseo 2026-11-22 ~/code/app main": [1, 0, 0],
      "opencode paseo 2026-11-22 ~/code/app subagent": [3, 0, 0],
    });
    expect(tokenRows(result).map((row) => row.key.split(" ").slice(0, 2).join(" "))).toEqual([
      "codex codex_cli_rs",
      "codex paseo",
      "opencode cli",
      "opencode paseo",
      "opencode paseo",
    ]);
    expect(findCanary(result, [tmp, SECRET, "id-canary", "ses_canary", thread])).toEqual([]);
  });

  it("credits Codex subagent Activity to the driven parent on cold, warm and uncached scans", async () => {
    const parent = "019a0000-0000-7000-8000-0000000c0de1";
    const child = "019a0000-0000-7000-8000-0000000c0de2";
    await codexRollout(parent, IN.toISOString());
    await codexRollout(child, IN.toISOString(), parent);
    await agent("codex", parent);
    const cache = `${tmp}/cache`;
    const activity = async (cacheDir: string | false) => {
      const result = await scanMachine({
        harnesses: [codex],
        drivers: sessionDrivers,
        days: 7,
        tool: "loadsheet@0.0.0-test",
        now: NOW,
        place: { home, env: {} },
        cacheDir,
      });
      return result.usage?.activity?.map(({ id, agent, via }) => [id, agent, via]);
    };
    const expected = [
      [threadHash(parent), undefined, "paseo"],
      [threadHash(parent), threadHash(child), "paseo"],
    ];
    expect(await activity(cache)).toEqual(expected);
    expect(await activity(cache)).toEqual(expected);
    expect(await activity(false)).toEqual(expected);

    await NodeFSP.rm(`${home}/.paseo`, { recursive: true });
    expect(await activity(cache)).toEqual([
      [threadHash(parent), undefined, "codex_cli_rs"],
      [threadHash(parent), threadHash(child), "codex_cli_rs"],
    ]);
  });

  it("credits state-only Codex sessions and their backfilled tokens without duplicating rollouts", async () => {
    const listed = "019a0000-0000-7000-8000-00000000c0de";
    const gone = "id-canary-codex-gone";
    const cli = { source: "cli", threadSource: "user", originator: "codex_cli_rs" };
    await codexRollout(listed, IN.toISOString());
    const { db, row } = await makeCodexState();
    for (const id of [listed, gone, "id-canary-codex-own"]) row(id, IN, cli, 110, null);
    db.close();
    await agent("codex", listed);
    await agent("codex", gone);
    const path = `${home}/.codex/sessions/2026/11/22/rollout-2026-11-22T10-00-00`;
    const cached = { p: "codex", r: [request(IN.toISOString(), [4, 0, 0, 4], null, { model: 2 })] };
    await scanCache({ [`${path}-${gone}.jsonl`]: cached, [`${path}-${listed}.jsonl`]: cached });

    const result = await paseoScan([codex]);
    expect(sessionRows(result)).toEqual({
      "codex codex_cli_rs 2026-11-22 ~/code/app main": [1, 0, 0],
      "codex paseo 2026-11-22 ~/code/app main": [2, 0, 0],
    });
    expect(unsplitRows(result)).toEqual([
      "codex paseo 2026-11-22 ~/code/app main gpt-z 1 8 0",
      "codex paseo 2026-11-22 ~/code/app main unknown 1 110 0",
    ]);
  });

  it.each(["missing", "unreadable", "without the thread"])(
    "credits cache-only Codex sessions and tokens when the state DB is %s",
    async (state) => {
      const driven = "id-canary-codex-driven";
      const unmatched = "id-canary-codex-unmatched";
      const listed = "019a0000-0000-7000-8000-00000000c0de";
      await agent("codex", driven);
      await agent("codex", listed);
      await codexRollout(listed, IN.toISOString());
      if (state === "unreadable") await write(`${home}/.codex/state_5.sqlite`, "not SQLite");
      if (state === "without the thread") (await makeCodexState()).db.close();
      const path = `${home}/.codex/sessions/2026/11/22/rollout-2026-11-22T10-00-00`;
      const cached = {
        p: "codex",
        r: [request(IN.toISOString(), [4, 0, 0, 4], null, { model: 2 })],
      };
      await scanCache(
        Object.fromEntries(
          [driven, unmatched, listed].map((id) => [`${path}-${id}.jsonl`, cached]),
        ),
      );

      const result = await paseoScan([codex]);
      expect(sessionRows(result)).toEqual({
        "codex paseo 2026-11-22 unknown main": [1, 0, 0],
        "codex paseo 2026-11-22 ~/code/app main": [1, 0, 0],
        "codex unknown 2026-11-22 unknown main": [1, 0, 0],
      });
      expect(unsplitRows(result)).toEqual([
        "codex paseo 2026-11-22 unknown main gpt-z 1 8 0",
        "codex paseo 2026-11-22 ~/code/app main unknown 1 110 0",
        "codex unknown 2026-11-22 unknown main gpt-z 1 8 0",
      ]);
      expect(findCanary(result, [driven, unmatched, listed])).toEqual([]);
    },
  );

  it("reads records at the root, preferring a project record for the same agent", async () => {
    await agent("pi", null);
    const flat = `${home}/.paseo/agents`;
    const record = { cwd: `${home}/code/app`, createdAt: IN.toISOString() };
    await write(`${flat}/id-canary-agent-pi-none.json`, { ...record, provider: "copilot" });
    await write(`${flat}/id-canary-root.json`, { ...record, provider: "constructor" });
    const result = await paseoScan([]);
    expect(parseScan(JSON.parse(JSON.stringify(result)))).toEqual(result);
    expect(sessionRows(result)).toEqual({
      "constructor paseo 2026-11-22 ~/code/app main": [1, 0, 0],
      "pi paseo 2026-11-22 ~/code/app main": [1, 0, 0],
    });
    expect(findCanary(result, [tmp, "id-canary"])).toEqual([]);
  });

  it("counts one session per record for an agent loadsheet reads no usage of", async () => {
    await agent("copilot", "id-canary-copilot");
    await agent("pi", null);
    await agent("pi", "id-canary-pi", `${home}/.paseo`, "2026-11-23T09:00:00.000Z");
    await agent("claude", "id-canary-claude-gone");
    await write(`${home}/.paseo/agents/home-code-app/broken.json`, "{");
    await write(`${home}/.paseo/agents/home-code-app/notes.txt`, SECRET);

    const result = await paseoScan([claudeCode]);

    expect(parseScan(result)).toEqual(result);
    // A Claude Code session counts from its transcript alone, which is gone here.
    expect(sessionRows(result)).toEqual({
      "copilot paseo 2026-11-22 ~/code/app main": [1, 0, 0],
      "pi paseo 2026-11-22 ~/code/app main": [1, 0, 0],
      "pi paseo 2026-11-23 ~/code/app main": [1, 0, 0],
    });
    expect(result.usage!.tokens).toEqual([]);
    expect(result.coverage.find((row) => row.harness === "paseo")).toBeUndefined();
    expect(findCanary(result, [tmp, SECRET, "id-canary"])).toEqual([]);
  });

  it("credits the Pi sessions it drove, from Pi's own files, and counts none twice", async () => {
    const file = await piSession("id-canary-pi-driven", IN);
    const offRoot = await piSession("id-canary-pi-off-root", IN, `${home}/other-pi-sessions`);
    await agent("pi", "id-canary-pi-driven", undefined, undefined, file);
    await agent("pi", "id-canary-pi-off-root", undefined, undefined, offRoot);

    const result = await paseoScan([pi]);

    expect(parseScan(result)).toEqual(result);
    expect(sessionRows(result)).toEqual({ "pi paseo 2026-11-22 ~/code/app main": [2, 0, 0] });
    expect(tokenRows(result)).toEqual([
      { key: "pi paseo 2026-11-22 ~/code/app main pi-model", counts: [1, 30, 3, 0, 0, 0] },
    ]);
    expect(findCanary(result, [tmp, SECRET, "id-canary"])).toEqual([]);
  });

  it("prefers Paseo attribution for a native Pi transcript also listed by T3", async () => {
    const { db, add } = await makeT3();
    const id = "id-canary-pi-shared";
    const file = await piSession(id, IN);
    add("id-canary-pi-app", "pi", IN.toISOString(), {}, "id-canary-p1", [], {
      nativeThreadRef: { driver: "pi", nativeId: file },
    });
    db.close();
    await agent("pi", id, undefined, undefined, file);

    const result = await paseoScan([pi]);

    expect(sessionRows(result)).toEqual({ "pi paseo 2026-11-22 ~/code/app main": [1, 0, 0] });
    expect(tokenRows(result)).toEqual([
      { key: "pi paseo 2026-11-22 ~/code/app main pi-model", counts: [1, 30, 3, 0, 0, 0] },
    ]);
  });

  it("finds PASEO_HOME as Paseo does, and is unread when its agents cannot be listed", async () => {
    await agent("copilot", "id-canary-1", `${tmp}/work/state`);
    await agent("copilot", "id-canary-2", `${home}/elsewhere`);
    const relative = await paseoScan([], { PASEO_HOME: "state" }, `${tmp}/work`);
    expect(Object.values(sessionRows(relative))).toEqual([[1, 0, 0]]);
    const tilde = await paseoScan([], { PASEO_HOME: "~/elsewhere" });
    expect(Object.values(sessionRows(tilde))).toEqual([[1, 0, 0]]);

    await NodeFSP.mkdir(`${home}/blocked/agents`, { recursive: true });
    await NodeFSP.chmod(`${home}/blocked/agents`, 0o000);
    try {
      const blocked = await paseoScan([], { PASEO_HOME: `${home}/blocked` });
      expect(blocked.coverage.find((row) => row.harness === "paseo")).toMatchObject({
        installed: false,
        unread: ["paseo-agents"],
      });
    } finally {
      await NodeFSP.chmod(`${home}/blocked/agents`, 0o755);
    }
  });
});

describe("cached session stores", () => {
  const options = () => ({
    days: 7,
    usageDays: 7,
    now: NOW,
    tool: "test",
    machine: "test",
    place: { home, env: {} },
    cacheDir: `${tmp}/cache`,
  });

  it("appends only changed Grok folders, including edits and deletions of optional files", async () => {
    const cwd = `${home}/code/app`;
    const summary = {
      created_at: IN.toISOString(),
      current_model_id: "grok-4",
      generated_title: SECRET,
    };
    for (let i = 0; i < 6; i++)
      await grokSession(cwd, `id-canary-${i}`, { summary, usage: { turns: [] } });
    const root = `${home}/.grok/sessions/${encodeURIComponent(cwd)}/id-canary-0`;
    const read = async () => {
      const result = await scanMachine({ ...options(), harnesses: [grok] });
      expect(result).toEqual(
        await scanMachine({ ...options(), harnesses: [grok], cacheDir: false }),
      );
      return result.usage;
    };
    const cold = await read();
    expect(await read()).toEqual(cold);
    const dir = options().cacheDir;
    const journal = NodePath.join(
      dir,
      (await NodeFSP.readdir(dir)).find((name) => name.endsWith(".ndjson"))!,
    );
    const before = await NodeFSP.readFile(journal, "utf8");
    expect(before).not.toContain("id-canary");
    expect(before).not.toContain(home);
    expect(before).not.toContain(SECRET);
    await write(`${root}/usage.json`, {
      turns: [{ endedAt: IN.toISOString(), inputTokens: 123, modelCalls: 1 }],
    });
    const changed = await read();
    expect(changed).not.toEqual(cold);
    const after = await NodeFSP.readFile(journal, "utf8");
    expect(after.startsWith(before)).toBe(true);
    const appended = after.slice(before.length).trimEnd().split("\n");
    expect(appended).toHaveLength(2);
    expect(JSON.parse(appended[0]!)[1].rows).toHaveLength(1);
    expect(JSON.parse(appended[1]!)[1]).toMatchObject({ rows: [], summary: expect.any(Array) });
    expect(await read()).toEqual(changed);
    expect(await NodeFSP.readFile(journal, "utf8")).toBe(after);
    await write(`${root}/summary.json`, {
      ...summary,
      info: { cwd },
      current_model_id: "grok-mini",
    });
    const renamed = await read();
    expect(renamed).not.toEqual(changed);
    await write(`${root}/signals.json`, { compactionCount: 7 });
    expect(await read()).not.toEqual(renamed);
    await NodeFSP.unlink(`${root}/signals.json`);
    expect(await read()).toEqual(renamed);
    await NodeFSP.rm(root, { recursive: true });
    const removed = await read();
    expect(removed).not.toEqual(renamed);
    await NodeFSP.appendFile(journal, "truncated");
    expect(await read()).toEqual(removed);
  });

  it("expires only pulls on a GitHub update or the earliest seven-day boundary", async () => {
    const { db, add } = await makeT3();
    const seen = Date.now() - 86_400_000;
    const pullRequests = [seen + 5000, seen].map((time, i) => ({
      host: "github.com",
      repository: "acme/app",
      number: i + 1,
      source: "created",
      url: `https://github.com/acme/app/pull/${i + 1}`,
      linkedAt: IN.toISOString(),
      title: SECRET,
      snapshot: {
        state: "open",
        syncedAt: new Date(time).toISOString(),
        title: SECRET,
        author: { login: "id-canary-author" },
      },
    }));
    add("id-canary-pull", "antigravity", IN.toISOString(), { pullRequests }, null, []);
    const file = await piSession("id-canary-pi-session", IN);
    add(
      "id-canary-pi",
      "pi-custom",
      IN.toISOString(),
      {},
      null,
      [[IN.toISOString(), piUsage(file, 1, 1)]],
      piRef(file),
    );
    db.close();
    await write(`${home}/.paseo/agents/app/id-canary.json`, {
      id: "id-canary-paseo",
      provider: "codex",
      cwd: home,
      createdAt: IN.toISOString(),
      title: SECRET,
      persistence: {
        provider: "codex",
        sessionId: "id-canary-native",
        nativeHandle: "id-canary-native",
      },
    });
    await scanCache({});
    const input = hostUsage.inputs![0]!;
    const reduce = vi.spyOn({ ...input }, "read");
    const usage = vi.spyOn({ ...hostUsage }, "facts");
    const pulls = vi.spyOn({ ...hostPulls }, "facts");
    const lineage = vi.spyOn({ ...hostLineage[0]! }, "facts");
    const read = () =>
      scanMachine({
        ...options(),
        harnesses: [],
        drivers: sessionDrivers,
        stores: [
          { ...hostUsage, inputs: [{ ...input, read: reduce }], facts: usage },
          { ...hostPulls, facts: pulls },
          { ...hostLineage[0]!, facts: lineage },
        ],
        onTallies: (_, stores) => expect(stores.threadLinks.length).toBeGreaterThan(0),
      });
    const clock = vi.spyOn(Date, "now").mockReturnValue(seen + 10000);
    try {
      const cold = await read();
      expect(cold.usage?.pulls?.length).toBeGreaterThan(0);
      expect(await read()).toEqual(cold);
      expect(pulls).toHaveBeenCalledTimes(1);
      await write(`${home}/.cache/loadsheet/github-pulls.json`, { version: 2, pulls: {} });
      await read();
      expect(pulls).toHaveBeenCalledTimes(2);
      const expiry = seen + 7 * 86_400_000;
      clock.mockReturnValue(expiry - 1000);
      await read();
      expect(pulls).toHaveBeenCalledTimes(2);
      clock.mockReturnValue(expiry + 1000);
      await read();
      expect(pulls).toHaveBeenCalledTimes(3);
      expect(usage).toHaveBeenCalledTimes(1);
      expect(reduce).toHaveBeenCalledTimes(1);
      expect(lineage).toHaveBeenCalledTimes(5);
      const dir = options().cacheDir;
      const names = await NodeFSP.readdir(dir);
      expect(names).toContain("code-key.json");
      expect(names.filter((name) => name !== "code-key.json")).toHaveLength(2);
      for (const name of names) {
        const text = await NodeFSP.readFile(NodePath.join(dir, name), "utf8");
        for (const secret of [home, SECRET, "id-canary", "threadLinks", "opener", "usage-lineage"])
          expect(text).not.toContain(secret);
      }
    } finally {
      clock.mockRestore();
    }
  });
});
