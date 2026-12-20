# Loadsheet documentation

A developer weighs one skill before installing it. Then they read a local report, review suggested changes and check which data can leave their machine.

## Site and root README

Site total: at most 9,200 words of prose and tables

Paths under `docs/` start in `apps/site/content/`. The budget counts prose. The table column estimates table words. Code and output count separately. Keep the agent instructions at their permanent address. Update their version and date with every change.

| Page                        | Kind        | Title                          | Budget | Table words | Holds                                                                                                                                     |
| --------------------------- | ----------- | ------------------------------ | -----: | ----------: | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `docs/index.md`             | entry       | What loadsheet measures        |    238 |           0 | Choose a local Report or a pack. Cost, exposure, uses, absent fixes and two limits. Link the quick start first.                           |
| `docs/guide/index.md`       | quick start | Weigh one skill                |    300 |           0 | Set up a clean folder and see one listing from one file. No transcript needed.                                                            |
| `docs/guide/reading.md`     | guide       | Read your first Report         |    590 |           0 | Scan this machine with consent. Compare the brief summary, expanded bars and Breakdown. Read one harness and check savings.               |
| `docs/guide/fixes.md`       | guide       | Review fixes with your agent   |    241 |         110 | Review one finding, choose a Fix and check what changed. Keep the prompt and the five action names.                                       |
| `docs/guide/agents.md`      | guide       | Read the JSON with an agent    |    230 |           0 | Check schema and findings. Keep a project instruction for new dependencies. Bound what a provider gets.                                   |
| `docs/guide/web-page.md`    | guide       | Open the Report in a browser   |    361 |           0 | Choose a local view, Wrapped or a build. Explain who sees each and what Share strips.                                                     |
| `docs/guide/packs.md`       | guide       | Check a pack before installing |    279 |           0 | Compare the same skill for Codex, then choose a local clone, public GitHub URL or the site.                                               |
| `docs/guide/fleet.md`       | guide       | Compare your machines          |    391 |           0 | Choose hosts, check SSH access and the shared Scan, handle partial results.                                                               |
| `docs/guide/usage.md`       | guide       | Trace usage by project         |    446 |           0 | Read totals and limits, account for missing history, providers, settings and days. Hand off to queries.                                   |
| `docs/guide/privacy.md`     | concept     | Privacy                        |    652 |         170 | Data in local stores, Scan, Report, private exports and caches. Exceptions for each API, publisher and network operation.                 |
| `docs/reference/index.md`   | reference   | Commands                       |    200 |         480 | Local, pack, usage, browser, fleet, modes and flags. Harness IDs and locations, readerly, environment and exit table. Keep usage anchors. |
| `docs/reference/queries.md` | reference   | Usage queries                  |    260 |         420 | Query IDs and coverage, thread, audit, date rules, tables and SQL.                                                                        |
| `docs/reference/config.md`  | reference   | Configuration                  |    140 |         105 | File path, example, defaults, flag precedence, invalid values and filtering after scan.                                                   |
| `docs/reference/rules.md`   | reference   | Rules                          |    300 |         990 | All 22 IDs, levels, thresholds, required evidence, skipped rules, exceptional triggers and edits. One empty fixes list.                   |
| `docs/reference/schemas.md` | reference   | Report and Scan                |    203 |         520 | Schema 1, optional fields, coverage, usage and typed fixes. Keep Scan anchor and schema links.                                            |
| `docs/agent.md`             | guide       | loadsheet agent instructions   |    570 |         335 | Self-contained hosted protocol with version, date, approval, setting keys, location and verification tables.                              |
| `README.md`                 | entry       | loadsheet                      |    233 |           0 | Banner, badges, invocation, safety, links, prompt and contributing checks.                                                                |

## Package READMEs and prompt link

Allow up to 970 words of prose and tables across these seven repository paths. Keep the one-line prompt identical in both READMEs and the guide.

| Page                           | Kind  | Title                | Budget | Table words | Holds                                                                        |
| ------------------------------ | ----- | -------------------- | -----: | ----------: | ---------------------------------------------------------------------------- |
| `docs/agent-prompt.md`         | entry | Agent prompt         |     12 |           0 | Direct link to the guide anchor.                                             |
| `packages/loadsheet/README.md` | entry | loadsheet            |    180 |           0 | Package entry, costs, caches, privacy, flags, hosted prompt and schema link. |
| `packages/core/README.md`      | entry | @loadsheet/core      |     48 |           0 | Browser-safe report construction and doctor summary.                         |
| `packages/harnesses/README.md` | entry | @loadsheet/harnesses |    313 |           0 | Adapters, private steps, trust and recovery, delivery, grouping.             |
| `packages/history/README.md`   | entry | @loadsheet/history   |    235 |          70 | Separate private exporter, runtime, rows, flags, access and library range.   |
| `packages/kit/README.md`       | entry | @loadsheet/kit       |     45 |           0 | Scan support, disk entry, separate message reader and privacy link.          |
| `packages/schema/README.md`    | entry | @loadsheet/schema    |     44 |           0 | Types, validators and JSON imports.                                          |

## What to leave out

Keep internal types, test fixtures and repeated diagnostics in the source. Link to the tools that own external setup. Omit timing estimates and predictions about provider behavior. Keep the conditions that change what a command reads, writes or sends.
