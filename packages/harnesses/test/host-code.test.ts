import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { StoreRow } from "@loadsheet/kit";
import { readStore } from "@loadsheet/kit/node";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { hostAdapters, hostStores, type HostAdapter } from "../src/host-code.ts";
import { T3_SCHEMA } from "./t3-schema.ts";

const t3Adapter = hostAdapters[0]!;
const SINCE_ISO = "2026-11-18T00:00:00.000Z";
const SINCE_MS = Date.parse(SINCE_ISO);

interface ReducedCacheRow {
  s: string;
  sub: number;
  dir: string;
  day: string;
  start?: number;
  model?: string;
  u?: number;
  c?: number;
  w?: number;
  w1h?: number;
  rw?: number;
  o?: number;
  r?: number;
  n?: number;
  hour?: number;
  a?: number;
}

const FOLDER_SQL = (expr: string) =>
  ["/", ".", "_", " "].reduce((sql, ch) => `replace(${sql}, '${ch}', '-')`, expr);

const SUBAGENT_PARENT = `(CASE WHEN coalesce(json_extract(t.payload_json, '$.lineage.relationshipToParent'), 'subagent') = 'subagent'
  THEN json_extract(t.payload_json, '$.lineage.parentThreadId') END)`;
const NATIVE_ID = `json_extract(pth.payload_json, '$.nativeThreadRef.nativeId')`;
const CLAUDE_THREAD_ID = `coalesce((SELECT json_extract(parent.payload_json, '$.nativeThreadRef.nativeId')
  FROM orchestration_v2_projection_provider_threads parent
  WHERE parent.thread_id = ${SUBAGENT_PARENT} AND parent.provider = 'claudeAgent'
    AND json_extract(parent.payload_json, '$.nativeThreadRef.nativeId') IS NOT NULL
  ORDER BY json_extract(parent.payload_json, '$.createdAt') DESC, parent.provider_thread_id DESC
  LIMIT 1), ${NATIVE_ID})`;
const USAGE = (field: string) => `json_extract(pt.payload_json, '$.turnTokenUsage.${field}')`;

