---
title: Commands
description: Reference for loadsheet CLI commands, modes, flags, harness IDs, environment overrides and exit codes.
navigation.title: Commands
---

Local commands read harnesses and transcripts here without uploading them. Running `npx` may contact npm, `--fleet` uses SSH, `--github` calls `gh`, and GitHub URLs fetch public archives ([Privacy](/docs/guide/privacy)).

```sh
npx loadsheet [options]                         # local Report
npx loadsheet <harness> [--all] [options]       # one harness item by item
npx loadsheet usage [options]                   # sessions, compactions and tokens
npx loadsheet usage query [<id>] [options]      # named query or experimental SQL
npx loadsheet usage thread <match> [options]    # one thread's cost and tools
npx loadsheet usage audit [options]             # every named query with coverage
npx loadsheet <dir | GitHub URL> [options]      # weigh a pack without usage
npx loadsheet --ui [--port <n>] [options]       # serve Report on 127.0.0.1
npx loadsheet wrapped [--port <n>] [options]    # serve Report open at Wrapped
npx loadsheet build [--out <dir>] [options]     # write static HTML Report
```

Positional `<harness>` accepts an ID or its first dash-separated part (`claude`), rejecting `--harness` with `Name the harness once: loadsheet <breakdown> reads only it`. Pass a folder (`npx loadsheet ./skills`) or GitHub URL to weigh a pack without usage ([Packs](/docs/guide/packs)).

Command `loadsheet usage` rejects `--all`, accepts `--full` to lift its output budget, uses Report and Scan formats for `--json` and `--scan`, and lets `--days` bound usage history ([Usage](/docs/guide/usage)). Flag `-h`/`--help` prints usage and options including `<harness>`, `--github`, `--all` and `--full` without readerly's output-shaping flags, and `-v`/`--version` prints the version.

```sh
npx loadsheet --version
```

```text [Output]
0.4.2
```

## usage query

Lists or runs local named queries and experimental `--sql` ([Usage queries](/docs/reference/queries)).

## usage thread

Inspects one local thread's cost, tokens, subagents, delegates, tools, wakes and pull requests ([Usage queries](/docs/reference/queries#usage-thread)).

## usage audit

