---
title: Report and Scan
description: Reference for the Report and Scan JSON documents, schema version 1 fields, coverage, usage counters and @loadsheet/schema validators.
navigation.order: 4
---

Loadsheet prints two JSON documents carrying `schema: 1`. Report follows `$id` [loadsheet.dev/schema/v1.json](https://loadsheet.dev/schema/v1.json), and Scan follows `$id` [loadsheet.dev/schema/scan.v1.json](https://loadsheet.dev/schema/scan.v1.json). Consumers should check `schema === 1` and tolerate unknown rule IDs added by newer releases.

```ts
import { parseConfig, parseReport, parseScan } from "@loadsheet/schema";
```

Package `@loadsheet/schema` exports `parseScan`, `parseReport` and `parseConfig`. Both `parseReport` and `parseScan` retain unknown keys while `parseConfig` rejects them. A numeric `schema` above `1` fails at `$.schema` with `was written by a newer loadsheet (schema <version>); update loadsheet to read it`.

Running `--json` or `--scan` scans local transcripts without uploading them, though `npx` may contact npm. Protect output because Scans and Reports hold titles and descriptions ([Privacy](/docs/guide/privacy)). When the site is available, `curl` fetches the Report schema and `jq` reads `$id`.

```sh
curl -s https://loadsheet.dev/schema/v1.json | jq -r '."$id"'
```

## Report

| Field                           | Contents                                                                                                                                                                                                                                            |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema`, `tool`, `generatedAt` | `1`, `loadsheet@<version>` and ISO timestamp.                                                                                                                                                                                                       |
| `mode`, `source`, `machines`    | `local`, `fleet` or `pack` (no usage). `source` holds pack basename or GitHub URL, and `machines` is empty in pack mode.                                                                                                                            |
| `window`, `config`, `coverage`  | Inclusive UTC `[first, last]` days, resolved [Configuration](/docs/reference/config) and per-machine harness [coverage](/docs/guide/reading).                                                                                                       |
| `sheet`                         | Per-harness `sessions`, optional startup `fixedTokens`, optional `contextWindow` and `lines` (`item`, `chars`, `tokens`, `exposure` listing sessions, `use` model vs user invocations, optional skill/subagent `description`).                      |
| `findings`                      | `id`, `rule`, `level`, `where`, numeric `evidence` (measurements judged), `fixes`, and optional `item`, `pack`, `via`, `frontmatterFiles` (omitted when shared) and `savesTokens`. Both `item` and `pack` can be absent for harness-level findings. |
| `findings[].fixes`              | Names `action` and target `path`, and may omit `machine`, `run` and `set` (never infer a machine). A `set` edit carries `key` and a string, number or Boolean `value` ([Review fixes](/docs/guide/fixes)).                                          |
| `skipped`, `usage`              | Omitted rules per harness with reasons, plus cross-machine project usage (absent when shared or empty).                                                                                                                                             |

## Scan

A [Scan](/docs/guide/fleet) is one machine's inventory and counters sent over SSH before rules run. Report flags (`--harness`, `--ignore`, `--via`, `--exclude-via`, `--rule`) shape the Report without filtering the Scan. It holds windowed session counters and all available usage unless `usage --days` limits it.

```sh
npx loadsheet --scan | jq -r .schema
```

```text [Output]
1
```

| Field                                                   | Contents                                                                                                                         |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `schema`, `tool`, `machine`, `scannedAt`                | `1`, `loadsheet@<version>`, scanned machine name and ISO timestamp.                                                              |
| `window`, `coverage`                                    | Inclusive covered days and per-harness coverage on this machine.                                                                 |
| `items`, `rejectedSkills`, `sessions`, `cells`, `usage` | Installed context items, optional skills rejected for invalid YAML, session totals, item counters and optional project counters. |

## Coverage

| Field                                                                       | Contents                                                                                                                                          |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `installed`, `sessions`, `versions`, `signals`, `firstDay`, `lastDay`       | Install state, windowed sessions, harness versions, signal grades and optional first/last days.                                                   |
| `contextWindow`, `settings`                                                 | Optional model context window and derived settings without raw config text.                                                                       |
| `settings.cacheTtl`, `subagentCacheTtl`, `cacheTtlFrom`                     | `5m` or `1h` lifetimes and main source (such as `settings.promptCacheTtl`).                                                                       |
| `settings.caching`, `cachingFrom`                                           | `on` or `off` and disabling source.                                                                                                               |
| `settings.retentionDays`, `docMaxBytes`, `autoCompact`, `autoCompactWindow` | Transcript retention days, instruction byte bound and automatic compaction settings.                                                              |
| `unread`                                                                    | Unreadable stores (`opencode.db`), absent when all were read.                                                                                     |
| `backfill`                                                                  | Stores filling missing transcripts (T3 Code `statev2.sqlite`, Codex `codex-state`) with `firstDay`, `lastDay` and `sessions` including subagents. |

## Usage

Each `sessions` and `tokens` cell is keyed by UTC `day`, `harness`, `via`, `project` and `thread` (`main` or `subagent`). Totals sum the additive cells. Besides `sessions` and `tokens`, `usage` includes optional `turns`, `hours`, `tools`, `skills`, `limits`, `pulls`, `threads`, `titles`, `activity`, `agents` and `agentTree`.

| Field                                                  | Contents                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `sessions`                                             | Conversations starting that day, `compacted` (at least once), total `compactions` and user-requested `manualCompactions`.                                                                                                                                                                                          |
| `tokens`                                               | Adds `model`: `requests` on request date, uncached `input`, `output` (including `reasoning`), `cacheRead`, `cacheWrite` (`cacheWrite5m`, `cacheWrite1h`), `cacheRewrite` (5-minute writes after a 5–60 minute same-model pause, possible reuse only) and `unsplit` (unknown split, outside categories, in totals). |
| `turns`, `hours`, `tools`, `skills`, `limits`, `pulls` | Optional lists for turns, hourly activity, tool calls, skill invocations, rate limits and pull requests.                                                                                                                                                                                                           |
| `threads`, `titles`                                    | Daily requests and token totals per harness, entrypoint, project and hashed `id` (subagents under same ID), capped at `500` heaviest threads in Reports. `titles` maps harness and ID to titles, retaining extras for activity.                                                                                    |
| `activity`                                             | Runs from the scan's last `3` days keyed by `harness`, `id`, `via`, optional hashed `agent`, `project` and `model`. Each `runs` triple holds first and last epoch seconds plus request count, grouping gaps up to `300` seconds.                                                                                   |
| `agents`, `agentTree`                                  | `agents` names subagent types by `harness`, `id`, `agent`. `agentTree` links each to its opener via `parent` in the same harness and thread, keeping openers without type or recent runs (omitted `parent` means main thread or unknown).                                                                          |
