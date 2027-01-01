import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants } from "node:zlib";
import { queries, QUERY_TABLES } from "@loadsheet/core/queries";
import { PROMPT_DOC } from "@loadsheet/core/text";
import { claudeCode, harnesses } from "@loadsheet/harnesses";
import { RULES } from "@loadsheet/schema/helpers";
import { definePackage } from "../../tsdown.shared.ts";
import pkg from "./package.json" with { type: "json" };
import { formatUsage } from "./src/help.ts";

const from = fileURLToPath(new URL("../../apps/page/dist/", import.meta.url));
const to = fileURLToPath(new URL("dist/web/", import.meta.url));

const helpText = formatUsage({
  version: pkg.version,
  harnessIds: harnesses.map((h) => h.id).join(", "),
  defaultHarness: claudeCode.id,
  rules: RULES.join(", "),
  promptDoc: PROMPT_DOC,
});

const buildHelpText = `Usage: loadsheet build [--out <dir>] [options]  Write the report as a web page to <dir>
                                                (default ./loadsheet-report)
       loadsheet --ui [--port <n>] [options]     Serve the report as a web page on 127.0.0.1
       loadsheet wrapped [--port <n>] [options]  Serve it open at Wrapped: your last days with
                                                your agents, as a story

The options are the default command's (\`loadsheet --help\`); the Report is the one it prints.
build writes only into a folder that is missing, empty or one it wrote before.
`;

const querySchema = QUERY_TABLES.map(
  (table) => `  ${table.name}(${Object.keys(table.columns).join(", ")})`,
).join("\n");

const queryHelpText = `loadsheet ${pkg.version}
Answers a question about this machine's usage history from loadsheet's scan cache.

Usage: loadsheet usage thread <match> [options]  One thread's cost, tokens, subagents and tools
       loadsheet usage query                     List the named queries
       loadsheet usage query <id> [options]      Run one
       loadsheet usage query --sql "<select>"    Run one SELECT over the tables (experimental)
       loadsheet usage audit [options]           Run every named query, each with its join coverage

Named queries: ${queries.map((query) => query.id).join(", ")}.

Options:
  --since <YYYY-MM-DD>     First day to read, UTC (default 30 days ago)
  --until <YYYY-MM-DD>     Last day to read, UTC (default today)
  --split-at <YYYY-MM-DD>  Count the days before it and from it apart, such as the day of a change
  --harness <id>           Only this harness, repeatable
  --sql "<select>"         One read-only SELECT over the tables below, in an in-memory database.
                           Requires node:sqlite with setAuthorizer (for example, Node 24.10+).
                           Experimental: tables and columns may change in any release
  --json                   Print the answer as JSON
  --no-cache               Read every transcript in full and write no cache
  --full                   Lift the output budget
  -h, --help               Print this help

Tables (days are UTC; tokens are counted on the day of the request, runs on the day of their first
request, wakes on the day they were written, pulls on the day they were opened, and sessions, skill
calls and first turns on the day the session started; project is as the transcript has it):
${querySchema}

thread_tokens is one conversation's tokens a day (id is the thread's hash, agent the subagent's,
null for the main one), with usd; thread_tools its tool calls and how many errored; thread_compactions its compactions;
thread_links the host's thread of a session and the one that opened it; titles each thread's title.
\`loadsheet usage thread --help\` names a thread by id, id prefix or title.

Every answer says how much of each join found its other side.
`;

const threadHelpText = `loadsheet ${pkg.version}
One thread's cost, tokens by model, time, subagents and tool calls, on this machine.

Usage: loadsheet usage thread <match> [options]

<match> names the thread: a session id as its harness writes it (it is hashed here, never stored),
an id prefix of at least 6 characters as \`--sql\` shows it in thread_tokens.id, or part of its
title, in any case. No match, or several, lists what was found and exits 1.

Options:
  --since <YYYY-MM-DD>     First day to read, UTC (default 30 days ago)
  --until <YYYY-MM-DD>     Last day to read, UTC (default today)
  --harness <id>           Only this harness, repeatable
  --json                   Print the answer as JSON
  --no-cache               Read every transcript in full and write no cache
  --full                   List every subagent and tool
  -h, --help               Print this help

Only the days from --since to --until count, so a thread older than that shows part of its spend.
`;

// The CLI ships no types: nothing imports it.
export default definePackage({
  entry: { cli: "src/cli.ts", "scan-worker": "src/scan-worker.ts" },
  platform: "node",
  dts: false,
  deps: { alwaysBundle: [/^@loadsheet\//, "tinyaml", "valibot"] },
  define: {
    __LOADSHEET_HELP__: JSON.stringify(helpText),
    __LOADSHEET_BUILD_HELP__: JSON.stringify(buildHelpText),
    __LOADSHEET_QUERY_HELP__: JSON.stringify(queryHelpText),
    __LOADSHEET_THREAD_HELP__: JSON.stringify(threadHelpText),
  },
  hooks: {
    // The web UI's build, when there is one, goes into dist/web as Brotli-compressed index.html.br,
    // where `loadsheet build` and `loadsheet --ui` read it. Without apps/page/dist this build of
    // loadsheet has no web UI.
    "build:done"() {
      cpSync(new URL("../LICENSE", import.meta.resolve("tinyaml")), "dist/tinyaml-LICENSE.md");
      cpSync(new URL("../LICENSE.md", import.meta.resolve("valibot")), "dist/valibot-LICENSE.md");
      const indexPath = `${from}index.html`;
      if (!existsSync(indexPath)) return;
      mkdirSync(to, { recursive: true });
      cpSync(from, to, {
        recursive: true,
        filter: (path) => !path.startsWith(`${from}schema`) && path !== indexPath,
      });
      const compressed = brotliCompressSync(readFileSync(indexPath), {
        params: {
          [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
          [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
        },
      });
      writeFileSync(`${to}index.html.br`, compressed);
      console.log("Compressed apps/page/dist/index.html to dist/web/index.html.br");
    },
  },
});
