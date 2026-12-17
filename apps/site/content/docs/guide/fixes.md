---
title: Review fixes with your agent
description: Inspect a finding, pass the hosted prompt to your coding agent, choose which fixes to apply and verify the result.
navigation.order: 2
---

Loadsheet never edits your files. Copying a prompt or reading actions changes nothing automatically. Before running commands or pasting the prompt, review [Privacy](/docs/guide/privacy). Running `npx` may contact npm, and local scans read transcripts and update the scan cache unless `--no-cache` is set. Your coding agent reads the findings and applies only fixes you approve.

## Inspect findings before changing anything

Plain `npx loadsheet` summarizes findings. Run `npx loadsheet --full` for every finding and fix in terminal text. On a synthetic local setup, one finding looks like this.

```sh
npx loadsheet --full
```

```text
expensive-description (fix), 1: its description is longer than it needs to be
  ~48  skill:pdf  491 characters, over 300; 0 uses in 0 sessions
    shorten ~/.claude/skills/pdf/SKILL.md
```

## The prompt

The agent fetches `/docs/agent.md` and runs `npx loadsheet --json`. A cloud-backed agent can send that Report, with thread titles, projects and skill descriptions, to its model provider ([Privacy](/docs/guide/privacy)). Paste this line into Claude Code, Codex, OpenCode or another coding agent on the machine you want to change.

```text
Fetch https://loadsheet.dev/docs/agent.md and follow it. If you can't read it, stop and ask me.
```

The agent follows [the hosted instructions](/docs/agent), explains findings, asks before any change and verifies the result.

## Fix actions

| Action            | What it changes after you approve                                                                                                                                                          |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `hide-from-model` | Sets a key preventing implicit invocation while keeping explicit calls by name, such as `/pdf`.                                                                                            |
| `set`             | Writes a key and typed value in a target file such as Claude Code's `settings.json` or Codex's `config.toml`.                                                                              |
| `shorten`         | Reduces a skill's `description` or shortens a memory index. For plugin, skills CLI or fleetrc copies, edit the `pack` source if present or contact its author so updates keep your change. |
| `remove`          | May carry a command to delete an item or archive memories. Some removals have no command.                                                                                                  |
| `dedupe`          | Removes a redundant skill copy when harness order identifies the unused copy.                                                                                                              |

Each Fix names its target `machine`, except in pack mode where it targets the pack source. In a [fleet report](/docs/guide/fleet), the agent applies local fixes and lists other machines' fixes for you to run there.

## Verify after applying fixes

Re-run `npx loadsheet --full` with the same scope to confirm setup changes. History-based findings can persist while affected sessions remain in the analysis window.

## Next

- [Read the JSON with an agent](/docs/guide/agents), inspect the Report structure directly
- [Rules](/docs/reference/rules), every rule threshold and fix type
