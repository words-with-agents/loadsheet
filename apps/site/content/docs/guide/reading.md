---
title: Read your first Report
description: Scan your local transcripts, compare the brief summary and expanded bars, inspect one harness and read full findings.
navigation.order: 1
---

A local scan reads transcripts here without uploading them. Without `--no-cache`, it writes a scan cache and private HTML snapshot, and opens the snapshot in a local non-SSH terminal unless `--no-open` is set. Running `npx` may contact npm ([Privacy](/docs/guide/privacy)).

This covers current setup, separate from [usage history](/docs/guide/usage). Examples use a synthetic setup.

## Scan this machine

```sh
npx loadsheet
```

By default, rules cover a `30`-day UTC window, including today. Cold scans read all transcripts, including older history. Later scans reuse unchanged entries and read appended data, while rewritten files or invalidated caches re-read in full. In non-quiet text mode, scans over `2` seconds print `Reading your agents' past chats, on this machine only` on stderr unless `--scan` is set.

With a snapshot, `npx loadsheet` prints a brief overview for harnesses with sessions, or explains when no chats were found in the window. It ends with the snapshot path (and an agent prompt when edits exist), omitted from the excerpt below. Failed writes warn `Cannot write the report's web page.`.

```text
loadsheet 0.4.2

Claude Code  1.0k tokens · 1% context window
Codex        16 tokens · 0% context window; the harness's own is unknown

You can save 48 tokens per Claude Code chat; 48 a month.
```

Starting tokens show as a share of the context window, using `200000` tokens when the window is unknown. Summary views can point to exact edits even without token-savings estimates. Brief views can also suggest per-harness breakdowns when findings need your decision.

## Expanded bars and Breakdown

Pass `--no-cache` to skip the snapshot and show bars, the `Breakdown` savings table and follow-up commands.

```sh
npx loadsheet --no-cache
```

```text [Output]
loadsheet 0.4.2

Learn what you send to Claude Code and Codex with the first message of every chat.

Claude Code  1.0k tokens · 1% context window
████████████████████████████████████████░░░░░░░░░░░░░░░░░░░░ 100% free (199.0k)
■ built-in 0.9k  ■ skills 0.1k (2 skills)

Codex        16 tokens · 0% context window; the harness's own is unknown
█░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░ free space unknown
■ skills <0.1k (1 skill)

Breakdown                                       saved per chat   a month
  Claude Code  shorten 1 skill description over 300 chars  −48       −48

More detail    npx loadsheet claude   npx loadsheet codex
As a web page  npx loadsheet --ui
Apply fixes    ask your agent to run npx loadsheet --json; it gets the exact edits
```

Bars split `built-in`, `instructions`, `skills`, `MCP` and `agents`. Built-in covers the system prompt and built-in tools, starting tokens minus your setup. Skill counts exclude zero-token entries. The heaviest bar fills `40` of `60` cells, scaling others to match. Without measured starting tokens, free space is unknown unless your setup fills the window. With no installed lines and nothing to cut, the summary states that added skills, MCP servers and instruction files will appear. With installed lines and no cuts, it reports nothing to cut.

Breakdown groups setup fixes by kind with per-chat savings. Monthly savings count affected chats by harness and machine, excluding project installs and uncertain scope. Multi-rule skills count once in total savings. Row `Needs your OK` picks the biggest decision saving, such as disabling a plugin, which also disables its hooks and commands. Row `Behaviour` reports oversized subagents and pull-request wakes without edits. Post-link PR spend totals all joined threads in affected harnesses, including unwoken ones, without a savings estimate. Only expanded views list every harness command and `npx loadsheet --ui`.

## One harness and full text

A sheet is a harness's item table. Each token estimate rounds listed characters divided by `4`. Exposure is the session share listing an item, and use counts invocations. Project memory indexes have statistics and rules, not per-memory sheet lines with exposure shares.

Run `npx loadsheet claude` or `claude-code` for Claude Code. Any `npx loadsheet <harness>` shows items when sessions exist and explains when none do.

```sh
npx loadsheet claude
```

```text
skills · 2 listed                     0.1k     uses
  used, heaviest first
  footer                                 8        1

  never used in 30 days, heaviest first
  pdf                                 0.1k    never

Fixes
     −48  shorten 1 skill description over 300 chars
          ~/.claude/skills/<name>/SKILL.md
```

Per-harness breakdowns list instruction file costs, plus skill, MCP and agent costs with use or call counts. Skills sort heaviest first in used and never-used groups, showing up to `5` used and `4` unused initially. Pass `--all` for all skills ([Commands](/docs/reference)). Label `hide` marks unused skills with a `dead-skill` or `dead-pack` fix. Section `Fixes` shows up to two places per group using `<name>`.

Run `npx loadsheet --full` for heaviest lines, coverage, findings, skipped rules and each fix's action, path, command or setting value. Coverage grades each harness and machine signal as `exact` (direct), `inferred` (indirect) or `none`.

## Next

- [Review fixes](/docs/guide/fixes), approve edits
- [Browser view](/docs/guide/web-page), open locally
- [Trace usage](/docs/guide/usage), inspect history
- [Rules](/docs/reference/rules), thresholds
