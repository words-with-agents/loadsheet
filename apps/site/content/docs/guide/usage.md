---
title: Trace usage by project
description: Count sessions, compactions and tokens across harnesses, organizations and projects, and account for backfilled history.
navigation.order: 7
---

Usage tracks history separately from the default setup Report. Running `npx` may contact npm. Local runs read transcripts and companion stores, and write a scan cache and private HTML snapshot unless `--no-cache` is set ([Privacy](/docs/guide/privacy)). Running `npx loadsheet usage` counts sessions, compactions and tokens by harness, organization and project across all recorded days. Sessions count on their start day, tokens on each request day, compactions mark context summaries, and threads are `main` or `subagent`.

## Read totals and limits

Run `npx loadsheet usage --days 90` for the last `90` days. Below are the first totals from a synthetic single-chat fixture.

```sh
npx loadsheet usage --no-cache
```

```text
loadsheet 0.4.2

Sessions, compactions and tokens, on 2026-12-17, on this machine.

Totals                          sessions     compacted      tokens   share
  Claude Code                          1        0   0%        1.0k    100%
```

When sessions or tokens exist, output shows the date range and machine count, then harness, organization and project totals. Main sessions and compacted counts sit separately from subagent sessions. Token shares include input, output, cache reads and writes, unsplit totals and subagent use.

Organization and project lists show up to `11` rows individually, else the top `10` plus a remainder. Usage also shows the `10` heaviest threads by title or untitled label and project, plus pull request totals by model separately.

## Projects and entrypoints

Usage stores counters by UTC `day`, `harness`, entrypoint (`via`), `project` and `thread` (`main` or `subagent`), splitting tokens by model. An entrypoint is what started the session.

A project uses `owner/repo` from the git remote and groups nonrepository folders under `no repository`. For deleted folders, Claude Code's `~/.claude.json` can supply remembered repository names.

Sessions from [Paseo](https://paseo.sh) use entrypoint `paseo`, matching Claude Code, Codex, OpenCode and Pi to native records for tokens. Custom Paseo providers extend one via `agents.providers.<id>.extends` in Paseo's `$PASEO_HOME/config.json` (default `~/.paseo/config.json`). Paseo records alone supply no tokens. Copilot CLI has a native reader, though Paseo's matched list omits Copilot. Pass `--exclude-via paseo` to exclude Paseo.

Pi sessions driven by T3 Code count under `t3-code`. Without a scanned transcript, T3 can supply usage for sessions it drove. For Paseo-driven Pi sessions, a Paseo record can supply a session count alone.

## Backfill and settings

Backfill replaces deleted transcripts from companion stores without recounting native sessions. Claude Code prefers native transcripts, then T3 Code's usage cache, then T3's database. Missing Codex rollouts get tokens from T3's cache, while Codex's state database gives counts and metadata only. T3's cache works without a readable companion database.

Section `Settings` lists prompt cache lifetimes, transcript retention and auto-compaction limits. After switching to an hour-long cache, it can show when five-minute writes stopped. An older-days note names backfill sources and gaps like missing compaction counts. Applicable `cache-ttl`, `cache-off` and `short-history` findings follow.

## Next

- [Usage queries](/docs/reference/queries), named queries, threads, audits and SQL
- [Prompt cache rules](/docs/reference/rules#prompt-cache), cache and history rules
- [Privacy](/docs/guide/privacy), local store access
