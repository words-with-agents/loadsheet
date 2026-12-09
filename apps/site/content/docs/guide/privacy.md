---
title: Privacy
description: What loadsheet reads, what it keeps in its cache, and what leaves your machine.
navigation.order: 6
---

loadsheet runs on your machine. It reads your agents' transcripts there and sends nothing anywhere unless you ask it to.

## What a Report holds

A Report, and the Scan each machine sends with `--fleet`, holds counters and names: how many sessions listed an item, how often it was invoked, its size, its path relative to your home folder. It also holds each skill's and subagent's description, the text the harness lists for it.

Its `usage` counts sessions, compactions and tokens per day, harness, entrypoint, model and project. A project is named by its git remote, such as `acme/web`, or else by its folder, such as `~/work/site`. Its `threads` count each conversation's requests and tokens per day, keyed by a hash of its id, so `loadsheet usage` can list your heaviest threads, and `titles` names them: the title you gave a Claude Code session with `/rename` (else the one Claude Code wrote), Codex's thread name, T3 Code's thread title, or the name you gave a Pi session with `/name`, cut to 120 characters. Its `activity` keeps when each thread and each of its subagents made requests in the last 3 days, as runs of minutes with a request count, and `agents` names a subagent's type, such as `Explore`, and which subagent opened it, as a hash; never the task you gave it. Those names and titles are yours, like the descriptions. `loadsheet usage` and its web page print them, and the web page's Activity view draws the runs on a timeline. To name a folder's project, loadsheet reads the git config of the folder a session ran in, and Claude Code's `~/.claude.json` for folders that no longer exist.

It reads settings too, such as Claude Code's `settings.json` and `~/.codex/config.toml`, and keeps only what they mean: a cache lifetime of `1h` and which setting set it, the days transcripts are kept. Never a setting's text or a variable's value.

These stay out of every Report and Scan:

- transcript text other than thread titles and subagent types, and the input and output of every tool call
- the bodies of skills and instruction files, of which it keeps sizes, how many dated prompt patterns each holds and how many relative paths it names that are missing, and the text and file names of Claude Code's project memories, of which it keeps counts alone
- session ids: a thread is known by a hash of its id
- environment variables
- absolute paths under your home folder, which become `~/...`

## What it writes

loadsheet edits none of your files. It writes its scan cache to `~/.cache/loadsheet`, or `$XDG_CACHE_HOME/loadsheet`. The cache holds counters keyed by a salted hash of each transcript's path. It also holds thread titles, subagent types, the hash of the subagent that opened each subagent, and when each thread and subagent made requests, as runs with a request count. It holds no other transcript text, no session id unhashed and no file name. The 3-day limit on activity applies when a scan reads the cache, not to the cache, which keeps those runs for every transcript it has read. Its usage counters name the folder each session ran in, as `~/...`. To resume a transcript it keeps a hash of the last message id, never the id. It opens T3 Code's, OpenCode's and Codex's state databases read-only, so no file appears beside them, and reads T3 Code's usage cache file and Paseo's agent records (`~/.paseo/agents`); it caches nothing from them. Of a Paseo record it reads the agent, its folder, when it started and its session ids, never its title; of Paseo's `config.json` only which provider each custom one extends, never its keys or settings. The session ids it compares with your transcripts, so that no session counts twice, stay in memory. `--no-cache` writes no cache.

The CLI's linked web page is a private HTML snapshot under `reports/` in the cache folder. Unlike the scan cache, it holds the full local Report, including descriptions and usage projects. The CLI keeps the ten newest snapshots; older links expire. `--no-cache`, `--json`, `--scan` and `--full` don't write a snapshot. You can delete the `reports/` folder at any time.

`loadsheet build` writes the web page into the folder you name. See [The report as a web page](/docs/guide/web-page).

## Reading is not keeping

loadsheet's library has one function that returns what you and your agents wrote: `readMessages`, in `@loadsheet/kit/messages`, with the readers in `@loadsheet/harnesses/messages`: one each for Claude Code, Codex and Pi. A program on your machine calls it to get each session's messages in a span of time, such as a queue of the prompts you wrote since it last looked. It returns the text of prompts, commands you typed, notifications, agent replies, and what a subagent was asked and answered (Pi has no subagents, so its reader returns neither); of a line your agent's harness wrote itself, such as a command's output, it returns only the kind. Where the reader provides turn marks, it also says, with no text, whether the agent's last turn finished, was stopped or failed, and when, so the program can list the sessions that wait on you. The text goes from the transcript to that program, in memory. loadsheet writes it to no file and no cache.

No loadsheet command calls it. A Report, a Scan, the cache, `--json`, `--fleet` and a share link hold none of that text, exactly as before. Three tests check it. One scans an invented session whose prompts, replies, briefs and results carry a marker, on each of the two paths a scan reads by, and finds the marker in no output of the CLI, no Scan and no cache file. One checks that no file of the built CLI names the function or its readers. One checks that the built files the CLI's library entries load do not hold it. The CLI still reads your transcripts, to count what is in them. The tests cover that one session and those names, and they do not prove that no other code could return a transcript's text.

One program in loadsheet's repository does call it: `@loadsheet/history`, a separate CLI not yet published on npm. It writes your prompts and each session's last reply to a new `history.jsonl` in the folder you run it from, to a new file you name, or to stdout, and nowhere else. `loadsheet` does not install or run it.

Once the text is handed over, what happens to it is the calling program's responsibility: loadsheet's promise covers what loadsheet keeps and sends, not what a program you run does with what it asked for.

The readers' entry also has `t3Threads`, for a program that wants to know which T3 Code thread each of those sessions belongs to and which thread opened it. It reads T3 Code's database, read-only, and returns each thread's hashed id and title, in memory. The title is the one a Scan already keeps on your machine. No loadsheet command calls it either, and loadsheet writes what it returns nowhere.

`readMessages` and `t3Threads` are experimental, and their shape may change in any release.

## What leaves your machine

- With `--fleet`, each of your machines sends its Scan to the one that asked, over your own ssh. Only the hosts you list, or those fleetrc recorded, are asked. loadsheet reads fleetrc's files and writes none of them.
- A Share link from the web page holds the Report after the `#` of the URL, which browsers do not send to loadsheet.dev. The link drops every description, usage with its thread titles, backfill dates and counts, and custom settings paths and their exact edits.
- `npx loadsheet <GitHub URL>` downloads that repository's archive from GitHub.
- A pack page on loadsheet.dev downloads a public GitHub repository. It takes no token and stores nothing.

Nothing else does. loadsheet sends no telemetry.
