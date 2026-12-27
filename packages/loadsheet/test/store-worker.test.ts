import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  claudeCode,
  codex,
  githubPullsPath,
  hostLineage,
  hostPullStores,
  hostTitles,
  sessionDrivers,
  sessionStores,
} from "@loadsheet/harnesses";
import { scanMachine, type ScanMachineOptions } from "@loadsheet/kit/node";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { T3_SCHEMA } from "../../harnesses/test/t3-schema.ts";
import { SCAN_WORKER } from "../src/common.ts";

let home: string;
let database: string;
const at = "2026-11-22T10:00:00.000Z";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "loadsheet-store-worker-"));
  database = join(home, ".t3", "userdata", "statev2.sqlite");
  mkdirSync(dirname(database), { recursive: true });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const scan = (options: Partial<ScanMachineOptions>) =>
  scanMachine({
    harnesses: [],
    stores: sessionStores,
    days: 90,
    now: new Date(at),
    tool: "test",
    place: { home, env: {} },
    cacheDir: false,
    ...options,
  });

const writeThreads = () => {
  const db = new DatabaseSync(database);
  db.exec(T3_SCHEMA);
  const pull = {
    host: "github.com",
    repository: "acme/app",
    number: 42,
    source: "agent",
    linkedAt: at,
    snapshot: { state: "open", syncedAt: at },
  };
  for (const provider of ["antigravity", "claudeAgent"]) {
    const payload = provider === "antigravity" ? { pullRequests: [pull] } : {};
    const thread = { nativeThreadRef: { driver: provider, nativeId: provider }, createdAt: at };
    const turn = { turnTokenUsage: { inputTokens: 10, outputTokens: 2 } };
    db.prepare(
      "INSERT INTO orchestration_v2_projection_threads VALUES (?, NULL, ?, ?, ?, 'Work', ?)",
    ).run(provider, provider, at, JSON.stringify(payload), at);
    db.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)").run(
      provider,
      provider,
      provider,
      JSON.stringify(thread),
    );
    db.prepare(
      "INSERT INTO orchestration_v2_projection_provider_turns VALUES (?, ?, ?, ?, ?, 'completed', ?, NULL)",
    ).run(provider, provider, provider, at, at, JSON.stringify(turn));
  }
  db.close();
  const cache = githubPullsPath({ home, env: {} });
  mkdirSync(dirname(cache), { recursive: true });
  const github = { state: "open", createdAt: at, checkedAt: at, commits: 3, after: 1 };
  writeFileSync(cache, JSON.stringify({ version: 2, pulls: { "acme/app#42": github } }));
};

it("counts usage and backfill once alongside pulls from the same T3 database", async () => {
  writeThreads();
  const full = await scan({ storeWorker: SCAN_WORKER });
  expect(full.usage?.pulls).toMatchObject([
    { project: "acme/app", commits: 3, commitsAfterOpen: 1 },
  ]);
  expect(full.usage?.tokens).toMatchObject([{ harness: "antigravity", requests: 1 }]);
  expect(full).toEqual(await scan({}));

  const harnesses = [claudeCode];
  const backfilled = await scan({ harnesses, storeWorker: SCAN_WORKER });
  expect(backfilled.coverage.find((row) => row.harness === "claude-code")?.backfill).toMatchObject([
    { sessions: 1 },
  ]);
  expect(backfilled).toEqual(await scan({ harnesses }));
});

it("counts Pi and Paseo driver sessions exactly as an inline scan does", async () => {
  writeThreads();
  const db = new DatabaseSync(database);
  const nativeId = `${home}/2026-11-22T10-00-00-000Z_pi-session.jsonl`;
  const thread = { nativeThreadRef: { driver: "pi", nativeId }, createdAt: at };
  db.prepare(
    "INSERT INTO orchestration_v2_projection_threads VALUES ('app', NULL, 'pi', ?, '{}', 'Work', ?)",
  ).run(at, at);
  db.prepare(
    "INSERT INTO orchestration_v2_projection_provider_threads VALUES ('provider', 'app', 'pi', ?)",
  ).run(JSON.stringify(thread));
  db.close();
  const agents = join(home, ".paseo", "agents", "work");
  mkdirSync(agents, { recursive: true });
  writeFileSync(
    join(agents, "agent.json"),
    JSON.stringify({
      provider: "codex",
      createdAt: at,
      cwd: home,
      persistence: { sessionId: "native" },
    }),
  );
  const options = { drivers: sessionDrivers, stores: [] };
  const inline = await scan(options);
  expect(inline.usage?.sessions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ harness: "pi", via: "t3-code", sessions: 1 }),
      expect.objectContaining({ harness: "codex", via: "paseo", sessions: 1 }),
    ]),
  );
  expect(await scan({ ...options, storeWorker: SCAN_WORKER })).toStrictEqual(inline);
});

it("reads linked pulls without usage for queries", async () => {
  writeThreads();
  const stores = [...hostTitles, ...hostPullStores, ...hostLineage];
  const query = await scan({
    stores,
    storeWorker: SCAN_WORKER,
    onTallies: (_, { pulls }) => expect(pulls).toMatchObject([{ project: "acme/app" }]),
  });
  expect(query.usage?.pulls).toMatchObject([{ project: "acme/app", commits: 3 }]);
  expect(query.usage?.tokens).toEqual([]);
  expect(query).toEqual(await scan({ stores }));
});

it("keeps Codex titles and skips usage backfill on the store worker", async () => {
  mkdirSync(join(home, ".codex"));
  const db = new DatabaseSync(join(home, ".codex", "state_5.sqlite"));
  db.exec(`CREATE TABLE threads (id TEXT, name TEXT, created_at INTEGER, created_at_ms INTEGER,
    updated_at INTEGER, updated_at_ms INTEGER, originator TEXT, source TEXT,
    thread_source TEXT, git_origin_url TEXT, cwd TEXT);
    INSERT INTO threads (id, name, created_at) VALUES ('one', 'First', 1700000000)`);
  db.close();
  const cacheDir = join(home, "cache");
  const options = {
    harnesses: [codex],
    days: 30,
    tool: "test",
    place: { home, env: {} },
    cacheDir,
    storeWorker: SCAN_WORKER,
  };
  const query = await scanMachine({
    ...options,
    talliesOnly: { items: false, transcripts: true, titles: true },
  });
  const cached = () => readdirSync(cacheDir).filter((file) => file.endsWith(".store"));
  expect(query.stores.titles).toMatchObject([{ harness: "codex", title: "First" }]);
  expect(cached()).toHaveLength(1);
  await scanMachine({
    ...options,
    onTallies: (_, all) => expect(all).toStrictEqual(query.stores),
  });
  expect(cached()).toHaveLength(2);
});

it("reports the database name when the worker cannot read pulls", async () => {
  writeFileSync(database, "not a database");
  const result = await scan({ stores: hostPullStores, storeWorker: SCAN_WORKER });
  expect(result.coverage).toMatchObject([{ harness: "t3-code", unread: ["statev2.sqlite"] }]);
});
