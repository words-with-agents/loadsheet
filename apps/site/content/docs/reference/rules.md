---
title: Rules
description: All 22 loadsheet rules, their finding levels, default thresholds, required signals, special conditions and pack behavior.
navigation.order: 3
---

Loadsheet enables `22` rules by default to check eligible sheets for findings. Level `cut` recommends removing context, `fix` recommends changing an item or setting, and `info` reports an observation without edits.

Rules lacking a required signal appear in `skipped` with `missing-signal` and the missing signal, while insufficient history reports `not-enough-data`. Override thresholds with `--rule <id>.<option>=<n>`, toggle with `--rule <id>=off` or `=on`, or edit `rules` in [Configuration](/docs/reference/config).

Running `npx loadsheet --json` scans local transcripts without uploading them, though `npx` may contact npm ([Privacy](/docs/guide/privacy)). A finding can carry an empty `fixes` array. On a synthetic fixture with malformed YAML frontmatter in a Codex skill folder, `unparsed-frontmatter` returns no automatic fixes.

```sh
npx loadsheet --json | jq '.findings[] | select(.rule == "unparsed-frontmatter")'
```

```json [Output]
{
  "id": "unparsed-frontmatter:skill:broken-codex",
  "rule": "unparsed-frontmatter",
  "level": "fix",
  "item": "skill:broken-codex",
  "where": [
    {
      "machine": "laptop",
      "harness": "codex"
    }
  ],
  "frontmatterFiles": [
    {
      "machine": "laptop",
      "harness": "codex",
      "path": "~/.codex/skills/broken-codex",
      "status": "invalid"
    }
  ],
  "evidence": {
    "files": 1,
    "invalid": 1
  },
  "fixes": []
}
```

## Skills and files

| Rule                    | Level           | Defaults                             | Trigger and exceptions                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------- | --------------- | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dead-skill`            | `cut`           | `minSessions` `20`, `minDays` `14`   | Still-listed skill with at least `minSessions` listings over `minDays` of history and no model or user use.                                                                                                                                                                                                                                                                                                                |
| `dead-pack`             | `cut`           | `minSkills` `5`                      | Unused pack with at least `minSkills` dead skills, replacing covered skill findings with one finding.                                                                                                                                                                                                                                                                                                                      |
| `invisible-skill`       | `fix`           | `minSessions` `5`, `bareShare` `0.5` | Omitted descriptions in at least `bareShare` (inclusive, `0` to `1`) of at least `minSessions` listings.                                                                                                                                                                                                                                                                                                                   |
| `manual-only`           | `fix`           | `minUserUses` `3`                    | Model-invocable skill used at least `minUserUses` times by you and never by the model. Hiding saves its listing and keeps `/name`.                                                                                                                                                                                                                                                                                         |
| `expensive-description` | `fix`           | `maxChars` `300`                     | Skill listing entry above `maxChars`.                                                                                                                                                                                                                                                                                                                                                                                      |
| `duplicate`             | `fix`           | none                                 | Two copies loaded by one harness on one machine with different sources or contents.                                                                                                                                                                                                                                                                                                                                        |
| `harness-mismatch`      | `fix`           | `minSessions` `1`                    | Skill paths loaded only by harnesses with fewer than `minSessions` sessions on that machine. Harnesses without session counts count as used.                                                                                                                                                                                                                                                                               |
| `drift`                 | `fix`           | none                                 | Fleet mode only. Different digest sets for one skill across machines.                                                                                                                                                                                                                                                                                                                                                      |
| `heavy-instructions`    | `info`          | `maxChars` `12000`                   | Instruction file over `maxChars`, adding context on every load.                                                                                                                                                                                                                                                                                                                                                            |
| `dated-prompt`          | `info`          | `minPressure` `3`                    | Skill or instruction file with at least `minPressure` pressure signals, or any scaffold or fossil, from Claude Code prompt audit group 1 outside code blocks and inline code. Reports item and three counts without matched text or fix.                                                                                                                                                                                   |
| `missing-reference`     | `fix`           | none                                 | Missing relative Markdown links and images from a skill or instruction folder (`[guide](references/guide.md)`). Uses first definition per reference label and skips inline code, URLs, anchors, absolute/`~` paths, globs, placeholders (`<name>`, `{name}`) and paths leaving root. Reports file and count only, under `Manual review` locally.                                                                           |
| `unparsed-frontmatter`  | `fix` or `info` | none                                 | Retries strict skill/subagent YAML by quoting top-level plain values with `: ` (`description: Use for X: Y`). Returns `info` if retry parses, else `fix`: Claude Code can fall back to folder and first body line while Codex skips the skill (machine scans record rejected Codex skills by folder apart from installs). Local findings list paths, machines and harnesses without raw YAML, and sharing drops locations. |
| `dead-override`         | `info`          | none                                 | Compares Claude Code `skillOverrides` with installed or observed skills. Plugin skills match by `plugin:name` and bare name. Bundled skills and built-in commands (`simplify`, `verify`) count even with `disableBundledSkills`. Check before removing disabled project skills.                                                                                                                                            |

| Dated-prompt group | Patterns counted outside code                                                                                                                                                                         |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pressure           | Uppercase `MUST`, `NEVER`, `ALWAYS`, `CRITICAL`, `IMPORTANT`, `!!`, `you tend to`, `don't be too …`, `be extra careful`, `demanding reader`.                                                          |
| Scaffolds          | `think step by step`, `take a deep breath`, `show your reasoning`, `<scratchpad>`, `<thinking>`, `<brainstorm>`, `don't overthink`, `every 5 tool calls`, `at most 50 words`.                         |
| Fossils            | `claude-3`, `don't narrate`, `no interim`, `before each tool call`, `never use bullets`, `fan out`, default delegation, `double-check`, `re-verify`, `you have 10 minutes`, `running out of context`. |

