# @loadsheet/harnesses

The adapters that read each coding agent's files and transcripts: Claude Code and Codex.

Part of [loadsheet](https://github.com/words-with-agents/loadsheet), which installs it; you rarely need it on its own.

MIT licensed.

## Analyze a tool run offline

A CLI can turn its own ordered steps into counts with no account, service or network access.
This example prints one failed run with a later success.

```js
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

Keep a separate stable key per workspace when you store runs. Verify names against your
tool catalog. For a request with no reliable run id, supply a unique `eventId` instead.
It counts as unattributed and cannot establish a recovery. A later success says only
that the tool succeeded in the same run. It cannot prove the user finished the task.

For a transcript, pass one turn's parsed Claude Code or Codex records to `sessionSteps`.
For flat Codex names, pass a set of configured MCP server names as the second argument
to resolve server names that contain `__` when structured evidence is absent.
For T3 Code, pass each parsed dynamic tool payload and its projection status to
`t3Steps(payload, status)`, in order. Keep direct calls (`t3`), Executor batches
(`executor`) and historical Executor invocations (`invoke`) in distinct runs.
Treat intermediate steps as private. They still contain unverified names.
Only `analyzeWorkflow` applies the catalog. The optional prompt drives conservative
English and Spanish rules. A caller can supply `intent` and `actor` directly.

A batch counts each observed inner call. A Drop upload URL or pending image counts as
pending. Confirmation requires a successful publish with a matching id and version.
A historical invocation without evidence of an outcome remains unknown.
Gateway discovery (`everyplace.search` and `everyplace.describe`) counts as a tool
attempt only when it explicitly fails. Empty searches are tallied separately.
Group runs by `day` before summarizing to get daily totals. The last snapshot for a run
wins. The same run may contribute to several tools, once per tool.
