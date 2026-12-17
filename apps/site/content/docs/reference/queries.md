---
title: Usage queries
description: Run named local usage queries, inspect one thread, run a full audit or query experimental SQLite tables.
navigation.order: 1
---

Usage queries read scanned and cached counters, installed items and local stores here without uploading data. Running `npx` may contact npm, while titles and local `thread_links` print on this machine only ([Privacy](/docs/guide/privacy)).

A `range` spans `--since` through `--until` in UTC. By default `--until` is today and `--since` is `29` days earlier, giving `30` inclusive UTC days (filtered with `jq`).

```sh
npx loadsheet usage query spend-share --until 2026-12-10 --json | jq '.range'
```

```json [Output]
{
  "since": "2026-11-11",
  "until": "2026-12-10"
}
```

## Flags

Flags apply to `query`, `audit` and `thread` unless noted.

| Flag                      | Default                               | Behavior                                                                                          |
| ------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `--since`, `--until`      | `29` days before `--until`, today UTC | Inclusive UTC `YYYY-MM-DD` range bounds.                                                          |
| `--split-at <YYYY-MM-DD>` | off                                   | Named queries and audit. Splits days before and from this date.                                   |
| `--harness <id>`          | all                                   | Repeatable harness filter.                                                                        |
| `--json`, `--no-cache`    | off                                   | Prints JSON, or bypasses and skips writing the scan cache.                                        |
| `--full`                  | off                                   | Lifts output budgets, and in `thread` text lists all subagents and tools (default `10` and `15`). |

```sh
npx loadsheet usage query spend-share --since 2026-11-09 --split-at 2026-11-20
```

## Named queries

Run `npx loadsheet usage query` to list queries with when and why to use each, or pass `<id>`. A `wake` is a notification-started turn. Each answer reports `join coverage` (like matched skill calls or priced tokens), showing `0` (`0.0%`) for nonzero totals with zero matches and `–` when unavailable.

| Query ID               | Answers                                                                                                                                   |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `spend-share`          | Requests, tokens and list-price dollars by model and `main`/`subagent` thread.                                                            |
| `skill-weight`         | Skills ranked by estimated body token cost (loads times installed body size).                                                             |
| `first-turn-context`   | Mean first-request input by harness (subagents included where recorded), plus per-entrypoint median, p90, largest and latest starts.      |
| `subagent-cost`        | Requests, tokens and mean context by subagent type and model.                                                                             |
| `wakes`                | Notification-started turns by kind (pull updates, schedules, messages, task notifications).                                               |
| `spend-after-pull`     | Tokens by pull request state from link until next user prompt or pull link, excluding and counting threads missing prompt times.          |
| `cost-per-merged-pull` | Linking threads' tokens per merged pull request by project and model (`partial` if incomplete, `none` with `–` estimate when none match). |
| `memory-weight`        | Each project's file count plus `MEMORY.md` lines and bytes.                                                                               |

## usage thread

Command `npx loadsheet usage thread <match>` inspects one local thread in range, including `active time` (`activeSeconds`, gaps up to `300` seconds).

| Aspect       | Details                                                                                                                                                                                                            |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Output       | First and last request, wall and active time, total and per-model tokens and list-price dollars, subagents (type, model, requests, tokens, span, cost), main and subagent tools, wakes and linked pull requests.   |
| `<match>`    | Raw session ID (hashed locally, never stored or printed), at least `6` leading characters of `thread_tokens.id`, or case-insensitive title fragment in range.                                                      |
| Exit `1`     | Zero matches report `No thread matches that between <since> and <until>. Try a wider --since.` Multiple matches list up to `20` candidates.                                                                        |
| Tracking     | Claude Code, Codex and Pi track compactions (`Not tracked` or JSON `null` elsewhere). Only Claude Code tracks thread tool errors.                                                                                  |
| T3 delegates | Follows direct and nested `subagent` links without forks. `--harness` keeps all links to find delegates. Combined cost counts shared usage once, and `agent:` (`idKind: "agent"`) marks a parent-session delegate. |

