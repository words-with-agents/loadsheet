#!/usr/bin/env node
// `loadsheet usage query ...` answers a question from the scan cache, `loadsheet usage audit`
// every one and `loadsheet usage thread ...` one thread's cost; anything else is loadsheet's.
import { availableParallelism } from "node:os";
import pkg from "../package.json" with { type: "json" };

declare const __LOADSHEET_HELP__: string | undefined;

const argv = process.argv.slice(2);
const [first, ...rest] = argv;

// Fast-path bare `-v` / `--version` and `-h` / `--help` before loading readerly or workspace packages.
if (argv.length === 1 && process.env.LOADSHEET_FORMAT === undefined) {
  if (first === "--version" || first === "-v") {
    process.stdout.write(`${pkg.version}\n`);
    process.exit(0);
  }
  if ((first === "--help" || first === "-h") && typeof __LOADSHEET_HELP__ === "string") {
    process.stdout.write(__LOADSHEET_HELP__);
    process.exit(0);
  }
}

// A scan makes thousands of metadata calls; libuv's default 4 threads serve them one cold inode at a time.
process.env.UV_THREADPOOL_SIZE ??= String(Math.min(16, availableParallelism()));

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
