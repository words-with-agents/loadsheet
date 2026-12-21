# @loadsheet/history

Separate CLI published on npm (bin `loadsheet-history`, Node.js `>=22.20.0`). It exports delivered user messages and each session's last agent reply from local Claude Code, Codex and Pi transcripts. Output is JSONL, oldest first.

**Privacy warning:** Exported rows hold your full private prompt and reply text. Protect the output and never treat it as a standard loadsheet Report. `loadsheet` never imports or runs `@loadsheet/history`.

Running `npx` may contact npm, while this exporter handles text locally without sending it to a service. On a synthetic local setup with one prompt and reply, this command writes a new file and notes completion on stderr (exit `0`).

```sh
npx @loadsheet/history --since 7d --out history.jsonl
```

```text
Wrote 1 prompts and 1 replies to history.jsonl.
```

Repeating the command on an existing path refuses to overwrite it, prints to stderr and exits `1`.

```sh
npx @loadsheet/history --since 7d --out history.jsonl
```

```text [Output]
✖ EEXIST: file already exists, open 'history.jsonl'
```

## Rows and options

Each JSONL line is one row. Undelivered messages, subagents, other agents, notifications, tool output and compactions are excluded.

| Field                      | Contents                                                                                                                                                                           |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `at`, `harness`, `project` | ISO timestamp, harness ID and session folder (`~/` under home).                                                                                                                    |
| `kind`, `text`             | User: `prompt`, typed `command` (`/name`, `!cmd`), `queued`. Agent: `reply` (last text per identified session or unidentified transcript in range). `text` holds the message text. |
| `thread`, `title`, `id`    | Hashed session ID or `unknown` (unidentified replies stay separate), optional T3 Code thread title, stable `id` for deduplication.                                                 |

| Flag               | Default                               | Behavior                                                 |
| ------------------ | ------------------------------------- | -------------------------------------------------------- |
| `--since`          | `7d`                                  | Start: durations (`30d`, `12h`) or dates (`2026-11-01`). |
| `--until`          | now                                   | End, in the same formats.                                |
| `--out`            | terminal `history.jsonl`, pipe stdout | New file or `-` for stdout. Existing files exit `1`.     |
| `-v`, `--version`  | off                                   | Prints version and exits `0`.                            |
| `-h`, `--help`     | off                                   | Prints usage and exits `0`.                              |
| `--json`, `--full` | off                                   | Diagnostics on stderr while stdout stays JSONL.          |

Created files request POSIX mode `0600`. Redirecting stdout leaves permissions and replacement to your shell. Early pipe close (`EPIPE`) is not failure. Long spans may take minutes because candidate transcript files are read from the start.

## Library API

Call `await readHistory({ place, since, until })` for sorted `HistoryRow[]` in memory. Pass `place` as `{ home, env, cwd? }`, such as `{ home: os.homedir(), env: process.env, cwd: process.cwd() }`. It accepts `since` and optional `until` as `Date` or epoch milliseconds over `[since, until)`, plus custom `formats` replacing the three default readers. See [Privacy](https://loadsheet.dev/docs/guide/privacy) and [loadsheet](https://github.com/words-with-agents/loadsheet).

MIT licensed.
