# loadsheet

`npx loadsheet` reads coding agents' session transcripts on the user's machines and shows what every skill, `AGENTS.md`/`CLAUDE.md`, MCP server and subagent costs in context, and whether anything uses it. It hands the user's agent the exact commands to fix what it finds. `SPEC.md` maps each package, its data and the files each addition touches: read it before you move code between packages, change a type that crosses one, or add a harness or a rule.

## Rules

- **Private by construction.** What loadsheet reads stays on the user's machines: it may show the user anything that helps them, as long as it leaves only when they share it.
  - A Scan or Report holds counters and names (a subagent's type among them), the hash of the subagent that opened each subagent, when each thread and subagent made requests in the last 3 days, each skill's and subagent's description, and each thread's title (a Claude Code `/rename` or AI title, Codex's thread name, T3 Code's thread title), cut to 120 characters.
  - Descriptions, titles and usage's project names (`owner/repo` from a git remote, or a folder key such as `~/work/site`) travel only between the user's own machines (`--fleet` uses the user's ssh).
  - A Report shared through loadsheet.dev goes through `shareableReport`, which drops the descriptions and the whole `usage`, titles included. Wrapped and its share card read no title.
  - The cache keeps the same titles, subagent types and request times for every transcript it has read: the 3-day limit applies to the Scan, not the cache. It also keeps, per thread, each verified MCP server's tool names (`mcp:<server>/<tool>`, a name the tool is registered under, never its input or output) and how many calls of each tool failed; the query tables carry them, a Scan or Report does not.
  - Swears and polite words are counted per entry of `SWEAR_WORDS` and `POLITE_WORDS` (`@loadsheet/schema`, matched by the patterns in `packages/kit/src/tone.ts`) and keyed by that entry, never by the words as typed: "fucking" counts under `fuck`, "thx" under `thanks`. No prompt text, excerpt or matched variant reaches the cache, a Scan or a Report. Wrapped's story shows the entries in full on the user's machine; no share card or share link carries them (`shareableReport` drops `usage`). A share card that shows a swear must mask it to its first and last letter, keeping a 3-letter acronym such as `wtf` as it is.
  - Other transcript text, tool input and output, file bodies, unhashed session ids, environment variables and absolute home paths never reach any output or the cache.
  - Exception one: `readMessages` (`@loadsheet/kit/messages`, with its readers in `@loadsheet/harnesses/messages`) returns the text of prompts, typed commands, notifications, agent replies, and a subagent's brief and result (an Agent call's input and output), in memory, to the program that calls it. No loadsheet command, server, worker, log, Scan, Report, cache, `--json`, `--fleet`, `build` output or share link calls it or carries what it returns. The same holds for `t3Threads` beside it, which returns each T3 Code thread's title and hashed ids. `loadsheet usage thread` and `usage query` read the same hashes and titles, and which T3 thread opened which, from T3's database through a store into the `thread_links` table; they print them on the user's machine only, and no Scan, Report, cache or share link carries the table.
    `@loadsheet/history` is the one package in this repository that calls `readMessages` and `t3Threads`: a separate CLI, never imported by `loadsheet`, that writes your prompts and each session's last reply to the file or stdout you choose.
  - Exception two: the server `loadsheet --ui` runs on 127.0.0.1 reads a skill's own files from disk when its Skills page asks (`skill-files.json`) and sends them to that page alone, never into the Report, the cache, `--json`, a share link, `--fleet` or `build` output.
  - Exception three: the readers in `@loadsheet/harnesses/sessions` return one transcript file's steps, its messages' text and each tool call's input and output among them, as data, in memory, to the program that calls them. They print and write nothing, and no loadsheet command, server, worker, Scan, Report, cache or share link imports the entry or carries what it returns.
- **Read-only on the user's machine.** The `loadsheet` command writes only to its own cache. Fixes go to the user's agent as commands. `loadsheet build` writes where the user says, and only over files it wrote before.
- **Works on a stock install.** Someone with a plain Claude Code or Codex setup must get a useful report. Group and name things by what every install has: personal skills, plugins, project files. Maxi's fleetrc manifest (`packages/harnesses/src/managed.ts`) is an extra, never what a view depends on.
- **Now, before history.** The default view and the report page answer what a session started now loads. Usage history has one view of its own, `loadsheet usage` and `/report/usage`; elsewhere it only backs a fix.
- The dependencies in each `package.json` are the layering, and `vp lint` rejects the imports that break it:
  - `@loadsheet/schema`, `@loadsheet/core`, kit's `.` and `@loadsheet/harnesses` run in the browser. Only `@loadsheet/kit/node` touches the disk; a harness adapter receives `Files` from it.
  - `@loadsheet/ui` renders in Nuxt SSR and in the CLI's single HTML file, so it reads `document` or `location` only inside handlers and never imports Nuxt.
  - `@loadsheet/resolve` runs in a Cloudflare Worker: `fetch` is injected, and there is no git or `child_process`.
  - `loadsheet` parses argv and prints through readerly: `reader` in `packages/loadsheet/src/common.ts` decides who reads (person, agent, CI, pipe, `--json`) and shapes errors, notes and progress; the Report and query text stay loadsheet's own. `@loadsheet/history` is the other CLI, a single command that writes JSONL on stdout and prints through readerly in `stderrOnly` mode, so its note and errors stay on stderr.
  - `@loadsheet/fixtures` is for tests and scripts only.
- `--fleet` reaches other machines through `fleethosts`, its own repository and npm package. loadsheet imports its root entry only; a lint rule refuses `fleethosts/*` in `packages/loadsheet/src`. fleetrc, which syncs skills and records the fleet, lives in its own repository too.
- Agent paths live in one table, `packages/harnesses/src/locations.ts`; adapters read it, and fleetrc can through `@loadsheet/harnesses/locations`. Change a path there and nowhere else.
- One site, one deploy: `apps/site` is loadsheet.dev, a Nuxt 5 app on ViteHub (docs, CMS, console). It weighs a skills source from a URL with the same resolver as the skills CLI. `apps/page` is the fully static HTML file the CLI writes. Both mount `@loadsheet/ui`. Staging copies and `-next` projects are not part of the setup.
- A new look, for a web page or the terminal output, is agreed on a prototype Maxi approves first; then it goes into the source. Read `DESIGN.md` before any UI change.
- Linear (team LOAD) holds only what needs a human: a blocker such as a payment or 2FA, a decision an agent can't make, or something people must review.
- **No backwards compatibility.** When a format, flag, name or behaviour changes, delete the old one in the same change: no alias, fallback, migration, redirect or deprecation period, and no comment, test or doc about what it used to be. Code that reads the user's installed framework version or another tool's current format is not compatibility code.

## Easy to break

- Tests run the built CLI, so build before you test.
- Antigravity is not Gemini. Antigravity CLI keeps its config in `~/.gemini/config` and its sessions as SQLite files in `~/.gemini/antigravity-cli/conversations`.
- Readers copied from `vite-hub/t3code` keep its MIT notice as a header comment.
- Real transcripts are private. Read them a few lines at a time. Make a fixture with `pnpm --filter @loadsheet/fixtures sanitize`, and read its output before you commit it: the repository is public.
- Every public package shares one version, because the release runs in lockstep.
- A merge into `main` opens a `release/v*` pull request; merging it publishes to npm through trusted publishing. CI on that bot pull request waits for approval: `gh api -X POST repos/words-with-agents/loadsheet/actions/runs/<id>/approve`.
- A change to `apps/site/content/docs/agent.md` bumps its version and date in the header, and its path never moves, because people have saved prompts with the URL.
- A new public package needs its npm name claimed with a trusted publisher before its first release.

## Quick checks

| Change                 | Command                                                                                                     |
| ---------------------- | ----------------------------------------------------------------------------------------------------------- |
| One package            | `pnpm build`, then `vp test packages/<name>`                                                                |
| Lint and format        | `vp check --fix <files>`                                                                                    |
| Lint, format and types | `pnpm check`                                                                                                |
| The docs and site app  | `pnpm build`, then `pnpm --filter @loadsheet/site build`, then `pnpm --filter @loadsheet/site check:doctor` |
| Everything before a PR | `pnpm ready` (format, build, check, `knip --production`, test)                                              |

## Conventions

- Follow [docs/STRUCTURE.md](docs/STRUCTURE.md) for the documentation, README examples and word budgets.

- Push to `main` directly, or open a pull request for a review. Before each push, rebase on `origin/main` and run `pnpm build`, `pnpm check` and `vp test packages/<name>` for each package you changed. Never force-push `main`.
- If a change contradicts a statement in `AGENTS.md` or `SPEC.md`, fix that statement in the same commit. Docs describe the current state.
- Keep plans, notes and status reports out of the repository; report in the chat.