// Mirrors whohosts' usageBase SQL: queries SQLite without $scanCache, emitting base rows plus
// metadata rows only when $hasCache = 1.
const USAGE_BASE_SQL = `WITH claude AS MATERIALIZED (
  SELECT ${NATIVE_ID} AS id, pth.provider_thread_id, pth.thread_id, pth.provider,
    coalesce(json_extract(pth.payload_json, '$.createdAt'), t.created_at) AS created,
    CASE WHEN t.default_provider = pth.provider
      THEN json_extract(t.payload_json, '$.modelSelection.model') END AS model,
    coalesce(json_extract(t.payload_json, '$.worktreePath'), p.workspace_root) AS cwd,
    ${SUBAGENT_PARENT} IS NOT NULL AS subagent, ${CLAUDE_THREAD_ID} AS usageThreadId,
    (SELECT count(*) FROM orchestration_v2_projection_turn_items ti
      WHERE ti.thread_id = pth.thread_id AND ti.type = 'compaction'
        AND ti.provider_thread_id = pth.provider_thread_id) AS compactions
  FROM orchestration_v2_projection_provider_threads pth
  JOIN orchestration_v2_projection_threads t ON t.thread_id = pth.thread_id
  LEFT JOIN projection_projects p ON p.project_id = t.project_id
  WHERE pth.provider = 'claudeAgent' AND ${NATIVE_ID} IS NOT NULL
    AND ${NATIVE_ID} NOT IN (SELECT value FROM json_each($native))
)
SELECT 'turn' AS kind, pth.provider AS provider,
  coalesce(pt.completed_at, pt.started_at) AS at,
  json_extract(t.payload_json, '$.modelSelection.model') AS model,
  coalesce(json_extract(t.payload_json, '$.worktreePath'), p.workspace_root) AS cwd,
  ${SUBAGENT_PARENT} IS NOT NULL AS subagent,
  ${USAGE("inputTokens")} AS input, ${USAGE("cachedInputTokens")} AS cacheRead,
  ${USAGE("cacheCreationTokens")} AS cacheWrite, ${USAGE("outputTokens")} AS output,
  ${USAGE("reasoningTokens")} AS reasoning, NULL AS compactions, NULL AS cacheWrite1h,
  NULL AS cacheRewrite, NULL AS requests, 1 AS driven,
  pt.started_at AS startedAt, pt.completed_at AS completedAt, pt.status AS status, NULL AS hour,
  NULL AS active, coalesce(${SUBAGENT_PARENT}, t.thread_id) AS threadId, NULL AS sessionId
FROM orchestration_v2_projection_threads t
CROSS JOIN orchestration_v2_projection_provider_turns pt ON pt.thread_id = t.thread_id
JOIN orchestration_v2_projection_provider_threads pth ON pth.provider_thread_id = pt.provider_thread_id
LEFT JOIN projection_projects p ON p.project_id = t.project_id
WHERE t.default_provider NOT IN ('claudeAgent', 'codex', 'grok', 'copilot', 'opencode', 'pi')
  AND pth.provider NOT IN ('claudeAgent', 'codex', 'grok', 'copilot', 'opencode', 'pi')
  AND coalesce(pt.completed_at, pt.started_at) >= $since
UNION ALL
SELECT 'thread', t.default_provider, t.created_at,
  json_extract(t.payload_json, '$.modelSelection.model'),
  coalesce(json_extract(t.payload_json, '$.worktreePath'), p.workspace_root),
  ${SUBAGENT_PARENT} IS NOT NULL,
  NULL, NULL, NULL, NULL, NULL,
  (SELECT count(*) FROM orchestration_v2_projection_turn_items ti
    WHERE ti.thread_id = t.thread_id AND ti.type = 'compaction'),
  NULL, NULL, NULL, 1, NULL, NULL, NULL, NULL, NULL, NULL, NULL
FROM orchestration_v2_projection_threads t
LEFT JOIN projection_projects p ON p.project_id = t.project_id
WHERE t.default_provider NOT IN ('claudeAgent', 'codex', 'grok', 'copilot', 'opencode', 'pi')
  AND t.created_at >= $since
UNION ALL
SELECT 'claude_turn', g.provider, coalesce(pt.completed_at, pt.started_at), g.model, g.cwd, g.subagent,
  ${USAGE("inputTokens")}, ${USAGE("cachedInputTokens")}, ${USAGE("cacheCreationTokens")},
  ${USAGE("outputTokens")}, ${USAGE("reasoningTokens")},
  NULL, NULL, NULL, NULL, 1, pt.started_at, pt.completed_at, pt.status, NULL, NULL, g.usageThreadId, g.id
FROM claude g
CROSS JOIN orchestration_v2_projection_provider_turns pt ON pt.provider_thread_id = g.provider_thread_id
WHERE coalesce(pt.completed_at, pt.started_at) >= $since
UNION ALL
SELECT 'claude_meta', g.provider, g.created, g.model, g.cwd, g.subagent,
  NULL, NULL, NULL, NULL, NULL, g.compactions, NULL, NULL, NULL, 1,
  NULL, NULL, NULL, NULL, NULL, g.usageThreadId, g.id
FROM claude g
UNION ALL
SELECT 'resumed', 'claudeAgent', NULL, NULL, min(json_extract(runtime_payload_json, '$.cwd')), NULL,
  NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 1,
  NULL, NULL, NULL, NULL, NULL, NULL, json_extract(resume_cursor_json, '$.resume')
FROM provider_session_runtime
WHERE $hasCache = 1 AND provider_name = 'claudeAgent'
  AND json_valid(resume_cursor_json) AND json_valid(runtime_payload_json)
GROUP BY json_extract(resume_cursor_json, '$.resume')
UNION ALL
SELECT 'folder', 'claudeAgent', NULL, NULL, min(root), NULL,
  NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 1,
  NULL, NULL, NULL, NULL, NULL, NULL, ${FOLDER_SQL("root")}
FROM (SELECT workspace_root AS root FROM projection_projects
  UNION SELECT json_extract(payload_json, '$.worktreePath') FROM orchestration_v2_projection_threads)
WHERE $hasCache = 1 AND root IS NOT NULL
GROUP BY ${FOLDER_SQL("root")}`;

