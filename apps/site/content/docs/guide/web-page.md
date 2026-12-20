---
title: Open the Report in a browser
description: Serve a local Report or Wrapped on loopback, build static HTML files and understand what Share removes.
navigation.order: 4
---

The browser view renders the CLI Report as a setup map, item table, usage, Activity timeline of recent request runs and fixes. Pick a mode by audience. Loopback servers stay on `127.0.0.1`, `build` writes private HTML files and Share creates a filtered URL.

## Serve locally with `--ui` or `wrapped`

Running `npx` may contact npm, and scanning local transcripts updates the scan cache unless `--no-cache` is set ([Privacy](/docs/guide/privacy)). Running `npx loadsheet --ui` serves the report from memory on `127.0.0.1` until `Ctrl+C`, writing no HTML page to disk. It picks a free port unless `--port <n>` is set.

```sh
npx loadsheet --ui
```

```text [Output]
Serving the report at http://127.0.0.1:41389/ (Ctrl+C stops it)
```

Ports vary, and stdout proves listening only. Stop each server with `SIGINT` or `SIGTERM` (exit `0`) before starting another. To block DNS rebinding, the server checks for one `Host` matching `127.0.0.1` or `localhost` and the bound port.

For its Skills page, the loopback server can return local skill files via `skill-files.json`. Those bodies stay out of Reports, caches, JSON, [fleet scans](/docs/guide/fleet), share links and builds.

Wrapped turns recent usage into a slide story and is linked from the local report bar when token usage exists. Its share card holds totals with no project names or thread titles.

```sh
npx loadsheet wrapped
```

```text [Output]
Serving your Wrapped at http://127.0.0.1:40903/#/wrapped (Ctrl+C stops it)
```

## Write a static folder with `build`

Command `build` embeds the full private Report in `index.html`, so keep the folder private before hosting. It writes to `./loadsheet-report` or `--out <folder>`.

```sh
npx loadsheet build --out loadsheet-report
```

```text [Output]
Wrote the report to loadsheet-report/index.html
```

Open `index.html` directly or host the folder with its assets. It accepts missing or empty folders and validates `.loadsheet-build` before replacing recorded files. Conflicting user files stop with exit `2` before changes. It refuses symlinks for `.loadsheet-build` and target paths, writing or deleting through no link.

All three forms (`--ui`, `wrapped` and `build`) forward report flags, such as `npx loadsheet --ui --days 7 --harness codex` and `npx loadsheet build https://github.com/mattpocock/skills` (which fetches a public GitHub archive), and reject `--scan`.

## Share a filtered link

Share puts a compressed, filtered Report after `#` on `https://loadsheet.dev/`. Browsers omit fragments from server requests, while link recipients read what remains. Filtering with `shareableReport` drops descriptions, all usage including titles, backfill, custom settings paths and edits, and other private fields.

## Next

- [Privacy](/docs/guide/privacy), filter and storage boundaries
- [Commands](/docs/reference), `build --json` and `--port`
