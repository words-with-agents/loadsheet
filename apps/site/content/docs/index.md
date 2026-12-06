---
title: What loadsheet measures
description: loadsheet reports which skills, instruction files and MCP servers cost your coding agents context without being used.
---

Every session of a coding agent starts with text you never typed. The harness lists each installed skill with its description, loads `AGENTS.md` and `CLAUDE.md`, and describes the tools of each MCP server. All of it counts against the model's context window before your first message.

loadsheet reads your agents' session transcripts on your own machine and answers two questions for each piece of that context:

- How many tokens does it add to every session?
- Did the agent use it in the sessions it read?

It then lists what to cut or fix, with the exact change for each. It never edits your files. Your agent applies the fixes you accept.

## What it reads

| Item              | What loadsheet reports                                                                           |
| ----------------- | ------------------------------------------------------------------------------------------------ |
| Skills            | Tokens of the listing entry, sessions that listed it, times the model or you invoked it          |
| Instruction files | Tokens of each `AGENTS.md`, `CLAUDE.md` or memory file, and the share of sessions that loaded it |
| MCP servers       | Tokens of their tool list, and how often a session called them                                   |
| Subagents         | Tokens of their listing entry, and how often they ran                                            |

It reads Claude Code, Codex, Grok, the GitHub Copilot CLI, Copilot Chat in VS Code, Pi, OpenCode, Cursor, Gemini, Kiro and Windsurf. Each report says what it could see for each harness. The Windsurf sheet is inventory-only: it covers Windsurf's global configuration in `~/.codeium/windsurf`, not the native configuration of Devin Local. Pi's sessions count from its session files in `~/.pi/agent/sessions` (or `$PI_CODING_AGENT_SESSION_DIR`): sessions, turns, models, tokens and tool calls. See [Read the report](/docs/guide/reading).

## Start

```sh
npx loadsheet
```

[Install and first run](/docs/guide) has the rest. To weigh a skill pack before you install it, see [Weigh a skill pack](/docs/guide/packs).
