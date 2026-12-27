// OpenCode's sessions: the `session` table of `opencode.db`, in `OPENCODE_DATA_DIR`, else
// `$XDG_DATA_HOME/opencode`, else `~/.local/share/opencode`. Each row sums one session's tokens,
// so they are counted as ccusage counts OpenCode's: on the day the session was created, under the
// model it last ran. `tokens_input` holds no cached tokens, and `tokens_reasoning` is apart from
// `tokens_output`, so a Fact's output is the two summed. A session with a `parent_id` is a
// subagent's, and `time_compacting` says it compacted at least once. A session a driver such as
// Paseo started, or a subagent of one, takes the driver's via from `$driven`; any other is `cli`.
import type { Place, StoreFact } from "@loadsheet/kit";
import { envDir, trimSlash } from "./inventory.ts";
import {
  type StreamingStore,
  count,
  modelName,
  noTokens,
  projectOfCwd,
  utcDay,
} from "./store-facts.ts";

/** OpenCode's data folder, which holds `opencode.db`. */
const dataDir = (place: Place) =>
  envDir(place, "OPENCODE_DATA_DIR") ??
  `${envDir(place, "XDG_DATA_HOME") ?? `${trimSlash(place.home)}/.local/share`}/opencode`;

// `model` is JSON, `{"id","providerID",...}`, in current versions and a plain name in older ones.
const QUERY = `WITH RECURSIVE driven(id, via) AS (
  SELECT json_extract(value, '$.id'), json_extract(value, '$.via') FROM json_each($driven)
  UNION
  SELECT child.id, driven.via FROM driven JOIN session child ON child.parent_id = driven.id
), attribution AS (
  SELECT id, min(via) AS via FROM driven GROUP BY id
)
SELECT time_created AS at,
  CASE WHEN json_valid(model) THEN json_extract(model, '$.id') ELSE model END AS model,
  directory AS cwd,
  coalesce(attribution.via, 'cli') AS via,
  parent_id IS NOT NULL AS subagent,
  time_compacting IS NOT NULL AS compacted,
  tokens_input AS input, tokens_output AS output, tokens_reasoning AS reasoning,
  tokens_cache_read AS cacheRead, tokens_cache_write AS cacheWrite
FROM session LEFT JOIN attribution ON session.id = attribution.id WHERE time_created >= $since`;

/** OpenCode's database, read for usage. */
export const opencodeDb: StreamingStore = {
  kind: "sqlite",
  name: "opencode.db",
  path: (place) => `${dataDir(place)}/opencode.db`,
  query: QUERY,
  since: "ms",
  driven: "opencode",
  stream: true,
  facts(rows, place) {
    const facts: StoreFact[] = [];
    for (const row of rows) {
      const day = utcDay(row.at);
      if (!day) continue;
      const base = {
        day,
        via: typeof row.via === "string" && row.via ? row.via : "cli",
        project: projectOfCwd(row.cwd, place),
        thread: count(row.subagent) ? "subagent" : "main",
      } as const;
      facts.push({ type: "usage-session", ...base });
      if (count(row.compacted))
        facts.push({ type: "compaction", ...base, manual: false, first: true });
      const reasoning = count(row.reasoning);
      const tokens = {
        input: count(row.input),
        output: count(row.output) + reasoning,
        reasoning,
        cacheRead: count(row.cacheRead),
        cacheWrite: count(row.cacheWrite),
        cacheWrite5m: 0,
        cacheWrite1h: 0,
        cacheRewrite: 0,
      };
      // One row sums the session's requests, which OpenCode does not count: it counts as one.
      if (!noTokens(tokens)) {
        facts.push({
          type: "usage-tokens",
          ...base,
          model: modelName(row.model),
          requests: 1,
          ...tokens,
        });
      }
    }
    return facts;
  },
};
