// The host's database (`adapter.paths(home).stateDb`): the threads of the agents it drives, for the
// agents loadsheet has no reader of its own for, such as Antigravity, and for Claude Code sessions
// whose transcripts are gone. Codex, Grok, Copilot CLI, OpenCode and Pi keep their own sessions,
// which their adapters read. The host's records of Pi sessions attribute its transcripts and
// backfill missing files; the other providers' copies are left out rather than counted twice.
//
// Claude Code deletes old transcripts, and the host keeps two copies of what they held: a usage
// cache (`adapter.sessions.usageCache`, bound as `$scanCache`) with every request of each
// transcript file it read, subagents' included, and its database, with each turn's sum for the
// sessions it drove, main conversations only. For tokens and requests, each file counts from the
// first source that has it: itself when its id is in `$native`, else the cache, else the host's
// turns for a main conversation. The queries, which name the columns, come from whohosts.
import {
  threadTitle,
  type DrivenSession,
  type Place,
  type SqliteSessionDriver,
  activeGap,
  type SqliteStore,
  type StoreFact,
  type StoreRow,
  type UsageTokensFact,
  type UsageTurnFact,
} from "@loadsheet/kit";
import type { Host } from "whohosts";
import { adapters, type Adapter, type HostSessions } from "whohosts/adapters";
import { claudeCacheFile } from "./claude-code-names.ts";
import { trimSlash } from "whohosts/paths";
import { piSessionId, piSessionStarted } from "./pi-transcripts.ts";
import {
  count,
  harnessOf as providerHarness,
  instantOf,
  modelName,
  noTokens,
  projectOfCwd,
  threadHashes,
  tokensOf,
} from "./store-facts.ts";

/** An adapter that says what its host holds about the sessions of the agents it drives. */
export type HostAdapter = Adapter & { readonly sessions: HostSessions };

export const hostAdapters: readonly HostAdapter[] = adapters.filter(
  (adapter): adapter is HostAdapter => adapter.sessions !== undefined,
);

/** The stores and readers of one host's database. */
export interface HostStores {
  readonly usage: SqliteStore & { readonly harness: string };
  readonly pi: SqliteSessionDriver;
  readonly lineage: SqliteStore & { readonly harness: string };
  readonly titles: SqliteStore & { readonly harness: string };
  readonly harnessOf: (provider: unknown) => string | undefined;
  readonly host: Host;
  readonly sessions: HostSessions;
  readonly statePath: (place: Place) => string;
  readonly stateName: string;
}

