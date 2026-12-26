---
title: Privacy
description: Learn what loadsheet reads on your machine, keeps in caches and snapshots, and sends in fleet, GitHub or Share flows.
navigation.order: 8
---

Disclosure boundaries define what stays local, enters Scans, Reports or caches, and leaves on command. A Scan is one machine's JSON inventory and counters ([Fleet](/docs/guide/fleet)), and a Report is the judged result built from Scans. Local scans read all harnesses and older chats and upload nothing. Flags `--harness`, `--via`, `--exclude-via`, `--ignore` and `--rule` filter Reports only, so `--scan` output and fleet Scans keep every harness, entrypoint and ignored item. Running `npx` may contact npm.

## Access by destination

| Destination                          | Carries                                                                                                                                                                                               | Leaves out                                                                                                                                                                                            |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local Scan and Report                | Counters, names, home-relative or project-relative paths, skill and subagent descriptions, projects, 120-char titles, 3-day activity, subagent types, parent hashes, setting values                   | General transcript text, tool inputs and outputs, skill, instruction and note bodies, note filenames, raw session IDs, env values, absolute home paths                                                |
| Scan cache & `github-pulls.json`     | Salted path hashes, counters, working-folder keys, titles, subagent types, parent hashes, older activity, verified MCP tool names and errors, plus `--github` PR IDs, states, dates and commit counts | Filenames, other transcript text, raw session IDs, store backfills                                                                                                                                    |
| Snapshots and `build`                | Full local Report in HTML                                                                                                                                                                             | `skill-files.json` bodies, `thread_links`, raw message exports                                                                                                                                        |
| Loopback UI (`--ui`, `wrapped`)      | Served on `127.0.0.1`: Report in memory plus local `skill-files.json` (scan cache still writes unless `--no-cache`)                                                                                   | Raw transcript text, tool inputs and outputs, remote hosts' skill files, written HTML pages                                                                                                           |
| Share (`loadsheet.dev/report#r=...`) | Compressed `shareableReport` in URL fragment                                                                                                                                                          | Descriptions, usage, titles, backfill, custom settings paths and edits, `frontmatterFiles`, memory and subagent ignores, memory lines, per-machine listings, memory and `oversized-subagent` findings |
| Fleet (`--fleet`)                    | Host Scan JSON over SSH                                                                                                                                                                               | Other transcript text, raw session IDs, skill bodies                                                                                                                                                  |
| Outbound modes                       | Public GitHub archive requests, `--github` PR IDs via `gh`, cloud-agent stdout                                                                                                                        | Unrequested hosts, private repos on `loadsheet.dev`                                                                                                                                                   |

## Scan and Report rules

Usage resolves `project` to git or recorded `owner/repo`, `~/...`, an absolute non-home path, or `unknown`. Field `usage.threads` tracks daily requests and tokens under hashed IDs. Single-line `titles` cap at `120` characters from Claude Code (`/rename` before generated), Codex, T3 Code or Pi `/name`.

Scans keep `usage.activity` runs ending in the last `3` days as epoch-second ranges and counts. Subagent types like `Explore` sit in `usage.agents`, parent hashes in `usage.agentTree`, never task text. Claude Code's `settings.json` and Codex's `config.toml` supply values like retention days, `1h` cache lifetime and source without copying files. Scans keep sizes, dated prompt counts, missing relative references and memory counts.

Protect stdout because `--scan` prints real titles and descriptions. With `jq`, this synthetic Scan shows both.

```sh
npx loadsheet --scan | jq '{titles: .usage.titles, skills: [.items[] | select(.id == "skill:footer") | {id, description}]}'
```

```json [Output]
{
  "titles": [
    {
      "harness": "claude-code",
      "id": "cf703da2cb197014",
      "title": "Improve Undroid"
    }
  ],
  "skills": [
    {
      "id": "skill:footer",
      "description": "Check footer links."
    }
  ]
}
```

## Cache, stores and snapshots

The default cache directory is `$XDG_CACHE_HOME/loadsheet` or `~/.cache/loadsheet`. Flag `--no-cache` reads transcripts in full without writing the scan cache or HTML snapshots. With `--github`, loadsheet still writes `github-pulls.json` there, and `npx` may still use npm's package cache.

Cache entries use salted path hashes, pre-resolution working-folder keys (`~/...` under home, absolute outside home), Claude Code's last counted message ID hash, and a hash of each MCP name a subagent looked up in its parent. Cached entries keep titles, subagent types, parent hashes and activity past `3` days until files vanish or caches invalidate. Verified MCP tool names (`mcp:<server>/<tool>`) and error counts stay in caches and query tables.

T3 Code, OpenCode and Codex SQLite stores open read-only without sidecars. T3's usage cache, backfills and Paseo records skip the scan cache, though results reach Reports. Locally, `usage thread`, `usage query` and `usage audit` populate `thread_links` from T3 without putting it in any Scan, Report, cache or share link. For Paseo, loadsheet reads `$PASEO_HOME/agents` or `~/.paseo/agents` for provider, folder, start date and in-memory session IDs without titles, plus custom `extends` in Paseo's `config.json`.

Snapshots are private HTML files in cache `reports/` holding the full Report. Loadsheet keeps `10` newest, older links expire, and you may delete `reports/`. Flags `--no-cache`, `--json`, `--scan` and `--full` suppress them.

## Outbound paths and Share

Fleet sends Scans over SSH ([Fleet](/docs/guide/fleet)). Flag `--github` sends T3 Code's `owner/repo#number` pull request IDs to `github.com` via `gh` and caches answers in `github-pulls.json` despite `--no-cache`. GitHub URLs fetch archives, and `loadsheet.dev` resolves public packs without tokens, caching `300` seconds ([Packs](/docs/guide/packs)). Cloud agents may forward stdout ([Agents](/docs/guide/agents)).

Share filters with `shareableReport`, lowering findings to `info` if all fixes vanish. Recipients read what remains ([Browser](/docs/guide/web-page)).

## Separate raw readers

Three paths return private text in memory, writing no files or caches. Loadsheet never calls them, keeping their text out of Scans, Reports, caches, fleet and Share.

- Experimental `readMessages` (`@loadsheet/kit/messages`, Claude Code, Codex and Pi readers in `@loadsheet/harnesses/messages`) reads transcripts last written from an hour before `since`, skips lines over `maxLineBytes` (default `64 MiB`), and yields messages in `[since, until)` (prompts, typed commands, notifications, replies and supported subagent briefs and results) uncached (Pi omits subagent briefs and results). Harness-authored entries give only a reason. Supported turn marks report finished, stopped or failed state and time without text.
- Experimental `hostThreads` reads T3's database read-only for hashed IDs, titles and opener hashes. Both experimental APIs may change.
- `@loadsheet/harnesses/sessions` returns message text and tool inputs and outputs.

Published `@loadsheet/history` (`0.4.2` on npm, Node.js `>=22.20.0`, bin `loadsheet-history`) calls `readMessages` and `hostThreads` to export prompts and last replies as JSONL. Protect this output. Loadsheet never depends on or calls it. Callers control exported text.

## Related

- [Browser](/docs/guide/web-page), loopback `skill-files.json`
- [Queries](/docs/reference/queries), local `thread_links`
- [Schemas](/docs/reference/schemas#scan), Scan fields