/** In-memory equivalent of whohosts' SQLite $scanCache join for parity testing. */
const joinUsage = (
  baseRows: readonly StoreRow[],
  sinceMs: number,
  cacheRows: unknown,
): StoreRow[] => {
  const sinceDay = new Date(sinceMs).toISOString().slice(0, 10);
  const sinceIso = new Date(sinceMs).toISOString();
  const cached = Array.isArray(cacheRows) ? (cacheRows as ReducedCacheRow[]) : [];
  const mainCached = new Set<string>();
  const anyCached = new Set<string>();
  for (const row of cached) {
    anyCached.add(row.s);
    if (!row.sub) mainCached.add(row.s);
  }

  const out: StoreRow[] = [];
  const known = new Map<
    string,
    {
      cwd: string | null;
      subagent: number;
      parentNativeId: string | null;
      compactions: number;
    }
  >();
  const goneFirst = new Map<string, StoreRow>();
  const goneCompactions = new Map<string, number>();
  const resumed = new Map<string, string | null>();
  const folders = new Map<string, string | null>();

  for (const row of baseRows) {
    if (row.kind === "turn" || row.kind === "thread") {
      out.push(row);
      continue;
    }
    if (row.kind === "claude_turn") {
      const id = String(row.sessionId);
      const hasMain = mainCached.has(id);
      out.push(
        hasMain
          ? {
              ...row,
              kind: "activity",
              input: null,
              cacheRead: null,
              cacheWrite: null,
              output: null,
              reasoning: null,
            }
          : { ...row, kind: "turn" },
      );
      continue;
    }
    if (row.kind === "claude_meta") {
      const id = String(row.sessionId);
      const compactions = Number(row.compactions ?? 0);
      const cwd = typeof row.cwd === "string" ? row.cwd : null;
      const subagent = Number(row.subagent ?? 0);
      const usageThreadId = typeof row.threadId === "string" ? row.threadId : id;
      if (anyCached.has(id)) {
        const prev = known.get(id);
        const parent = usageThreadId !== id ? usageThreadId : null;
        if (!prev) {
          known.set(id, { cwd, subagent, parentNativeId: parent, compactions });
        } else {
          if (cwd !== null && (prev.cwd === null || cwd < prev.cwd)) prev.cwd = cwd;
          prev.subagent = Math.max(prev.subagent, subagent);
          if (parent !== null && (prev.parentNativeId === null || parent < prev.parentNativeId))
            prev.parentNativeId = parent;
          prev.compactions += compactions;
        }
      }
      if (!mainCached.has(id)) {
        goneCompactions.set(id, (goneCompactions.get(id) ?? 0) + compactions);
        const prev = goneFirst.get(id);
        if (!prev || String(row.at) < String(prev.at)) goneFirst.set(id, row);
      }
      continue;
    }
    if (row.kind === "resumed" && typeof row.sessionId === "string") {
      resumed.set(row.sessionId, typeof row.cwd === "string" ? row.cwd : null);
      continue;
    }
    if (row.kind === "folder" && typeof row.sessionId === "string") {
      folders.set(row.sessionId, typeof row.cwd === "string" ? row.cwd : null);
    }
  }

  for (const [id, first] of goneFirst) {
    if (typeof first.at === "string" && first.at >= sinceIso) {
      out.push({
        ...first,
        kind: "thread",
        compactions: goneCompactions.get(id) ?? 0,
        threadId: null,
      });
    }
  }

  for (const x of cached) {
    if (x.day < sinceDay) continue;
    const k = known.get(x.s);
    const hasResumed = resumed.has(x.s);
    const driven = k !== undefined || hasResumed ? 1 : 0;
    const cwd = k?.cwd ?? resumed.get(x.s) ?? folders.get(x.dir) ?? null;
    const subagent = x.sub || k?.subagent ? 1 : 0;
    const kind = x.start ? "thread" : x.hour !== undefined ? "hour" : "cached";
    out.push({
      kind,
      provider: "claudeAgent",
      at: x.day,
      model: x.model ?? null,
      cwd,
      subagent,
      input: x.u ?? null,
      cacheRead: x.c ?? null,
      cacheWrite: x.w ?? null,
      output: x.o ?? null,
      reasoning: x.r ?? null,
      compactions: x.start && !x.sub ? (k?.compactions ?? null) : null,
      cacheWrite1h: x.w1h ?? null,
      cacheRewrite: x.rw ?? null,
      requests: x.n ?? null,
      driven,
      startedAt: null,
      completedAt: null,
      status: null,
      hour: x.hour ?? null,
      active: x.a ?? null,
      threadId: k?.parentNativeId ?? x.s,
    });
  }
  return out;
};