/** The host's session stores, read from its database for one adapter. */
export const hostStores = (adapter: HostAdapter): HostStores => {
  const { host, sessions } = adapter;
  const stateDb = adapter.paths("/").stateDb ?? "";
  const stateName = stateDb.slice(stateDb.lastIndexOf("/") + 1);
  const statePath = (place: Place): string => adapter.paths(trimSlash(place.home)).stateDb ?? "";
  const cache = sessions.usageCache;
  const harnessOf = (provider: unknown): string | undefined =>
    providerHarness(provider, sessions.providers);

  // Fill optional fields only when present, without copying the fact for each one.
  type HostFact<T> = { -readonly [K in keyof T]: T[K] } & { harness: string };

  const usageWriter = (place: Place) => {
    const hash = threadHashes();
    const providers = new Map<string, string>();
    return (row: StoreRow, out: StoreFact[]) => {
      const provider = row.provider;
      if (typeof provider !== "string") return;
      let harness = providers.get(provider);
      if (!harness) {
        harness = harnessOf(provider);
        if (!harness) return;
        providers.set(provider, harness);
      }
      const at = instantOf(row.at);
      if (!at) return;
      const { day } = at;
      const thread = count(row.subagent) ? "subagent" : "main";
      if (row.kind === "hour") {
        const hour = row.hour;
        if (typeof hour !== "number" || !Number.isInteger(hour) || hour < 0 || hour > 23) return;
        out.push({ type: "usage-hour", harness, day, hour, thread, requests: count(row.requests) });
        return;
      }
      const via = count(row.driven) ? host.id : "unknown";
      const project = projectOfCwd(row.cwd, place);
      if (row.kind === "thread") {
        out.push({ type: "usage-session", harness, day, via, project, thread });
        const compactions = count(row.compactions);
        for (let index = 0; index < compactions; index += 1) {
          out.push({
            type: "compaction",
            harness,
            day,
            via,
            project,
            thread,
            manual: false,
            first: index === 0,
          });
        }
        return;
      }
      const cached = row.kind === "cached";
      if (!cached) {
        const started = instantOf(row.startedAt);
        const ended = row.completedAt === row.at ? at : instantOf(row.completedAt);
        const turn: HostFact<UsageTurnFact> = {
          type: "usage-turn",
          harness,
          day: started?.day ?? day,
          via,
          project,
          thread,
          turns: 1,
        };
        if (row.status === "interrupted") turn.interrupted = 1;
        if (started && ended && ended.ms >= started.ms) {
          turn.timed = 1;
          turn.durationMs = Math.round(ended.ms - started.ms);
        }
        out.push(turn);
        if (started) {
          out.push({
            type: "usage-hour",
            harness,
            day: started.day,
            hour: started.hour,
            thread,
            turns: 1,
          });
        }
        // A failed turn can have timing but no provider usage.
        if (row.kind === "activity" || (row.input === null && row.output === null)) return;
      }

      const input = count(row.input);
      const output = count(row.output);
      const reasoning = count(row.reasoning);
      const cacheRead = count(row.cacheRead);
      const cacheWrite = count(row.cacheWrite);
      const requests = cached ? count(row.requests) : 1;
      // The cache already excludes reads and writes from input, and splits writes by lifetime.
      const cacheWrite1h = cached ? Math.min(count(row.cacheWrite1h), cacheWrite) : 0;
      const cacheWrite5m = cached ? cacheWrite - cacheWrite1h : 0;
      const tokens = cached
        ? {
            input,
            output,
            reasoning: Math.min(reasoning, output),
            cacheRead,
            cacheWrite,
            cacheWrite5m,
            cacheWrite1h,
            cacheRewrite: Math.min(count(row.cacheRewrite), cacheWrite5m),
          }
        : tokensOf({ input, output, reasoning, cacheRead, cacheWrite });
      if ((!cached || !requests) && noTokens(tokens)) return;
      const fact: HostFact<UsageTokensFact> = {
        type: "usage-tokens",
        harness,
        day,
        via,
        project,
        thread,
        model: modelName(row.model),
        requests,
        input: tokens.input,
        output: tokens.output,
        reasoning: tokens.reasoning,
        cacheRead,
        cacheWrite,
        cacheWrite5m,
        cacheWrite1h,
        cacheRewrite: tokens.cacheRewrite,
      };
      const activeSeconds = cached ? count(row.active) : 0;
      if (activeSeconds) fact.activeSeconds = activeSeconds;
      if (typeof row.threadId === "string" && row.threadId) fact.threadId = hash(row.threadId);
      out.push(fact);
      if (!cached)
        out.push({ type: "usage-hour", harness, day, hour: at.hour, thread, requests: 1 });
    };
  };

  const usageFacts = (rows: readonly StoreRow[], place: Place) => {
    const write = usageWriter(place);
    const out: StoreFact[] = [];
    for (const row of rows) write(row, out);
    return out;
  };

  /**
   * the host's database, read for the usage of the agents loadsheet has no reader for, and of the
   * Claude Code sessions whose transcripts are gone.
   */
  const usage: SqliteStore & { readonly harness: string } = {
    kind: "sqlite",
    harness: host.id,
    name: stateName,
    native: "claude-code",
    supplies: ["claude-code"],
    path: statePath,
    inputs: cache
      ? [
          {
            param: "$scanCache",
            path: (place) => cache.locate(adapter.paths(trimSlash(place.home)).home),
            open: cache.open,
            read: (document, native) =>
              cache.reduce(document, {
                agent: "claude-code",
                file: claudeCacheFile,
                native,
                rewrites: true,
                hours: true,
                gap: activeGap,
              }),
            fallback: (value, place, sinceMs) =>
              usageFacts(cache.standalone(value, sinceMs, "claude-code"), place),
          },
        ]
      : [],
    query: sessions.queries.usage,
    since: "iso",
    facts: usageFacts,
  };

  /** Attribute native Pi sessions and keep the host's usage when their transcripts are unavailable. */
  const pi: SqliteSessionDriver = {
    kind: "sqlite",
    name: stateName,
    harness: host.id,
    path: statePath,
    query: sessions.queries.piSessions,
    readRows(rows, place) {
      const write = usageWriter(place);
      const sessions = new Map<string, DrivenSession & { facts: StoreFact[] }>();
      const counted = new Set<string>();
      for (const row of rows) {
        if (typeof row.app !== "string") continue;
        const id = typeof row.file === "string" ? piSessionId(row.file) : undefined;
        const key = id
          ? `native:${id}`
          : typeof row.providerThread === "string"
            ? `provider:${row.providerThread}`
            : `app:${row.app}`;
        let session = sessions.get(key);
        if (!session) {
          session = {
            harness: "pi",
            ids: id ? [id] : [],
            via: host.id,
            fallback: "missing-transcript",
            facts: [],
          };
          sessions.set(key, session);
        }
        const at =
          row.kind === "thread" && typeof row.file === "string"
            ? (piSessionStarted(row.file) ?? row.at)
            : row.at;
        if (row.kind === "thread") {
          const start = instantOf(at);
          const since = instantOf(row.since);
          if (!start || (since && start.ms < since.ms)) continue;
          if (counted.has(key)) continue;
          counted.add(key);
        }
        write(
          { ...row, at: at ?? null, provider: "pi", driven: 1, threadId: id ?? row.app },
          session.facts,
        );
      }
      return [...sessions.values()];
    },
  };

  /**
   * Which the host thread each session belongs to and which thread opened it, as hashes, with the
   * thread's title: what `loadsheet usage thread` rolls a thread's delegates up by. It names threads only.
   */
  const lineage: SqliteStore & { readonly harness: string } = {
    kind: "sqlite",
    harness: host.id,
    name: `${stateName}-lineage`,
    titles: true,
    path: statePath,
    query: sessions.queries.lineage,
    since: "none",
    facts: (rows) => {
      const hash = threadHashes();
      // The last row of a session wins.
      const sessions = new Map<string, StoreFact>();
      for (const row of rows) {
        const harness = harnessOf(row.provider);
        const native = typeof row.id === "string" ? row.id : undefined;
        const id = native && harness === "pi" ? piSessionId(native) : native;
        const thread = typeof row.thread === "string" ? row.thread : undefined;
        if (!harness || !id || !thread) continue;
        const opener =
          typeof row.opener === "string" && row.opener !== thread ? row.opener : undefined;
        // A lineage older than the relationship names only the parent, which was a subagent's.
        const relation = row.relation ?? "subagent";
        const title = threadTitle(row.title);
        sessions.set(`${harness} ${id}`, {
          type: "usage-lineage",
          harness,
          threadId: hash(id),
          thread: hash(thread),
          ...(title ? { title } : {}),
          ...(opener
            ? {
                opener: hash(opener),
                relation: relation === "subagent" || relation === "fork" ? relation : "other",
              }
            : {}),
        });
      }
      return [...sessions.values()];
    },
  };

  /** the host's thread titles, for the threads loadsheet counts from any source. */
  const titles: SqliteStore & { readonly harness: string } = {
    kind: "sqlite",
    harness: host.id,
    name: `${stateName}-titles`,
    titles: true,
    path: statePath,
    query: sessions.queries.titles,
    since: "none",
    facts: (rows) => {
      const hash = threadHashes();
      return rows.flatMap((row): StoreFact[] => {
        const harness = harnessOf(row.provider);
        const title = threadTitle(row.title);
        const id =
          typeof row.id !== "string" ? undefined : harness === "pi" ? piSessionId(row.id) : row.id;
        return harness && title && id
          ? [{ type: "usage-title", harness, threadId: hash(id), title }]
          : [];
      });
    },
  };

  return { usage, pi, lineage, titles, harnessOf, host, sessions, statePath, stateName };
};
