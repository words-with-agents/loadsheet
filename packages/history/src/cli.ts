#!/usr/bin/env node
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import { parseArgs } from "node:util";
import pkg from "../package.json" with { type: "json" };
import type { HistoryRow } from "./index.ts";

const USAGE = `Usage: loadsheet-history [--since 7d] [--until <date>] [--out <file>]

Writes your prompts and each session's last agent reply from Claude Code,
Codex and Pi as JSONL, one row per line, oldest first. Piped, it writes to
stdout; in a terminal, to history.jsonl.

  --since        How far back: 7d, 12h, or a date such as 2026-11-01. Default
                 7d: it reads every transcript written since, so a long span
                 can take minutes.
  --until        Where to stop, the same way. Default now.
  --out          A new file to write (existing paths are refused); - for stdout.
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

const [{ createOut }, { failure, FailureError }, { resolveProfile }] = await Promise.all([
  import("readerly/out"),
  import("readerly/envelope"),
  import("readerly/profile"),
]);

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
const CHUNK_CHARS = 256 * 1024;

const writeChunks = async (
  rows: readonly HistoryRow[],
  write: (chunk: string) => Promise<boolean>,
): Promise<void> => {
  const parts: string[] = [];
  let chars = 0;
  for (let i = 0; i < rows.length; i += 1) {
    const line = `${JSON.stringify(rows[i])}\n`;
    parts.push(line);
    chars += line.length;
    if (chars >= CHUNK_CHARS) {
      const ok = await write(parts.join(""));
      parts.length = 0;
      chars = 0;
      if (!ok) return;
    }
  }
  if (parts.length > 0) await write(parts.join(""));
};

const writeStdout = async (rows: readonly HistoryRow[]): Promise<void> => {
  let brokenPipe = false;
  let waitReject: ((error: unknown) => void) | undefined;
  let waitStop: (() => void) | undefined;
  // A reader that stops early, such as `| head`, closes the pipe: that is not a failure.
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EPIPE") {
      brokenPipe = true;
      waitStop?.();
      return;
    }
    if (waitReject) waitReject(error);
    else throw error;
  });
  await writeChunks(rows, (chunk) => {
    if (brokenPipe || process.stdout.destroyed) return Promise.resolve(false);
    if (process.stdout.write(chunk)) return Promise.resolve(true);
    return new Promise<boolean>((resolve, reject) => {
      const done = (ok: boolean) => {
        waitReject = undefined;
        waitStop = undefined;
        process.stdout.off("drain", onDrain);
        process.stdout.off("close", onClose);
        resolve(ok);
      };
      const onDrain = () => done(true);
      const onClose = () => done(false);
      waitStop = () => done(false);
      waitReject = (error) => {
        waitReject = undefined;
        waitStop = undefined;
        process.stdout.off("drain", onDrain);
        process.stdout.off("close", onClose);
        reject(error);
      };
      process.stdout.on("drain", onDrain);
      process.stdout.on("close", onClose);
    });
  });
};

const writeFile = async (path: string, rows: readonly HistoryRow[]): Promise<void> => {
  const handle = await NodeFS.promises.open(path, "wx", 0o600);
  try {
    await writeChunks(rows, async (chunk) => {
      const buffer = Buffer.from(chunk, "utf8");
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset);
        offset += bytesWritten;
      }
      return true;
    });
  } finally {
    await handle.close();
  }
};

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
  if (out === "-") await writeStdout(rows);
  else await writeFile(out, rows);

  let prompts = 0;
  for (let i = 0; i < rows.length; i += 1) {
    if (rows[i]!.kind !== "reply") prompts += 1;
  }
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
