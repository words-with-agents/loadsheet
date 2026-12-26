#!/usr/bin/env node
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import { parseArgs } from "node:util";
import pkg from "../package.json" with { type: "json" };

const USAGE = `Usage: loadsheet-history [--since 7d] [--until <date>] [--out <file>]

Writes your prompts and each session's last agent reply from Claude Code, Codex and Pi as JSONL,
one row per line, oldest first. Piped, it writes to stdout; in a terminal, to history.jsonl.

  --since      How far back: 7d, 12h, or a date such as 2026-11-01. Default 7d: it reads every
               transcript written since, so a long span can take minutes.
  --until      Where to stop, the same way. Default now.
  --out        A new file to write (existing paths are refused); - for stdout.
  -v, --version  Print the version.
  -h, --help     Print this help.`;

const argv = process.argv.slice(2);
if (argv.length === 1 && process.env.LOADSHEET_HISTORY_FORMAT === undefined) {
  const [flag] = argv;
  if (flag === "--version" || flag === "-v") {
    console.log(pkg.version);
    process.exit(0);
  }
  if (flag === "--help" || flag === "-h") {
    console.log(USAGE);
    process.exit(0);
  }
}

const { createOut, failure, FailureError, resolveProfile } = await import("readerly");

/** stdout is the JSONL, so readerly says everything else on stderr. */
const reader = createOut({
  tool: "loadsheet-history",
  version: pkg.version,
  argv,
  stderrOnly: true,
});

/** readerly's own flags, which it reads from argv itself; the parser takes them so they are no unknown option. */
const READER_OPTIONS = {
  format: { type: "string" },
  "max-chars": { type: "string" },
  full: { type: "boolean" },
  json: { type: "boolean" },
  color: { type: "boolean" },
  "no-color": { type: "boolean" },
  verbose: { type: "boolean" },
  quiet: { type: "boolean" },
} as const;

const DAY = 24 * 60 * 60_000;

const usageError = (message: string) =>
  new FailureError(
    failure("usage", message, {
      exitCode: 2,
      fix: "Run `loadsheet-history --help` for the options.",
    }),
  );

/** `30d`, `12h` or anything `Date.parse` reads, as epoch milliseconds. */
const parseWhen = (value: string, now: number): number => {
  const ago = /^(\d+)([dh])$/.exec(value);
  if (ago) return now - Number(ago[1]) * (ago[2] === "d" ? DAY : DAY / 24);
  const at = Date.parse(value);
  if (Number.isNaN(at)) throw usageError(`Not a time: ${value}. Use 30d, 12h or a date.`);
  return at;
};

const main = async (): Promise<number> => {
  // readerly keeps a bad flag until the run ends, and a text run never ends it.
  try {
    resolveProfile({ tool: "loadsheet-history", argv, detection: reader.profile.detection });
  } catch (error) {
    if (error instanceof FailureError) return reader.fail(error);
    throw error;
  }
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        ...READER_OPTIONS,
        since: { type: "string", default: "7d" },
        until: { type: "string" },
        out: { type: "string" },
        version: { type: "boolean", short: "v" },
        help: { type: "boolean", short: "h" },
      },
    }));
  } catch (error) {
    throw usageError(error instanceof Error ? error.message : String(error));
  }
  if (values.version) {
    console.log(pkg.version);
    return 0;
  }
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const now = Date.now();
  const since = parseWhen(values.since, now);
  const until = values.until === undefined ? now : parseWhen(values.until, now);
  if (since > until)
    throw usageError(`--since (${values.since}) is after --until (${values.until ?? "now"}).`);
  const out = values.out ?? (process.stdout.isTTY ? "history.jsonl" : "-");

  const { readHistory } = await import("./index.ts");
  const rows = await readHistory({
    place: { home: NodeOS.homedir(), env: process.env, cwd: process.cwd() },
    since,
    until,
  });
  const jsonl = rows.map((row) => `${JSON.stringify(row)}\n`).join("");
  // A reader that stops early, such as `| head`, closes the pipe: that is not a failure.
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") throw error;
  });
  if (out === "-") process.stdout.write(jsonl);
  else NodeFS.writeFileSync(out, jsonl, { flag: "wx", mode: 0o600 });

  const prompts = rows.filter((row) => row.kind !== "reply").length;
  const where = out === "-" ? "" : ` to ${out}`;
  reader.set({ prompts, replies: rows.length - prompts });
  reader.log(`Wrote ${prompts} prompts and ${rows.length - prompts} replies${where}.`);
  return reader.profile.format === "text" ? 0 : reader.end();
};

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.exitCode = reader.fail(error);
  },
);
