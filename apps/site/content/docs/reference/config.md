---
title: Configuration
description: Set default loadsheet options and rule thresholds in config.json, override them with CLI flags and validate with config.v1.json.
navigation.order: 2
---

Filter settings shape Reports after local scans read all harnesses and sessions without uploading them. Setting `window` also bounds `--scan` and the sessions a scan counts ([Privacy](/docs/guide/privacy)).

Loadsheet reads `$XDG_CONFIG_HOME/loadsheet/config.json` if `XDG_CONFIG_HOME` is absolute, else `~/.config/loadsheet/config.json`, or `--config <path>`. Every field is optional, and a missing default file uses defaults.

```json [~/.config/loadsheet/config.json]
{
  "$schema": "https://loadsheet.dev/schema/config.v1.json",
  "window": 14,
  "harnesses": ["claude-code", "codex"],
  "via": { "exclude": ["sdk-ts"] },
  "ignore": ["skill:pdf", "mcp:github"],
  "rules": {
    "dead-skill": { "minSessions": 40 },
    "idle-mcp": false
  }
}
```

## Fields

An `ignore` entry excludes a `kind:name` item from rules, not [sheets](/docs/guide/reading).

| Field       | `Config` type                                          | Default                        | Effect and override                                                                                                                                |
| ----------- | ------------------------------------------------------ | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `$schema`   | `string`                                               | omitted                        | Published `$id` [loadsheet.dev/schema/config.v1.json](https://loadsheet.dev/schema/config.v1.json) for editor completion and validation (VS Code). |
| `window`    | `number`                                               | `30`                           | Positive integer days for sheets and rules while usage spans all days. `--days <n>` overrides (`usage --days` sets `config.usageWindow`).          |
| `harnesses` | `string[]`                                             | omitted                        | Reported harnesses while scans read all. `--harness <id>` replaces.                                                                                |
| `via`       | `{ include?: string[]; exclude?: string[] }`           | `{ include: [], exclude: [] }` | Post-scan [entrypoint](/docs/guide/usage) filters. `--via` and `--exclude-via` replace each alone.                                                 |
| `ignore`    | `string[]`                                             | `[]`                           | `kind:name` (`skill`, `instructions`, `mcp`, `subagent`, `memory`) hidden from rules only. `--ignore` appends.                                     |
| `rules`     | `{ [R in RuleId]?: false \| Partial<RuleOptions[R]> }` | all on                         | `false` disables, object sets thresholds ([Rules](/docs/reference/rules)). `--rule` applies in order, keeping other options.                       |

## Filtering

On a synthetic fixture without the sample `ignore` list, ignoring `skill:pdf` (description over `300` characters) drops its finding while keeping its sheet line. Both examples filter JSON with `jq`.

```sh
npx loadsheet --json | jq '{pdf: [.sheet[].lines[] | select(.item == "skill:pdf") | .item], findings: [.findings[] | select(.item == "skill:pdf") | .rule]}'
```

<!-- prettier-ignore -->
```json [Output]
{
  "pdf": [
    "skill:pdf"
  ],
  "findings": [
    "expensive-description"
  ]
}
```

```sh
npx loadsheet --ignore skill:pdf --json | jq '{pdf: [.sheet[].lines[] | select(.item == "skill:pdf") | .item], findings: [.findings[] | select(.item == "skill:pdf") | .rule]}'
```

<!-- prettier-ignore -->
```json [Output]
{
  "pdf": [
    "skill:pdf"
  ],
  "findings": []
}
```

## Validation

Invalid JSON exits `2` with `Config <path> is not JSON: <parser message>`, without necessarily naming a field. Invalid values exit `2` with `Config <path>: Invalid config` and issue paths. Reports store resolved settings under `config`, and `curl` with `jq` reads `$id` when reachable.

```sh
curl -s https://loadsheet.dev/schema/config.v1.json | jq -r '."$id"'
```