Runs every named query on one local scan with join coverage ([Usage queries](/docs/reference/queries#usage-audit)).

## Options

Flags override `config.json`, with `--ignore` appending ([Configuration](/docs/reference/config)). Repeatable: `--harness`, `--ignore`, `--rule`, `--via`, `--exclude-via`.

| Scan or report flag      | Default  | Behavior                                                                                                                                                  |
| ------------------------ | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--days <n>`             | `30`     | Whole number `>= 1` (`--days 7`). Bounds the window while usage keeps all days, except with `usage`.                                                      |
| `--harness <id>`         | all      | Filters [sheets](/docs/guide/reading), coverage, usage and findings (packs take one, default `claude-code`). Scans read all harnesses for removal checks. |
| `--ignore <kind:name>`   | `[]`     | Appends to `ignore` (`--ignore skill:pdf`).                                                                                                               |
| `--rule <id>=off\|on`    | enabled  | Disables or enables a rule ([Rules](/docs/reference/rules)).                                                                                              |
| `--rule <id>.<opt>=<n>`  | per rule | Sets a threshold (`--rule dead-skill.minSessions=40`).                                                                                                    |
| `--via`, `--exclude-via` | `[]`     | Includes or excludes Report sessions by [entrypoint](/docs/guide/usage) `<name>`.                                                                         |
| `--config <path>`        | default  | Reads an alternate config file.                                                                                                                           |
| `--no-cache`             | off      | Reads transcripts in full with no cache or snapshot.                                                                                                      |
| `--github`               | off      | Calls `gh` to refresh T3-linked pull request states and commits in cache.                                                                                 |
| `--fleet[=<hosts>]`      | off      | Combines SSH host Scans ([Fleet](/docs/guide/fleet)).                                                                                                     |
| `--timeout <seconds>`    | `300`    | Per-host `--fleet` limit (`1` to `86400`).                                                                                                                |
| `--all`                  | off      | Lists every skill for positional `<harness>` (`npx loadsheet codex --all`).                                                                               |
| `--full`                 | off      | Prints findings and fixes in full, or lifts the `usage` budget.                                                                                           |
| `--scan`                 | off      | Prints this machine's [Scan](/docs/reference/schemas#scan) JSON. With `--fleet`, fails with `--scan prints this machine's Scan; it takes no --fleet`.     |

| Browser, build or output flag                   | Default                         | Behavior                                                                                                                                                                                                 |
| ----------------------------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--no-open`                                     | off                             | Stops browser auto-open while still allowing the linked snapshot. Auto-open runs only for local terminal text without `SSH_CONNECTION`, `SSH_TTY`, pipes, CI, agents or `--json`.                        |
| `--port <n>`, `--out <dir>`                     | free port, `./loadsheet-report` | Port `1`–`65535` for `--ui`/`wrapped` ([Browser](/docs/guide/web-page)), folder for `build`. Dash-prefixed values need `=`, else `<flag> takes a value; write one that starts with - as <flag>=<value>`. |
| `build --json` / `--format json`                | text                            | Prints JSON with `path`: cwd-relative under home when possible, else home-relative with `"relativeTo":"home"` across drives.                                                                             |
| `--json`                                        | off                             | Prints [Report](/docs/reference/schemas) on stdout and notes on stderr. Failures emit `schema`, `status` and `error` on stdout.                                                                          |
| `--format <value>`                              | auto                            | Output format (`text`, `agent`, `json`, `jsonl`), rejecting invalid values with `--format <value> is not a format`.                                                                                      |
| `--max-chars <n>`                               | auto                            | Output character budget, rejecting `0` with `--max-chars 0 is not a positive integer`.                                                                                                                   |
| `--color`, `--no-color`, `--verbose`, `--quiet` | auto                            | Output color (with `NO_COLOR`) and verbosity flags.                                                                                                                                                      |

```sh
npx loadsheet --bad-flag --json
```

```json [Output]
{
  "schema": "loadsheet.run/v1",
  "status": "failed",
  "error": {
    "fix": "Run `loadsheet --help` for the options.",
    "message": "Unknown option '--bad-flag'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- \"--bad-flag\""
  }
}
```

## Harnesses

| Harness ID                                                             | Agent and notes                                                                                                                                                                      |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `claude-code`, `codex`, `grok`, `opencode`, `cursor`, `gemini`, `kiro` | Claude Code, Codex, Grok, OpenCode, Cursor, Gemini, Kiro.                                                                                                                            |
| `copilot`, `copilot-chat`                                              | GitHub Copilot CLI and Copilot Chat in VS Code.                                                                                                                                      |
| `pi`                                                                   | Pi. Reads `$PI_CODING_AGENT_SESSION_DIR` or `sessions` under `$PI_CODING_AGENT_DIR` (`~/.pi/agent/sessions`) for sessions, turns, models, tokens and tool calls.                     |
| `windsurf`                                                             | Windsurf global config (`~/.codeium/windsurf`, plus shared `~/.agents/skills`, and `~/.claude/skills` unless disabled), excluding Devin Local's own config and conversation history. |

## Environment

| Variable                                              | Effect                                                                                                            |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `XDG_STATE_HOME` | Override config (`loadsheet/config.json` if absolute), cache (`loadsheet`), fleetrc hosts (`fleetrc/hosts.json`). |
| `LOADSHEET_FLEET_COMMAND`, `LOADSHEET_WEB_DIR`        | Override remote `--fleet` command and web assets folder.                                                          |
| `NO_COLOR`, `SSH_CONNECTION`, `SSH_TTY`               | Disable color and suppress auto-open.                                                                             |
| `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_PROJECT_DIR_NAME`   | Override `~/.claude`. With `CLAUDE_CONFIG_DIR`, sets the current project's memory folder name.                    |
| `CODEX_HOME`, `GEMINI_CLI_HOME`, `GROK_HOME`          | Override `~/.codex`, the home base for Gemini CLI (`.gemini` and `.agents/skills` live inside it), and `~/.grok`. |
| `COPILOT_HOME`, `COPILOT_SKILLS_DIRS`                 | Override Copilot root and add skill folders.                                                                      |
| `PI_CODING_AGENT_DIR`, `PI_CODING_AGENT_SESSION_DIR`  | Override `~/.pi/agent` and Pi's `sessions` folder.                                                                |

## Exit codes

| Code | Meaning                                                                                                                       |
| ---- | ----------------------------------------------------------------------------------------------------------------------------- |
| `0`  | Printed output regardless of findings or unreachable fleet machines.                                                          |
| `1`  | Local scan failure, server error, unavailable UI, unreadable web assets, or unmatched or ambiguous `usage thread`.            |
| `2`  | Bad flags or pack target, refused `--sql`, unreadable or invalid config, unreadable build destination or unowned build files. |
