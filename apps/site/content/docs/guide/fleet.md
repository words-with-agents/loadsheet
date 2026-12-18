---
title: Compare your machines
description: Combine Scans from several machines over SSH with --fleet, handle offline hosts and sync skills with fleetrc.
navigation.order: 6
---

A fleet combines local and remote Scans into one Report before judging usage across machines. A Scan is one machine's JSON snapshot of coverage, items, sessions, usage and titles.

Before running `--fleet`, review [Privacy](/docs/guide/privacy) and note what crosses SSH. Contacted hosts return Scan JSON with counters, names, skill and subagent descriptions, usage and available thread titles. Report flags such as `--harness`, `--via` and `--exclude-via` do not narrow that Scan. Only named or recorded hosts run, and each needs Node.js and the remote command. By default, `npx` may contact npm and scans write a scan cache on each machine unless `--no-cache` is set.

## Choose hosts

Explicit comma-separated hosts via `--fleet box,vps` or `--fleet=box,vps` override fleetrc's list. Entries accept SSH hosts, `user@host`, `ssh://user@host:port` or Tailscale tags like `tag:servers`. Repeated lists deduplicate. Empty entries and SSH options fail before connecting.

```sh
npx loadsheet --fleet box,vps --no-cache
npx loadsheet --fleet box,tag:servers
```

Use `--fleet=<host>` if a host matches a harness or `usage`. Passing `--fleet=claude` targets host `claude`, while `--fleet claude` shows Claude for the default fleet. The same applies to `usage`.

Follow-up commands keep explicit hosts as `--fleet=<hosts>`, otherwise `--fleet`. Synthetic fixture lines are below.

```text
More detail    npx loadsheet claude --fleet=box,vps   npx loadsheet codex --fleet=box,vps
As a web page  npx loadsheet --ui --fleet=box,vps
```

## Remote runs and errors

Remote collection starts before the local scan and overlaps it. Over SSH, Loadsheet runs the local version and window, adding `--no-cache` when set and `usage` for bounded usage.

```sh
npx -y loadsheet@0.4.2 --scan --days 30
```

Set `LOADSHEET_FLEET_COMMAND` to replace `npx -y loadsheet@<version>`, split on whitespace. Option `--timeout <seconds>` takes `1` to `86400` and defaults to `300`.

Text mode logs the machine count to stdout and quiet text suppresses it. JSON mode writes it to stderr. Unreachable or failed hosts contribute no scan and appear in `machines` with `reachable: false` and `error` set to `offline`, `timed out`, `loadsheet failed there` or `sent no Scan`.

## Recorded hosts with fleetrc

Bare `--fleet` reads the active profile's `$XDG_STATE_HOME/fleetrc/hosts.json` or `~/.local/state/fleetrc/hosts.json` read-only, ignoring other profiles and one-off `--manifest` runs. A missing host list warns and reports locally. An empty recorded list reports locally without a warning. Failed lookup warns `Cannot find the fleet's hosts, so only this machine is read` and continues locally.

Running `npx fleetrc sync` fetches sources and links skills into agent folders while recording hosts. Run [fleetrc](https://www.npmjs.com/package/fleetrc) once to record hosts, or pass `--fleet a,b`. See [fleetrc on GitHub](https://github.com/words-with-agents/fleetrc).

## Next

- [Report and Scan](/docs/reference/schemas#scan), Scan fields
- [Rules](/docs/reference/rules), multi-machine `drift`
- [Privacy](/docs/guide/privacy), SSH disclosure
