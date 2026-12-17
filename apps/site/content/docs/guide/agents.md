---
title: Read the JSON with an agent
description: Run loadsheet in JSON mode from a coding agent, verify the schema, weigh packs and guard what reaches a model provider.
navigation.order: 3
---

Agent integration uses CLI JSON, with no skill or MCP server. Running `npx` may contact npm, and local scans read transcripts and update the scan cache unless `--no-cache` is set. A cloud-backed agent may forward command output to its model provider, so review [Privacy](/docs/guide/privacy) before scanning.

The home page prompt requests a context-cost and unused-items review and waits for approval. For fixes, copy the prompt in [Review fixes](/docs/guide/fixes#the-prompt), which fetches [`/docs/agent.md`](/docs/agent.md).

## Schema and findings

A local Report holds one sheet per included harness with an install, item or session, plus `findings` with `evidence` and `fixes` ([Report and Scan](/docs/reference/schemas)). Verify `schema` equals `1` and skip unknown rule IDs because newer releases can add them. Check stdout with `jq`.

```sh
npx loadsheet --json | jq .schema
```

```text [Output]
1
```

Read finding fields with `jq`. On a synthetic setup, the first finding is below.

```sh
npx loadsheet --json | jq '.findings[] | {rule, item, evidence, fixes}'
```

```text
{
  "rule": "expensive-description",
  "item": "skill:pdf",
  "evidence": {
    "listedChars": 491,
    "maxChars": 300,
    "sessions": 0,
    "uses": 0,
    "tokensPerUse": 0
  },
  "fixes": [
    {
      "machine": "laptop",
      "action": "shorten",
      "path": "~/.claude/skills/pdf/SKILL.md",
      "harnesses": [
        "claude-code"
      ]
    }
  ]
}
```

## Weigh packs and run queries

If the GitHub pack is accessible, `--json` returns a Report with `mode: "pack"` and per-item token estimates.

```sh
npx loadsheet https://github.com/mattpocock/skills --json
```

Run a named query with `--json` for structured results.

```sh
npx loadsheet usage query skill-weight --json
```

Local queries upload nothing, though a cloud-backed agent can forward stdout to its provider.

## Project AGENTS.md rule

Append this section to `AGENTS.md` without overwriting existing rules. The agent inspects `findings` first and waits for acceptance before editing any reported file.

```md [AGENTS.md]
## Context cost

Before adding a skill, an MCP server or an instruction file, run `npx loadsheet --json` and read `findings`. Never change a file loadsheet reports until I accept the fix.
```

## Next

- [Report and Scan](/docs/reference/schemas), schema 1 fields
- [Usage queries](/docs/reference/queries), query IDs and SQL
- [Check a pack before installing](/docs/guide/packs), pack limits