## Project memory

Both memory rules cover Claude Code auto memory in `~/.claude/projects/<project>/memory/MEMORY.md` and on-demand topic files. Loadsheet estimates index load from the first `200` lines or `25 KiB`. It counts files outside `archive/`, index lines, bytes and stale notes without storing note text or filenames. An on-disk index does not prove a session loaded it.

Inventory applies user settings and environment globally, and current-project settings to the resolved current memory folder. `autoMemoryEnabled: false` or `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` disables scanning, while `CLAUDE_CODE_DISABLE_AUTO_MEMORY=0` overrides it. The settings `env` block takes precedence over shell environment, and custom `autoMemoryDirectory` paths are excluded. Local fixes resolve the scanned folder without its home prefix, while recognized foreign-home folders lacking a direct folder digest stay inventory-only without fixes.

| Rule           | Level | Defaults                           | Trigger and exceptions                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------- | ----- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `heavy-memory` | `fix` | `maxLines` `30`, `maxChars` `4000` | Flags `MEMORY.md` over `maxLines` or `maxChars` for shortening. Indexes over the `1 MiB` read cap trigger by byte size without line or character counts.                                                                                                                                                                                                                                                                                   |
| `stale-memory` | `cut` | `minFiles` `1`                     | Flags at least `minFiles` eligible notes unchanged for `30` days with dated state: pull requests (`PR #12`, `pull/12`, `#123`), branch prefixes (`feat/`) or dates (`2026-11-01`). Eligible notes omit frontmatter or use simple top-level fields with no type or `type: project`, excluding indented values, misplaced keys and durable types (`feedback`, `user`, `reference`). Archives into `archive/` without overwriting collisions. |

## Prompt cache

| Rule            | Level           | Defaults       | Trigger and exceptions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------- | --------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cache-ttl`     | `fix` or `info` | none           | Checks Claude Code main chats per machine and entrypoint over the last `3` UTC days with `>= 1,000,000` cache-write tokens and `>= 50%` five-minute writes each day. Five-minute writes after a `5`-to-`60`-minute same-model pause estimate possible reuse without proving hits or savings. Returns `fix` when a change can be proposed and `info` otherwise: with reuse potential and a known settings path, proposes `promptCacheTtl: "1h"` unless already `1h`, also sets `FORCE_PROMPT_CACHING_5M` to `"0"` in `env` if it set lifetime, or sets `CLAUDE_CODE_PROMPT_CACHE_TTL` to `"1h"` in `env` if it set lifetime. See Claude Code's [cache lifetime](https://code.claude.com/docs/en/prompt-caching#cache-lifetime) docs. |
| `cache-off`     | `fix`           | none           | Fires per harness on a machine with `>= 10` main sessions, `>= 1,000,000` input plus cache-write tokens and no cache reads. Sets the disabling `DISABLE_PROMPT_CACHING` variable to `"0"` in settings `env`, else a gateway or proxy can block reuse with no fix.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `short-history` | `info` or `fix` | `minDays` `30` | Reports `info` when history is shorter than the lesser of `minDays` and the window. Raises to `fix` (`365` days) when Claude Code's `cleanupPeriodDays` caps retention.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

| Claude Code setting      | Variables and precedence                                                                                                                                               |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Main cache TTL           | `FORCE_PROMPT_CACHING_5M`, `CLAUDE_CODE_PROMPT_CACHE_TTL`, `promptCacheTtl`, `ENABLE_PROMPT_CACHING_1H`, in order.                                                     |
| Subagent cache TTL       | `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL` controls the subagent override.                                                                                                |
| Cache off and compaction | `DISABLE_PROMPT_CACHING` and `_[A-Z0-9]+` suffixes disable caching. `DISABLE_AUTO_COMPACT`, `DISABLE_COMPACT` and `CLAUDE_CODE_AUTO_COMPACT_WINDOW` govern compaction. |

## Observed usage

These rules judge counters from [Usage queries](/docs/reference/queries) over the report window.

| Rule                 | Level  | Defaults                                   | Trigger and exceptions                                                                                                                                                                                                                                                                                                                   |
| -------------------- | ------ | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `idle-mcp`           | `info` | `minSessions` `20`                         | MCP server listed in at least `minSessions` sessions with no calls.                                                                                                                                                                                                                                                                      |
| `heavy-skill`        | `info` | `maxChars` `6000`, `minLoads` `20`         | Skill body after frontmatter over `maxChars` with `>= minLoads` recorded model and user calls, no fix. Calls can include failed attempts and do not prove full body load. Only machines and harnesses with qualifying bodies count, ranked by body characters times loads summed across qualifying installs.                             |
| `oversized-subagent` | `info` | `maxContext` `100000`, `minRequests` `500` | Reports a type and model when mean input plus cache tokens exceed `maxContext` over `>= minRequests` requests. Large mean context identifies no file or setting to change. Ignore via `subagent:<type>`. Share links omit findings and subagent ignores because labels can come from transcripts.                                        |
| `pull-waiting`       | `info` | `maxWakes` `8`, `minThreads` `10`          | Reports once per harness when pull-update wakes per woken thread exceed `maxWakes` across `>= minThreads` threads, leaving monitoring changes to you. Threshold ignores post-link spend. Spend evidence comes only from joined threads, may span other days or entrypoints, and can drop on entrypoint filters or narrowed scan windows. |

A [skill pack](/docs/guide/packs) has no sessions, so only six rules run on it: `expensive-description`, `duplicate`, `heavy-instructions`, `dated-prompt`, `missing-reference` and `unparsed-frontmatter`.
