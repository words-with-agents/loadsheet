#!/usr/bin/env node
// `loadsheet usage query ...` answers a question from the scan cache, `loadsheet usage audit`
// every one and `loadsheet usage thread ...` one thread's cost; anything else is loadsheet's.
import { availableParallelism } from "node:os";
import { setFlagsFromString } from "node:v8";
import pkg from "../package.json" with { type: "json" };

declare const __LOADSHEET_HELP__: string | undefined;
declare const __LOADSHEET_BUILD_HELP__: string | undefined;
declare const __LOADSHEET_QUERY_HELP__: string | undefined;
declare const __LOADSHEET_THREAD_HELP__: string | undefined;

process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EPIPE") process.exit(141);
  throw error;
});

const argv = process.argv.slice(2);
const [first, ...rest] = argv;
const isHelp = (arg: string | undefined) => arg === "--help" || arg === "-h";

// Fast-path bare `-v` / `--version`, `-h` / `--help`, and subcommand `--help` before loading
// readerly or workspace packages.
if (process.env.LOADSHEET_FORMAT === undefined) {
  if (argv.length === 1) {
    if (first === "--version" || first === "-v") {
      process.stdout.write(`${pkg.version}\n`);
      process.exit(0);
    }
    if (isHelp(first) && typeof __LOADSHEET_HELP__ === "string") {
      process.stdout.write(__LOADSHEET_HELP__);
      process.exit(0);
    }
  } else if (argv.length === 2 && isHelp(rest[0])) {
    if (first === "usage" && typeof __LOADSHEET_HELP__ === "string") {
      process.stdout.write(__LOADSHEET_HELP__);
      process.exit(0);
    }
    if (
      (first === "build" || first === "wrapped" || first === "--ui") &&
      typeof __LOADSHEET_BUILD_HELP__ === "string"
    ) {
      process.stdout.write(__LOADSHEET_BUILD_HELP__);
      process.exit(0);
    }
  } else if (argv.length === 3 && first === "usage" && isHelp(rest[1])) {
    if (
      (rest[0] === "query" || rest[0] === "audit") &&
      typeof __LOADSHEET_QUERY_HELP__ === "string"
    ) {
      process.stdout.write(__LOADSHEET_QUERY_HELP__);
      process.exit(0);
    }
    if (rest[0] === "thread" && typeof __LOADSHEET_THREAD_HELP__ === "string") {
      process.stdout.write(__LOADSHEET_THREAD_HELP__);
      process.exit(0);
    }
  }
}

// A scan makes thousands of metadata calls; libuv's default 4 threads serve them one cold inode at a time.
process.env.UV_THREADPOOL_SIZE ??= String(Math.min(16, availableParallelism()));

// V8 would grow this thread's young generation to 100 MB of already dead scan results.
setFlagsFromString("--semi-space-growth-factor=1");

// After `--` a word is a pack, whatever it looks like.
const options = argv.includes("--") ? argv.slice(0, argv.indexOf("--")) : argv;

const { validateReader } = await import("./common.ts");
validateReader();

if (first === "usage" && rest[0] === "query")
  await import("./query.ts").then(({ run }) => run(rest.slice(1)));
else if (first === "usage" && rest[0] === "thread")
  await import("./query.ts").then(({ runThread }) => runThread(rest.slice(1)));
else if (first === "usage" && rest[0] === "audit")
  await import("./query.ts").then(({ run }) => run(rest.slice(1), { audit: true }));
else if (first === "build" || first === "wrapped" || options.includes("--ui"))
  await import("./ui.ts").then(({ run }) => run(argv));
else await import("./main.ts").then(({ run }) => run(argv));
