# loadsheet

Reports which skills, instruction files, MCP servers and subagents cost coding agents context without use. Loadsheet requires Node.js `>=22.20.0`, scans local Claude Code, Codex and other agent transcripts, and leaves your files untouched. It writes only to its cache or a `build` folder. Running `npx` may contact npm.

```sh
npx loadsheet                   # this machine's report
npx loadsheet claude            # Claude Code, item by item
npx loadsheet --no-open         # skip opening the web page in a terminal
npx loadsheet --full            # every finding and fix in full
npx loadsheet --json            # the Report as JSON, schema 1
npx loadsheet --fleet           # this machine and fleetrc's recorded hosts over SSH
npx loadsheet --fleet box,vps   # this machine and named hosts over SSH
npx loadsheet usage             # sessions and tokens by harness, organization and project, and pull requests by model
npx loadsheet ./skills          # weigh a skill pack, with no usage data
npx loadsheet build             # write the report as HTML in ./loadsheet-report
npx loadsheet --ui              # serve the report (and local skill files) on 127.0.0.1
```

Run `npx loadsheet --help` for options. Bare `--fleet` reads [fleetrc](https://github.com/words-with-agents/fleetrc) `hosts.json`. First runs read transcripts, while cached runs skip unchanged files and can resume appended files at new bytes.

A Report holds names, counters, hashes, request times from the last 3 days, skill and subagent descriptions and thread titles. It excludes other transcript text, tool inputs and outputs, file bodies, unhashed session IDs, environment values and absolute home paths. Links shared through loadsheet.dev also drop descriptions, usage, titles, memory details and custom settings paths. Published `@loadsheet/history` exports raw prompts and last replies separately and is never called by `loadsheet`. Network access occurs for `npx`, `--fleet`, `--github`, GitHub URLs, sharing or cloud agents ([Privacy](https://loadsheet.dev/docs/guide/privacy)).

Paste this prompt into your agent for accepted fixes ([details](https://loadsheet.dev/docs/guide/fixes#the-prompt)):

```text
Fetch https://loadsheet.dev/docs/agent.md and follow it. If you can't read it, stop and ask me.
```

Schema: https://loadsheet.dev/schema/v1.json.

MIT licensed.
