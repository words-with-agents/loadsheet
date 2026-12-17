# @loadsheet/harnesses

Adapters for Claude Code, Codex and other agent files and transcripts. Installed by [loadsheet](https://github.com/words-with-agents/loadsheet). MIT licensed.

## Offline workflow analysis

`analyzeWorkflow` and `summarizeWorkflows` from `@loadsheet/harnesses/workflows` aggregate ordered steps offline without an account or service. Two trusted `docs.open` calls in one `gateway` run show failure and recovery.

```js [example.mjs]
import { createHmac, randomBytes } from "node:crypto";
import { analyzeWorkflow, summarizeWorkflows } from "@loadsheet/harnesses/workflows";

const key = randomBytes(32);
const run = analyzeWorkflow({
  source: "gateway",
  at: Date.now(),
  runId: "thread-7/turn-2",
  hash: (text) => createHmac("sha256", key).update(text).digest("hex"),
  trusted: (server, tool) => server === "docs" && tool === "open",
  prompt: "Open the project notes.",
  steps: [
    { server: "docs", tool: "open", status: "failure" },
    { server: "docs", tool: "open", status: "success" },
  ],
});
console.log(summarizeWorkflows([run]));
```

```sh
node example.mjs
```

```text [Output]
[
  {
    source: 'gateway',
    intent: 'read',
    actor: 'user',
    server: 'docs',
    tool: 'open',
    runs: 1,
    attempts: 2,
    failures: 1,
    failedRuns: 1,
    recoveredRuns: 1,
    unknown: 0,
    skipped: 0,
    repeatedRuns: 1,
    confirmed: 0,
    pending: 0,
    unattributed: 0,
    emptySearches: 0,
    toolErrors: 1,
    transportErrors: 0,
    durationMs: 0
  }
]
```

Stored workflows need a stable per-workspace keyed hash (like HMAC-SHA256) and catalog checks for server and tool. Without a reliable `runId`, supply a unique `eventId`. Events without a run ID are unattributed and cannot establish recovery. Recovery means later same-run tool success, not task completion.

Pass a turn's parsed Claude Code or Codex records to `sessionSteps(records, servers?)`. Configured MCP servers disambiguate flat Codex `__` names when structured data is missing. Call `t3Steps(payload, status)` in order per T3 Code dynamic tool payload and projection status. Keep direct `t3`, batch `executor` and historical `invoke` runs separate.

Intermediate steps stay private until `analyzeWorkflow` checks unverified names against the catalog. An optional human prompt drives conservative English or Spanish intent detection, or pass `intent` and `actor` directly.

Batches yield each observed inner call. For a successful Drop publish, an upload URL or pending image marks pending delivery. Confirmation accepts explicit delivery status or a nonempty `id` and positive safe-integer `version`, without matching a prior upload. Invocations without outcome evidence stay `unknown`. Gateway `everyplace.search` and `everyplace.describe` count as attempts only on explicit failure, and empty searches tally separately. Group runs by `day` before `summarizeWorkflows` for daily totals. The last snapshot per run key wins. Each run can contribute once to several tool groups.