const joinedAdapter = (): HostAdapter => ({
  ...t3Adapter,
  sessions: {
    ...t3Adapter.sessions,
    queries: {
      ...t3Adapter.sessions.queries,
      usageBase: USAGE_BASE_SQL,
    },
    joinUsage,
  } as HostAdapter["sessions"],
});

const usageJson = (input: number, cached: number, output: number, reasoning = 0, creation = 0) =>
  JSON.stringify({
    turnTokenUsage: {
      inputTokens: input,
      cachedInputTokens: cached,
      cacheCreationTokens: creation,
      outputTokens: output,
      reasoningTokens: reasoning,
    },
  });

const requestRow = (
  iso: string,
  [uncached, cached, creation, output]: number[],
  key: string | null,
  { hour = 0, calls = 1 } = {},
) => [
  Date.parse(iso),
  0,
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

const sortFacts = (facts: readonly object[]) =>
  [...facts].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

describe("hostStores usageBase + joinUsage fast path", () => {
  let home: string;

  beforeEach(async () => {
    home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "loadsheet-host-code-"));
  });

  afterEach(async () => {
    await NodeFSP.rm(home, { recursive: true, force: true });
  });

  const seedDb = async () => {
    const dbPath = NodePath.join(home, ".t3", "userdata", "statev2.sqlite");
    await NodeFSP.mkdir(NodePath.dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA synchronous = OFF");
    db.exec(T3_SCHEMA);
    db.prepare("INSERT INTO projection_projects VALUES (?,?,?)").run(
      "p1",
      "App",
      `${home}/code/app`,
    );

    const thread = db.prepare(
      "INSERT INTO orchestration_v2_projection_threads (thread_id,project_id,default_provider,created_at,payload_json) VALUES (?,?,?,?,?)",
    );
    const pt = db.prepare(
      "INSERT INTO orchestration_v2_projection_provider_threads VALUES (?,?,?,?)",
    );
    const turn = db.prepare(
      "INSERT INTO orchestration_v2_projection_provider_turns (provider_turn_id,thread_id,provider_thread_id,started_at,completed_at,status,payload_json) VALUES (?,?,?,?,?,?,?)",
    );
    const item = db.prepare(
      "INSERT INTO orchestration_v2_projection_turn_items (item_id,thread_id,provider_thread_id,type,payload_json) VALUES (?,?,?,?,?)",
    );

    // Non-native provider thread + turn + compaction
    thread.run(
      "t-anti",
      "p1",
      "antigravity",
      "2026-11-20T10:00:00.000Z",
      JSON.stringify({ modelSelection: { model: "gemini-x" } }),
    );
    pt.run("pt-anti", "t-anti", "antigravity", "{}");
    turn.run(
      "turn-1",
      "t-anti",
      "pt-anti",
      "2026-11-20T10:59:00.000Z",
      "2026-11-20T11:00:00.000Z",
      "completed",
      usageJson(1000, 600, 100, 40, 50),
    );
    item.run("i-1", "t-anti", "pt-anti", "compaction", "{}");

    // Claude thread backfilled by scan cache (turns become activity-only)
    thread.run(
      "t-cached",
      "p1",
      "claudeAgent",
      "2026-11-20T08:00:00.000Z",
      JSON.stringify({ modelSelection: { model: "claude-x" } }),
    );
    pt.run(
      "pt-cached",
      "t-cached",
      "claudeAgent",
      JSON.stringify({
        nativeThreadRef: { driver: "claudeAgent", nativeId: "sess-cached" },
        createdAt: "2026-11-20T08:00:00.000Z",
      }),
    );
    turn.run(
      "turn-2",
      "t-cached",
      "pt-cached",
      "2026-11-21T09:00:00.000Z",
      "2026-11-21T09:02:00.000Z",
      "completed",
      usageJson(9000, 0, 900),
    );
    item.run("i-2", "t-cached", "pt-cached", "compaction", "{}");

    // Claude thread backfilled by T3 turns (not in scan cache)
    thread.run(
      "t-turns",
      "p1",
      "claudeAgent",
      "2026-11-21T08:00:00.000Z",
      JSON.stringify({ modelSelection: { model: "claude-x" } }),
    );
    pt.run(
      "pt-turns",
      "t-turns",
      "claudeAgent",
      JSON.stringify({
        nativeThreadRef: { driver: "claudeAgent", nativeId: "sess-turns-only" },
        createdAt: "2026-11-21T08:00:00.000Z",
      }),
    );
    turn.run(
      "turn-3",
      "t-turns",
      "pt-turns",
      "2026-11-21T10:00:00.000Z",
      "2026-11-21T10:01:00.000Z",
      "interrupted",
      usageJson(400, 200, 30),
    );

    // Claude thread present in native list (must be skipped)
    thread.run(
      "t-native",
      "p1",
      "claudeAgent",
      "2026-11-21T08:00:00.000Z",
      JSON.stringify({ modelSelection: { model: "claude-x" } }),
    );
    pt.run(
      "pt-native",
      "t-native",
      "claudeAgent",
      JSON.stringify({
        nativeThreadRef: { driver: "claudeAgent", nativeId: "sess-native" },
        createdAt: "2026-11-21T08:00:00.000Z",
      }),
    );
    turn.run(
      "turn-4",
      "t-native",
      "pt-native",
      "2026-11-21T11:00:00.000Z",
      "2026-11-21T11:01:00.000Z",
      "completed",
      usageJson(7000, 0, 700),
    );

    // Resumed session cwd lookup
    db.prepare("INSERT INTO provider_session_runtime VALUES (?,?,?,?)").run(
      "rt-1",
      "claudeAgent",
      JSON.stringify({ resume: "sess-resumed" }),
      JSON.stringify({ cwd: `${home}/code/other` }),
    );
    db.close();
  };

  const writeScanCache = async (content: string | object) => {
    const cachePath = NodePath.join(home, ".t3", "userdata", "usage-scan-cache-v17.json");
    await NodeFSP.mkdir(NodePath.dirname(cachePath), { recursive: true });
    await NodeFSP.writeFile(
      cachePath,
      typeof content === "string" ? content : JSON.stringify(content),
    );
  };

  it("feature-detects usageBase + joinUsage and omits stream on the fast path", () => {
    const fallback = hostStores(t3Adapter).usage;
    expect(fallback.stream).toBe(true);
    expect(fallback.join).toBeUndefined();
    expect(fallback.query).toBe(t3Adapter.sessions.queries.usage);

    const fast = hostStores(joinedAdapter()).usage;
    expect(fast.stream).toBeUndefined();
    expect(typeof fast.join).toBe("function");
    expect(fast.query).toBe(USAGE_BASE_SQL);
  });

  it("produces identical facts on fallback and usageBase + joinUsage fast path with a scan cache", async () => {
    await seedDb();
    const folder = `${home}/code/app`.replace(/[^a-zA-Z0-9]/gu, "-");
    const appDir = `${home}/.claude/projects/${folder}`;
    await writeScanCache({
      version: 17,
      models: ["claude-x"],
      sessions: ["s0"],
      files: {
        [`${appDir}/sess-cached.jsonl`]: {
          s: 1,
          m: 1,
          p: "claude",
          r: [
            requestRow("2026-11-21T09:00:00.000Z", [10, 600, 50, 100], "k1", { hour: 20 }),
            requestRow("2026-11-21T09:10:00.000Z", [5, 700, 30, 40], "k2"),
          ],
          t: [],
        },
        [`${appDir}/sess-cached/subagents/agent-a1.jsonl`]: {
          s: 1,
          m: 1,
          p: "claude",
          r: [requestRow("2026-11-21T09:05:00.000Z", [3, 100, 10, 20], "k3", { calls: 2 })],
          t: [],
        },
        [`${home}/.claude/projects/-elsewhere/sess-resumed.jsonl`]: {
          s: 1,
          m: 1,
          p: "claude",
          r: [requestRow("2026-11-22T08:01:00.000Z", [12, 0, 0, 8], "k4")],
          t: [],
        },
        [`${appDir}/sess-folder-only.jsonl`]: {
          s: 1,
          m: 1,
          p: "claude",
          r: [requestRow("2026-11-22T10:00:00.000Z", [4, 2, 3, 5], "k5")],
          t: [],
        },
        [`${appDir}/sess-native.jsonl`]: {
          s: 1,
          m: 1,
          p: "claude",
          r: [requestRow("2026-11-22T12:00:00.000Z", [99, 99, 0, 99], "k6")],
          t: [],
        },
      },
    });

    const place = { home, env: {} };
    const native = ["sess-native"];
    const fallbackRes = await readStore(hostStores(t3Adapter).usage, place, SINCE_MS, native);
    const fastRes = await readStore(hostStores(joinedAdapter()).usage, place, SINCE_MS, native);

    expect(fallbackRes).toBeDefined();
    expect(fastRes).toBeDefined();
    expect("facts" in fallbackRes! && fallbackRes.facts.length).toBeGreaterThan(10);
    expect("unread" in fallbackRes! ? fallbackRes.unread : undefined).toBeUndefined();
    expect("unread" in fastRes! ? fastRes.unread : undefined).toBeUndefined();
    expect(sortFacts("facts" in fastRes! ? fastRes.facts : [])).toStrictEqual(
      sortFacts("facts" in fallbackRes! ? fallbackRes.facts : []),
    );
  });

  it("matches fallback parity when the scan cache is missing or corrupt", async () => {
    await seedDb();
    const place = { home, env: {} };
    const native = ["sess-native"];

    const fallbackMissing = await readStore(hostStores(t3Adapter).usage, place, SINCE_MS, native);
    const fastMissing = await readStore(hostStores(joinedAdapter()).usage, place, SINCE_MS, native);
    expect(sortFacts("facts" in fastMissing! ? fastMissing.facts : [])).toStrictEqual(
      sortFacts("facts" in fallbackMissing! ? fallbackMissing.facts : []),
    );

    await writeScanCache('{"files":{');
    const fallbackBroken = await readStore(hostStores(t3Adapter).usage, place, SINCE_MS, native);
    const fastBroken = await readStore(hostStores(joinedAdapter()).usage, place, SINCE_MS, native);
    expect(fastBroken && "unread" in fastBroken && fastBroken.unread).toBe(true);
    expect(fallbackBroken && "unread" in fallbackBroken && fallbackBroken.unread).toBe(true);
    expect(sortFacts("facts" in fastBroken! ? fastBroken.facts : [])).toStrictEqual(
      sortFacts("facts" in fallbackBroken! ? fallbackBroken.facts : []),
    );
  });
});
