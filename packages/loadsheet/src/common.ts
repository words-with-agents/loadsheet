// What every loadsheet command shares: how it fails, colours its text and reads an error. readerly
// decides who reads the output (a person, an agent, CI, a pipe or a program that asked for JSON).
import { homedir } from "node:os";
import { isAbsolute, relative, sep } from "node:path";
import type { Style } from "@loadsheet/core";
import { createStyle } from "readerly/color";
import { failure, FailureError } from "readerly/envelope";
import { createOut, type OutOptions } from "readerly/out";
import { resolveProfile } from "readerly/profile";
import pkg from "../package.json" with { type: "json" };

/** The Report's and the Scan's `tool`. */
export const TOOL = `loadsheet@${pkg.version}`;

/**
 * What a fleet run sets on a host to get its Scan gzipped, as base64, instead of JSON. It is a
 * variable and no flag because `--scan` parses strictly: an older loadsheet fails on a flag it does
 * not know, and ignores a variable, so it prints JSON, which a fleet run reads too.
 */
export const SCAN_GZIP = "LOADSHEET_SCAN_GZIP";

/** Where the adapters `scanMachine` reads with come from, for the scan cache's key: every command shares one cache. */
export const ADAPTER_MODULES = [
  import.meta.url.endsWith(".ts") ? import.meta.resolve("@loadsheet/harnesses") : import.meta.url,
];

/** The worker `scanMachine` reads transcripts on: built next to this module, or beside its source when run from it. */
export const SCAN_WORKER = new URL(
  `./scan-worker.${import.meta.url.endsWith(".ts") ? "ts" : "mjs"}`,
  import.meta.url,
);

/** readerly's flags, which `reader` reads from argv itself; a parser takes them so they are no unknown option. */
export const READER_OPTIONS = {
  format: { type: "string" },
  "max-chars": { type: "string" },
  color: { type: "boolean" },
  "no-color": { type: "boolean" },
  verbose: { type: "boolean" },
  quiet: { type: "boolean" },
} as const;

/** The label of the scan's progress line. */
export const PROGRESS = "Reading your agents' past chats, on this machine only";

/**
 * `--json` keeps stdout for the answer, as before, and the notes on stderr. A failure is readerly's
 * document, `{ schema, status, error }`, on stdout.
 */
const renderJson: OutOptions["render"] = ({ failure, answer, schema, entries }) => {
  if (failure)
    return {
      stdout: `${JSON.stringify({ schema, status: failure.status, error: failure.error }, null, 2)}\n`,
    };
  const notes = entries.flatMap((entry) =>
    entry.type === "log"
      ? [entry.message]
      : entry.type === "diagnostic"
        ? [entry.diagnostic.message]
        : [],
  );
  return { stdout: answer ?? "", stderr: notes.map((note) => `${note}\n`).join("") };
};

/** Use cwd-relative paths in suggested commands, not the absolute home or a quoted `~`. */
const readerArgv = process.argv.slice(2).map((arg) => {
  const start = arg.startsWith("--") ? arg.indexOf("=") + 1 : 0;
  const path = arg.slice(start);
  const home = homedir();
  if (path !== home && !path.startsWith(home + sep)) return arg;
  const fromCwd = relative(process.cwd(), path);
  const display = isAbsolute(fromCwd) ? `~${path.slice(home.length)}` : `.${sep}${fromCwd}`;
  return arg.slice(0, start) + display;
});

/** What this run says, for the reader readerly detects. */
export const reader = createOut({
  tool: "loadsheet",
  version: pkg.version,
  argv: readerArgv,
  renderers: { json: { render: renderJson } },
});

/** Readerly stores a bad flag on the output; surface it before dispatching any command. */
export function validateReader(): void {
  // A rejected flag is absent from the resolved profile. --full can also hide a bad budget.
  const { why } = reader.profile;
  const needsValidation = readerArgv.some(
    (arg) =>
      (why.format !== "--format" && /^--format(?:=|$)/u.test(arg)) ||
      (why.budget !== "--max-chars" && /^--max-chars(?:=|$)/u.test(arg)),
  );
  if (!needsValidation) return;
  try {
    resolveProfile({ tool: "loadsheet", argv: readerArgv, detection: reader.profile.detection });
  } catch (error) {
    if (!(error instanceof FailureError)) throw error;
    process.exit(reader.fail(error));
  }
}

let warned = false;

/** A warning for the reader, printed after the answer. */
export const warn = (message: string) => {
  warned = true;
  reader.warn(message);
};

/**
 * Prints the answer and returns the exit code. A person's text keeps loadsheet's own layout; an
 * agent gets it under readerly's budget, and `--json` gets it as is.
 */
export function answer(text: string): number {
  if (reader.profile.format === "text") process.stdout.write(text);
  else reader.write(text);
  return reader.profile.format !== "text" || warned ? reader.end() : 0;
}

/** Reports a failure to the reader and exits with `code`; 2 is for a call the user changes. */
export function exit(message: string, code = 2, fix?: string): never {
  reader.fail(
    new FailureError(
      failure(code === 2 ? "usage" : "runtime", message, {
        exitCode: code,
        ...(fix === undefined ? {} : { fix }),
      }),
    ),
  );
  process.exit(code);
}

/** A usage error: the reason, and `command --help` as its fix, exit 2. */
export const usageError =
  (command: string) =>
  (message: string): never =>
    exit(message, 2, `Run \`${command} --help\` for the options.`);

export const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** A Node error's `code`, such as `ENOENT`. */
export const codeOf = (error: unknown): unknown =>
  error instanceof Error && "code" in error ? error.code : undefined;

export const argumentError = (error: unknown): string =>
  messageOf(error).replace(/\. To specify a positional argument[\s\S]*$/u, "");

/** `value`'s fields when it is an object other than an array, as parsed JSON's objects are. */
export const fieldsOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : undefined;

/** Colour when readerly says the reader wants it: a terminal, unless NO_COLOR, `--no-color` or the like say otherwise. */
export const terminalStyle = (): Style | undefined =>
  reader.profile.color ? createStyle(true) : undefined;