This excerpt uses a synthetic thread captured on `2026-12-17` UTC, so pass a local title or ID in range.

```sh
npx loadsheet usage thread "Improve Undroid" --since 2026-12-03
```

```text
Improve Undroid, 2026-12-03 to 2026-12-17, on this machine.

Thread
  Harness                      claude-code
  Via                                  cli
  Project                           ~/site
  First request          2026-12-16 10:01Z
  Last request           2026-12-16 10:03Z
  Wall span                         2m 00s
  Active time                       2m 00s
  Compactions 0 main, 0 in subagents, 0 manual
```

## usage audit

Command `npx loadsheet usage audit` runs every named query on one scan with coverage, taking query flags except `--sql` and no ID. JSON returns `range`, optional `splitAt` and `queries` (`query`, `sections`, `coverage`, `notes`).

```sh
npx loadsheet usage audit --until 2026-12-10 --json | jq '.range'
```

```json [Output]
{
  "since": "2026-11-11",
  "until": "2026-12-10"
}
```

## Query tables and SQL

Days are UTC, keeping transcript project keys (`~/work/site` or `owner/repo`) without a git lookup. Gone-session backfills add no query activity, while stores supply T3 Code lineage, titles and linked pull requests. Run `loadsheet usage query --help` for columns.

| Table                | Contents and UTC day basis                                                                                                                  |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `tokens`             | Requests, tokens, `usd` by harness, entrypoint, project, thread, model (request day).                                                       |
| `conversations`      | Starts and compactions.                                                                                                                     |
| `sessions`           | Sessions and first-request tokens, subagents included where recorded (start day).                                                           |
| `skill_calls`        | Skill invocations (start day).                                                                                                              |
| `items`              | Installed character sizes plus memory files, lines, bytes and stale notes.                                                                  |
| `runs`               | Requests `<= 5` minutes apart per thread/subagent, with tokens, summed prompt context (`context`) and last prompt time (first-request day). |
| `first_turns`        | First requests by thread (start day).                                                                                                       |
| `wakes`              | Notification kinds without messages (message day).                                                                                          |
| `pulls`              | T3 Code pull requests with linking thread hash and link time (open day).                                                                    |
| `thread_tokens`      | Daily tokens and `usd` by thread hash and optional subagent hash.                                                                           |
| `thread_tools`       | Tool calls and tracked errors by tool name.                                                                                                 |
| `thread_compactions` | Daily compactions and manual counts by thread and subagent.                                                                                 |
| `thread_links`       | Hashed T3 Code session, thread and opener IDs with title and relation.                                                                      |
| `titles`             | Thread titles, preferring stored over transcript titles.                                                                                    |

Flag `--sql "<select>"` runs one experimental read-only statement over these tables. On synthetic records, summing output by model prints this excerpt.

| SQL rule           | Behavior                                                                                                                                                                                                                                                                                                                          |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runtime            | In-memory SQLite with in-memory temporary storage (schemas may change). Named queries need no SQLite. `--sql` needs `node:sqlite` with `setAuthorizer` (for example, Node `24.10+`), else `needs node:sqlite; remove --no-experimental-sqlite if set` or `node:sqlite with setAuthorizer is required (for example, Node 24.10+)`. |
| Authorizer         | Allows selects, reads, functions, recursion. Writes, `ATTACH`, `PRAGMA` or a second statement exit `2`.                                                                                                                                                                                                                           |
| Conflicts and JSON | Rejects `Give a query id or --sql, not both` and `--split-at is for a named query; with --sql, compare days in the SELECT`. `--json` adds `experimental: true` and `range` to `columns` and `rows`.                                                                                                                               |

```sh
npx loadsheet usage query --sql "select model, sum(output) from tokens group by model"
```

```text
Result
model	sum(output)
claude-opus-4-6	100
gpt-5	10

  2 rows
```
