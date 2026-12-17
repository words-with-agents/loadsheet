---
title: What loadsheet measures
description: Measure how much context skills, instruction files, MCP servers and subagents add to coding agent sessions, and see what gets used.
---

A coding agent harness puts instructions, skill listings, MCP tool lists and subagents into context before your first message. Start with [Weigh one skill](/docs/guide) for one folder, or run `npx loadsheet` for a local Report.

A scan reads coding agents' transcripts on their machine without editing your setup. Some installed skills are hidden or lack descriptions, so listing cost applies only to sessions receiving them.

- Skills: sessions listing each skill, with model and user invocations separate where known.
- Instructions: `AGENTS.md` and `CLAUDE.md` text cost and the fraction of sessions loading them.
- MCP servers: estimated listed context from sessions where available and recorded uses.
- Subagents: name and description cost with invocation counts where available.

Each finding describes a Fix and can supply exact commands. A finding can have an empty `fixes` array. Your agent applies only accepted fixes.

## Limits

Use provider billing for exact API spend. Some harnesses lack full transcript evidence of use.

## Next

- [Weigh one skill](/docs/guide), one folder
- [Read your first Report](/docs/guide/reading), local scan
- [Check a pack before installing](/docs/guide/packs), weigh a pack
- [Commands](/docs/reference), flags and harnesses
