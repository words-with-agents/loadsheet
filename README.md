<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/banner-dark.svg">
    <img src=".github/banner-light.svg" alt="loadsheet. Find the dead weight in your agent’s context." width="100%">
  </picture>
</p>

[![release](https://comark-ui.onmax.me/badge.svg?source=npm-version&package=loadsheet&label=release&icon=npm)](https://www.npmjs.com/package/loadsheet)
[![license: MIT](https://comark-ui.onmax.me/badge.svg?label=license&value=MIT)](./LICENSE)
[![site](https://comark-ui.onmax.me/badge.svg?label=site&value=loadsheet.dev)](https://loadsheet.dev)
[![npm downloads](https://comark-ui.onmax.me/badge.svg?source=npm-downloads&package=loadsheet&icon=npm)](https://www.npmjs.com/package/loadsheet)

Loadsheet weighs your coding agents' context across skills, `AGENTS.md`/`CLAUDE.md`, MCP servers and subagents. It reads local session transcripts, reports costs and uses, and edits no files.

## Usage

Requires Node.js `>=22.20.0`. Running `npx` may contact npm, and scans write a local cache and private HTML snapshot unless `--no-cache` is set ([Privacy](https://loadsheet.dev/docs/guide/privacy)). A local non-SSH terminal can link and open that page unless `--no-open` is set. Piped text omits the file URL. With no chats yet, start with [Weigh one skill](https://loadsheet.dev/docs/guide).

```sh
npx loadsheet          # report for this machine, with a link to it as a web page
npx loadsheet claude   # Claude Code, item by item
npx loadsheet --ui     # the same web page, served on 127.0.0.1
npx loadsheet wrapped  # your last days with your agents, as a story
npx loadsheet --json   # the Report as JSON
npx loadsheet usage    # sessions and tokens by harness, organization and project, and pull requests by model
```

Paste this prompt into your agent to review fixes ([details in the docs](https://loadsheet.dev/docs/guide/fixes#the-prompt)). The agent fetches `agent.md` and runs `npx loadsheet --json`. A cloud-backed agent can send that Report, with thread titles, projects and skill descriptions, to its provider ([Privacy](https://loadsheet.dev/docs/guide/privacy)). Nothing changes until you accept a fix.

```text
Fetch https://loadsheet.dev/docs/agent.md and follow it. If you can't read it, stop and ask me.
```

## Development

Workspace development uses Node 24 and pnpm. Run `pnpm install`, `pnpm build` for packages and `pnpm check` for formatting, lint, type checking and word lint. Build before `pnpm test`, which exercises the built CLI. See [`AGENTS.md`](AGENTS.md).
