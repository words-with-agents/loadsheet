---
title: What loadsheet measures
description: Measure how much context skills, instruction files, MCP servers and subagents add to coding agent sessions, and see what gets used.
---

A coding agent harness can put instructions, skill listings, MCP tool lists and subagents into context before your first message. A Report summarizes what that setup costs and what sessions used. Start with [Weigh one skill](/docs/guide) to weigh one folder without scanning transcripts.

A local scan reads coding agents' transcripts on their machine without editing your setup. Running `npx` may contact npm, and without `--no-cache` it writes a scan cache and private HTML snapshot ([Privacy](/docs/guide/privacy)). Run `npx loadsheet` to inspect this machine. Some installed skills are hidden or listed without descriptions, so listing cost applies only to sessions receiving them.

- Skills: sessions listing each skill, with model and user invocations separate where known.
- Instructions: `AGENTS.md` and `CLAUDE.md` text cost and the fraction of sessions loading them.
- MCP servers: estimated listed context from sessions where available and recorded uses.
- Subagents: name and description cost with invocation counts where available.

A finding is an issue a rule flags. A Fix is a concrete edit or command to resolve it. Findings describe possible fixes and can supply exact commands, or carry an empty `fixes` array. Your agent applies only accepted fixes.

## Limits

Use provider billing for exact API spend. Some harnesses lack full transcript evidence of use.

## Next

- [Weigh one skill](/docs/guide), one folder
- [Read your first Report](/docs/guide/reading), local scan
- [Check a pack before installing](/docs/guide/packs), weigh a skills folder or GitHub repository
- [Commands](/docs/reference), flags and harnesses
